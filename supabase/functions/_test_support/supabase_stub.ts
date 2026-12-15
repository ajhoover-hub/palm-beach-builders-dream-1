// Query surface used by the email edge functions. Filters follow the
// comparisons those functions issue (eq, in, is, ilike) against the rows
// stored by state.ts. Queue RPCs follow enqueue_email, read_email_batch,
// delete_email, and move_to_dlq in the email infra migration.
import { enqueueEmail, loadState, saveState, type EmailState } from "./state.ts"

type Filter =
  | { op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "like" | "ilike" | "is"; column: string; value: unknown }
  | { op: "in"; column: string; value: unknown[] }
  | { op: "not"; column: string; inner: "eq" | "is"; value: unknown }

function statePath(): string {
  const path = Deno.env.get("EMAIL_TEST_STATE_PATH")
  if (!path) throw new Error("EMAIL_TEST_STATE_PATH is not set")
  return path
}

function withState<T>(mutate: (state: EmailState) => T): T {
  const path = statePath()
  const state = loadState(path)
  const result = mutate(state)
  saveState(path, state)
  return result
}

function rowsOf(state: EmailState, table: string): Record<string, unknown>[] {
  if (!state.tables[table]) state.tables[table] = []
  return state.tables[table]
}

function compare(op: string, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case "eq":
      return actual === expected
    case "neq":
      return actual !== expected
    case "gt":
      return (actual as number) > (expected as number)
    case "gte":
      return (actual as number) >= (expected as number)
    case "lt":
      return (actual as number) < (expected as number)
    case "lte":
      return (actual as number) <= (expected as number)
    case "is":
      return expected === null ? actual == null : actual === expected
    case "in":
      return Array.isArray(expected) && expected.includes(actual)
    case "like":
      return like(String(actual ?? ""), String(expected ?? ""), false)
    case "ilike":
      return like(String(actual ?? ""), String(expected ?? ""), true)
    default:
      throw new Error(`unsupported filter ${op}`)
  }
}

function like(actual: string, pattern: string, insensitive: boolean): boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", ".*").replaceAll("_", ".")
  const flags = insensitive ? "i" : ""
  return new RegExp(`^${escaped}$`, flags).test(actual)
}

function matches(row: Record<string, unknown>, filters: Filter[]): boolean {
  return filters.every((filter) => {
    if (filter.op === "not") {
      return !compare(filter.inner, row[filter.column], filter.value)
    }
    return compare(filter.op, row[filter.column], filter.value)
  })
}

class Query {
  private mode: "select" | "insert" | "update" | "delete" | "upsert" = "select"
  private filters: Filter[] = []
  private values: Record<string, unknown> | Record<string, unknown>[] | null = null
  private onConflict: string | null = null
  private ignoreDuplicates = false

  constructor(private table: string) {}

  select(_columns?: string): this {
    return this
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]): this {
    this.mode = "insert"
    this.values = values
    return this
  }

  upsert(
    values: Record<string, unknown>,
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): this {
    this.mode = "upsert"
    this.values = values
    this.onConflict = options?.onConflict ?? null
    this.ignoreDuplicates = Boolean(options?.ignoreDuplicates)
    return this
  }

  update(values: Record<string, unknown>): this {
    this.mode = "update"
    this.values = values
    return this
  }

  delete(): this {
    this.mode = "delete"
    return this
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ op: "eq", column, value })
    return this
  }

  neq(column: string, value: unknown): this {
    this.filters.push({ op: "neq", column, value })
    return this
  }

  gt(column: string, value: unknown): this {
    this.filters.push({ op: "gt", column, value })
    return this
  }

  gte(column: string, value: unknown): this {
    this.filters.push({ op: "gte", column, value })
    return this
  }

  lt(column: string, value: unknown): this {
    this.filters.push({ op: "lt", column, value })
    return this
  }

  lte(column: string, value: unknown): this {
    this.filters.push({ op: "lte", column, value })
    return this
  }

  like(column: string, value: unknown): this {
    this.filters.push({ op: "like", column, value })
    return this
  }

  ilike(column: string, value: unknown): this {
    this.filters.push({ op: "ilike", column, value })
    return this
  }

  is(column: string, value: unknown): this {
    this.filters.push({ op: "is", column, value })
    return this
  }

  in(column: string, value: unknown[]): this {
    this.filters.push({ op: "in", column, value })
    return this
  }

  not(column: string, operator: string, value: unknown): this {
    if (operator !== "eq" && operator !== "is") {
      throw new Error(`unsupported not operator ${operator}`)
    }
    this.filters.push({ op: "not", column, inner: operator, value })
    return this
  }

  match(criteria: Record<string, unknown>): this {
    for (const [column, value] of Object.entries(criteria)) this.eq(column, value)
    return this
  }

  filter(column: string, operator: string, value: unknown): this {
    if (operator === "in") {
      const list = Array.isArray(value) ? value : String(value).replace(/^\(|\)$/g, "").split(",")
      return this.in(column, list)
    }
    if (operator === "not.eq" || operator === "not.is") {
      return this.not(column, operator.slice(4) as "eq" | "is", value)
    }
    if (
      operator === "eq" || operator === "neq" || operator === "gt" || operator === "gte" ||
      operator === "lt" || operator === "lte" || operator === "like" || operator === "ilike" ||
      operator === "is"
    ) {
      this.filters.push({ op: operator, column, value })
      return this
    }
    throw new Error(`unsupported filter operator ${operator}`)
  }

  order(_column?: string, _options?: unknown): this {
    return this
  }

  limit(_count: number): this {
    return this
  }

  maybeSingle(): Promise<{ data: Record<string, unknown> | null; error: { message: string } | null }> {
    const { data, error } = this.execute()
    if (error) return Promise.resolve({ data: null, error })
    const list = data as Record<string, unknown>[]
    if (list.length > 1) {
      return Promise.resolve({ data: null, error: { message: "multiple rows" } })
    }
    return Promise.resolve({ data: list[0] ?? null, error: null })
  }

  single(): Promise<{ data: Record<string, unknown> | null; error: { message: string } | null }> {
    return this.maybeSingle().then((result) => {
      if (result.error) return result
      if (!result.data) return { data: null, error: { message: "no rows" } }
      return result
    })
  }

  then<TResult1 = { data: unknown; error: { message: string } | null }, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected)
  }

  private execute(): { data: unknown; error: { message: string } | null } {
    try {
      return withState((state) => this.apply(state))
    } catch (error) {
      return { data: null, error: { message: error instanceof Error ? error.message : String(error) } }
    }
  }

  private apply(state: EmailState): { data: unknown; error: null } {
    const table = rowsOf(state, this.table)
    if (this.mode === "insert") {
      const incoming = Array.isArray(this.values) ? this.values : [this.values ?? {}]
      const inserted = incoming.map((row) => stamp(row))
      table.push(...inserted)
      return { data: inserted, error: null }
    }
    if (this.mode === "upsert") {
      const row = stamp((this.values ?? {}) as Record<string, unknown>)
      const keys = (this.onConflict ?? "id").split(",").map((key) => key.trim())
      const index = table.findIndex((existing) => keys.every((key) => existing[key] === row[key]))
      if (index === -1) table.push(row)
      else if (!this.ignoreDuplicates) table[index] = { ...table[index], ...row, id: table[index].id }
      return { data: null, error: null }
    }
    const matched = table.filter((row) => matches(row, this.filters))
    if (this.mode === "update") {
      const patch = (this.values ?? {}) as Record<string, unknown>
      for (const row of matched) Object.assign(row, patch)
      return { data: matched, error: null }
    }
    if (this.mode === "delete") {
      state.tables[this.table] = table.filter((row) => !matches(row, this.filters))
      return { data: matched, error: null }
    }
    return { data: matched, error: null }
  }
}

function stamp(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    ...row,
  }
}

function readBatch(state: EmailState, queueName: string, batchSize: number, vt: number) {
  const queue = state.queues[queueName] ?? []
  const now = Date.now()
  const visible = queue.filter((message) => message.invisible_until == null || message.invisible_until <= now)
  const batch = visible.slice(0, batchSize)
  const target = state.suppressOnClaim?.toLowerCase() ?? null
  if (target) {
    const suppressed = rowsOf(state, "suppressed_emails")
    for (const message of batch) {
      if (String(message.message.to ?? "").toLowerCase() !== target) continue
      if (suppressed.some((row) => String(row.email).toLowerCase() === target)) continue
      suppressed.push(stamp({ email: target, reason: "unsubscribe" }))
    }
  }
  for (const message of batch) {
    message.read_ct += 1
    message.invisible_until = now + vt * 1000
  }
  return batch.map((message) => ({
    msg_id: message.msg_id,
    read_ct: message.read_ct,
    message: message.message,
    enqueued_at: message.enqueued_at,
  }))
}

function dispatchRpc(fn: string, args: Record<string, unknown>): { data: unknown; error: { message: string } | null } {
  try {
    return withState((state) => {
      if (fn === "enqueue_email") {
        const id = enqueueEmail(state, String(args.queue_name), args.payload as Record<string, unknown>)
        return { data: id, error: null }
      }
      if (fn === "read_email_batch") {
        return {
          data: readBatch(state, String(args.queue_name), Number(args.batch_size), Number(args.vt)),
          error: null,
        }
      }
      if (fn === "delete_email") {
        const queueName = String(args.queue_name)
        const messageId = Number(args.message_id)
        const queue = state.queues[queueName] ?? []
        const before = queue.length
        state.queues[queueName] = queue.filter((message) => message.msg_id !== messageId)
        return { data: state.queues[queueName].length !== before, error: null }
      }
      if (fn === "move_to_dlq") {
        const source = String(args.source_queue)
        const dlq = String(args.dlq_name)
        const messageId = Number(args.message_id)
        const payload = args.payload as Record<string, unknown>
        const newId = enqueueEmail(state, dlq, payload)
        const queue = state.queues[source] ?? []
        state.queues[source] = queue.filter((message) => message.msg_id !== messageId)
        return { data: newId, error: null }
      }
      return { data: null, error: { message: `unknown rpc ${fn}` } }
    })
  } catch (error) {
    return { data: null, error: { message: error instanceof Error ? error.message : String(error) } }
  }
}

export function createClient(_url: string, _key: string) {
  return {
    from(table: string) {
      return new Query(table)
    },
    rpc(fn: string, args: Record<string, unknown> = {}) {
      return Promise.resolve(dispatchRpc(fn, args))
    },
  }
}
