/**
 * Security property: once a Gmail mailbox is on the suppression list, a later
 * inquiry confirmation must not be handed to the mail transport for any
 * plus-tag or dotted local-part that Gmail delivers to that same inbox.
 *
 * Gmail documents both aliases:
 * - plus-tags: https://support.google.com/mail/answer/12096 (janedoe+news@gmail.com
 *   is delivered to janedoe@gmail.com)
 * - dots: https://support.google.com/mail/answer/7436150 (dots in the local
 *   part do not change the inbox)
 *
 * The stand-in below speaks the PostgREST calls made by
 * @supabase/supabase-js 2.120.0 / @supabase/postgrest-js 2.120.0, which is the
 * version `npm:@supabase/supabase-js@2` resolved to for these functions.
 * `.eq()` sends the filter unchanged (`eq.${value}` in PostgrestFilterBuilder),
 * and a match is exact string equality — the same comparison Postgres `=` does.
 * The stand-in does not fold plus-tags or dots. Delivery is the real
 * process-email-queue worker calling @lovable.dev/email-js 0.20.0.
 */
import { assert } from "jsr:@std/assert@1"

const runtime = (globalThis as { Deno: DenoRuntime }).Deno

interface DenoRuntime {
  execPath(): string
  connect(options: { hostname: string; port: number }): Promise<{ close(): void }>
  serve(
    options: { port: number; hostname: string; onListen?: () => void },
    handler: (request: Request) => Response | Promise<Response>,
  ): { addr: { port: number }; shutdown(): Promise<void> }
  Command: new (
    command: string,
    options: {
      args: string[]
      cwd: string
      env: Record<string, string>
      stdout: "inherit"
      stderr: "inherit"
    },
  ) => {
    spawn(): {
      kill(signal: string): void
      status: Promise<{ success: boolean; code: number }>
    }
  }
  test(name: string, fn: () => Promise<void>): void
  env: { get(name: string): string | undefined }
}

const SERVICE_ROLE_PLACEHOLDER = "placeholder-service-role-key"
const LOVABLE_API_PLACEHOLDER = "placeholder-lovable-api-key"
const ROOT = new URL("../../..", import.meta.url).pathname

interface Row {
  [key: string]: unknown
}

interface Queued {
  msg_id: number
  read_ct: number
  enqueued_at: string
  message: Record<string, unknown>
}

interface SentMail {
  to: string
  from?: string
  sender_domain?: string
  subject?: string
  label?: string
}

interface Store {
  tables: Map<string, Row[]>
  queues: Map<string, Queued[]>
  sent: SentMail[]
  nextMsgId: number
  unexpected: string[]
}

function freshStore(): Store {
  return {
    tables: new Map([
      ["suppressed_emails", []],
      ["email_unsubscribe_tokens", []],
      ["email_send_log", []],
      [
        "email_send_state",
        [
          {
            id: 1,
            retry_after_until: null,
            batch_size: 10,
            send_delay_ms: 0,
            auth_email_ttl_minutes: 15,
            transactional_email_ttl_minutes: 60,
          },
        ],
      ],
    ]),
    queues: new Map(),
    sent: [],
    nextMsgId: 1,
    unexpected: [],
  }
}

function gmailInbox(address: string): string | null {
  const trimmed = address.trim().toLowerCase()
  const at = trimmed.lastIndexOf("@")
  if (at <= 0 || trimmed.indexOf("@") !== at) return null
  let local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  if (domain !== "gmail.com") return null
  const plus = local.indexOf("+")
  if (plus >= 0) local = local.slice(0, plus)
  local = local.replaceAll(".", "")
  if (!local) return null
  return `${local}@gmail.com`
}

function sameInbox(left: string, right: string): boolean {
  const a = gmailInbox(left)
  const b = gmailInbox(right)
  return a !== null && a === b
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function filtersMatch(row: Row, url: URL): boolean {
  for (const [key, raw] of url.searchParams.entries()) {
    if (key === "select" || key === "on_conflict" || key === "columns") continue
    if (raw.startsWith("eq.")) {
      if (`${row[key]}` !== raw.slice(3)) return false
      continue
    }
    if (raw === "is.null") {
      if (row[key] !== null && row[key] !== undefined) return false
      continue
    }
    if (raw.startsWith("in.(") && raw.endsWith(")")) {
      const values = raw
        .slice(4, -1)
        .split(",")
        .filter((part) => part.length > 0)
        .map((part) => part.replace(/^"|"$/g, ""))
      if (!values.includes(`${row[key]}`)) return false
      continue
    }
    throw new Error(`unhandled PostgREST filter ${key}=${raw}`)
  }
  return true
}

function tableOf(store: Store, name: string): Row[] {
  const rows = store.tables.get(name)
  if (!rows) throw new Error(`unknown table ${name}`)
  return rows
}

async function handleDataApi(store: Store, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/$/, "")

  if (path === "/v1/messaging/email/prepare-uploads" && request.method === "POST") {
    await request.text()
    return new Response(null, { status: 204 })
  }
  if (path === "/v1/messaging/email/send" && request.method === "POST") {
    const body = (await request.json()) as SentMail
    store.sent.push(body)
    return json({ success: true, message_id: "placeholder-message" })
  }

  const rest = path.startsWith("/rest/v1/") ? path.slice("/rest/v1/".length) : ""
  if (!rest) {
    store.unexpected.push(`${request.method} ${path}`)
    return json({ error: "not found" }, 404)
  }

  if (rest.startsWith("rpc/")) {
    const fn = rest.slice("rpc/".length)
    const args = (await request.json()) as Record<string, unknown>
    if (fn === "enqueue_email") {
      const queueName = String(args.queue_name)
      const queue = store.queues.get(queueName) ?? []
      const msgId = store.nextMsgId++
      queue.push({
        msg_id: msgId,
        read_ct: 0,
        enqueued_at: new Date().toISOString(),
        message: args.payload as Record<string, unknown>,
      })
      store.queues.set(queueName, queue)
      return json(msgId)
    }
    if (fn === "read_email_batch") {
      const queueName = String(args.queue_name)
      const batch = Number(args.batch_size) || 10
      const queue = store.queues.get(queueName) ?? []
      const taken = queue.slice(0, batch)
      return json(taken)
    }
    if (fn === "delete_email") {
      const queueName = String(args.queue_name)
      const messageId = Number(args.message_id)
      const queue = store.queues.get(queueName) ?? []
      store.queues.set(
        queueName,
        queue.filter((item) => item.msg_id !== messageId),
      )
      return json(true)
    }
    store.unexpected.push(`rpc ${fn}`)
    return json({ message: `unknown rpc ${fn}`, code: "PGRST202" }, 404)
  }

  const table = rest
  const rows = tableOf(store, table)
  const accept = request.headers.get("Accept") ?? ""
  const prefer = request.headers.get("Prefer") ?? ""

  if (request.method === "GET") {
    const matched = rows.filter((row) => filtersMatch(row, url))
    if (accept.includes("application/vnd.pgrst.object+json")) {
      if (matched.length !== 1) {
        return json(
          {
            code: "PGRST116",
            message: "JSON object requested, multiple (or no) rows returned",
          },
          406,
        )
      }
      return json(matched[0])
    }
    return json(matched)
  }

  if (request.method === "POST") {
    const body = (await request.json()) as Row | Row[]
    const incoming = Array.isArray(body) ? body : [body]
    const onConflict = url.searchParams.get("on_conflict")
    const ignore = prefer.includes("resolution=ignore-duplicates")
    const merge = prefer.includes("resolution=merge-duplicates")
    for (const item of incoming) {
      if (onConflict) {
        const conflict = rows.find((row) => row[onConflict] === item[onConflict])
        if (conflict) {
          if (merge) Object.assign(conflict, item)
          continue
        }
      }
      rows.push({
        id: crypto.randomUUID(),
        created_at: new Date().toISOString(),
        ...item,
      })
    }
    if (ignore || merge) return json([])
    return json(incoming.length === 1 ? rows[rows.length - 1] : rows.slice(-incoming.length), 201)
  }

  if (request.method === "PATCH") {
    const patch = (await request.json()) as Row
    const updated = rows.filter((row) => filtersMatch(row, url))
    for (const row of updated) Object.assign(row, patch)
    return json(updated)
  }

  store.unexpected.push(`${request.method} ${path}`)
  return json({ message: "method not allowed" }, 405)
}

function startDataApi(store: Store): { baseUrl: string; shutdown: () => Promise<void> } {
  const server = runtime.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (request) => handleDataApi(store, request),
  )
  return {
    baseUrl: `http://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  }
}

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const conn = await runtime.connect({ hostname: "127.0.0.1", port })
      conn.close()
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  throw new Error(`port ${port} did not open`)
}

async function waitUntilClosed(port: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const conn = await runtime.connect({ hostname: "127.0.0.1", port })
      conn.close()
      await new Promise((resolve) => setTimeout(resolve, 100))
    } catch {
      return
    }
  }
  throw new Error(`port ${port} stayed open`)
}

function serviceRoleJwt(): string {
  const encode = (value: string) =>
    btoa(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
  const header = encode(JSON.stringify({ alg: "none", typ: "JWT" }))
  const payload = encode(JSON.stringify({ role: "service_role" }))
  return `${header}.${payload}.placeholder`
}

class FunctionProcess {
  private child: { kill(signal: string): void; status: Promise<{ success: boolean; code: number }> } | null =
    null

  constructor(
    private readonly script: string,
    private readonly env: Record<string, string>,
  ) {}

  async start(): Promise<void> {
    const command = new runtime.Command(runtime.execPath(), {
      args: ["run", "--allow-all", "--quiet", this.script],
      cwd: ROOT,
      env: {
        PATH: runtime.env.get("PATH") ?? "",
        HOME: runtime.env.get("HOME") ?? "",
        DENO_DIR: runtime.env.get("DENO_DIR") ?? "",
        DENO_NO_UPDATE_CHECK: "1",
        ...this.env,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    this.child = command.spawn()
    await waitForPort(8000)
  }

  async stop(): Promise<void> {
    if (!this.child) return
    this.child.kill("SIGTERM")
    await this.child.status.catch(() => undefined)
    this.child = null
    await waitUntilClosed(8000)
  }
}

async function postFunction(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return await fetch("http://127.0.0.1:8000/", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

async function signWebhook(body: string, secret: string): Promise<{ timestamp: string; signature: string }> {
  const timestamp = `${Date.now()}`
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  )
  const signature =
    "sha256=" +
    Array.from(new Uint8Array(mac))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  return { timestamp, signature }
}

function deliveredTo(store: Store, address: string): SentMail[] {
  return store.sent.filter((mail) => typeof mail.to === "string" && sameInbox(mail.to, address))
}

async function runWorker(store: Store): Promise<void> {
  const worker = new FunctionProcess("supabase/functions/process-email-queue/index.ts", {
    SUPABASE_URL: storeBase(store),
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_PLACEHOLDER,
    LOVABLE_API_KEY: LOVABLE_API_PLACEHOLDER,
    LOVABLE_SEND_URL: `${storeBase(store)}/v1/messaging/email/send`,
  })
  await worker.start()
  try {
    const response = await postFunction(
      {},
      { Authorization: `Bearer ${serviceRoleJwt()}` },
    )
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`queue worker refused: ${response.status} ${text}`)
    }
  } finally {
    await worker.stop()
  }
}

const bases = new WeakMap<Store, string>()

function storeBase(store: Store): string {
  const base = bases.get(store)
  if (!base) throw new Error("store has no data api")
  return base
}

async function withStore(fn: (store: Store) => Promise<void>): Promise<void> {
  const store = freshStore()
  const api = startDataApi(store)
  bases.set(store, api.baseUrl)
  try {
    await fn(store)
  } finally {
    await api.shutdown()
  }
}

async function sendInquiry(
  store: Store,
  templateName: string,
  recipientEmail: string,
): Promise<{ status: number; body: string }> {
  const sender = new FunctionProcess("supabase/functions/send-transactional-email/index.ts", {
    SUPABASE_URL: storeBase(store),
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_PLACEHOLDER,
  })
  await sender.start()
  try {
    const response = await postFunction({
      templateName,
      recipientEmail,
      idempotencyKey: `${templateName}-${recipientEmail}-${crypto.randomUUID()}`,
      templateData:
        templateName === "style-book-confirmation"
          ? { firstName: "Jane", style: "Anglo-Caribbean" }
          : { firstName: "Jane" },
    })
    const body = await response.text()
    return { status: response.status, body }
  } finally {
    await sender.stop()
  }
}

async function unsubscribeToken(store: Store, token: string): Promise<void> {
  const handler = new FunctionProcess("supabase/functions/handle-email-unsubscribe/index.ts", {
    SUPABASE_URL: storeBase(store),
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_PLACEHOLDER,
  })
  await handler.start()
  try {
    const response = await postFunction({ token })
    const body = await response.text()
    if (!response.ok) throw new Error(`unsubscribe failed: ${response.status} ${body}`)
    const parsed = JSON.parse(body) as { success?: boolean }
    if (parsed.success !== true) throw new Error(`unsubscribe did not succeed: ${body}`)
  } finally {
    await handler.stop()
  }
}

async function recordBounce(store: Store, email: string): Promise<void> {
  const handler = new FunctionProcess("supabase/functions/handle-email-suppression/index.ts", {
    SUPABASE_URL: storeBase(store),
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_PLACEHOLDER,
    LOVABLE_API_KEY: LOVABLE_API_PLACEHOLDER,
  })
  const payload = JSON.stringify({
    data: {
      email,
      reason: "bounce",
      is_retry: false,
      retry_count: 0,
    },
  })
  const signed = await signWebhook(payload, LOVABLE_API_PLACEHOLDER)
  await handler.start()
  try {
    const response = await fetch("http://127.0.0.1:8000/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lovable-timestamp": signed.timestamp,
        "x-lovable-signature": signed.signature,
      },
      body: payload,
    })
    const body = await response.text()
    if (!response.ok) throw new Error(`bounce webhook failed: ${response.status} ${body}`)
  } finally {
    await handler.stop()
  }
  const rows = tableOf(store, "suppressed_emails")
  if (rows.length === 0) throw new Error("bounce webhook wrote no suppression row")
}

function tokenFor(store: Store, recipient: string): string {
  const queued = (store.queues.get("transactional_emails") ?? []).find(
    (item) => item.message.to === recipient,
  )
  const token = queued?.message.unsubscribe_token
  if (typeof token !== "string" || !token) {
    throw new Error(`no unsubscribe token was queued for ${recipient}`)
  }
  return token
}

async function suppressByUnsubscribing(
  store: Store,
  templateName: string,
  address: string,
): Promise<void> {
  const first = await sendInquiry(store, templateName, address)
  if (first.status !== 200) {
    throw new Error(`initial send failed: ${first.status} ${first.body}`)
  }
  const token = tokenFor(store, address)
  await runWorker(store)
  const prior = deliveredTo(store, address)
  if (prior.length === 0) {
    throw new Error(
      `initial send was not handed to the transport: ${first.body}; unexpected ${store.unexpected.join(",")}`,
    )
  }
  store.sent.length = 0
  await unsubscribeToken(store, token)
  const rows = tableOf(store, "suppressed_emails")
  if (rows.length === 0) throw new Error("unsubscribe wrote no suppression row")
  for (const queue of store.queues.values()) queue.length = 0
}

function assertNotDelivered(store: Store, mailbox: string, detail: string): void {
  const leaked = deliveredTo(store, mailbox)
  assert(
    leaked.length === 0,
    `confirmation was handed to the mail transport for an unsubscribed Gmail inbox via ${detail}: ${JSON.stringify(
      leaked.map((mail) => ({
        to: mail.to,
        from: mail.from,
        sender_domain: mail.sender_domain,
        label: mail.label,
      })),
    )}`,
  )
}

runtime.test("exact address stays suppressed after unsubscribe", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "contact-confirmation", "victim@gmail.com")
    const again = await sendInquiry(store, "contact-confirmation", "Victim@gmail.com")
    await runWorker(store)
    assert(again.status === 200, again.body)
    assertNotDelivered(store, "victim@gmail.com", "case-only repeat")
  })
})

runtime.test("gmail plus-tag of an unsubscribed address is not delivered", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "contact-confirmation", "victim@gmail.com")
    await sendInquiry(store, "contact-confirmation", "victim+news@gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim@gmail.com", "victim+news@gmail.com contact-confirmation")
  })
})

runtime.test("gmail dotted local-part of an unsubscribed address is not delivered", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "style-book-confirmation", "victim@gmail.com")
    await sendInquiry(store, "style-book-confirmation", "v.ictim@gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim@gmail.com", "v.ictim@gmail.com style-book-confirmation")
  })
})

runtime.test("gmail address with both dots and a plus-tag is not delivered", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "contact-confirmation", "victim@gmail.com")
    await sendInquiry(store, "style-book-confirmation", "V.ictim+news@Gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim@gmail.com", "V.ictim+news@Gmail.com")
  })
})

runtime.test("unsubscribing the plus-tag address also blocks the bare gmail address", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "contact-confirmation", "victim+news@gmail.com")
    await sendInquiry(store, "style-book-confirmation", "v.ictim@gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim+news@gmail.com", "bare and dotted forms after plus-tag unsubscribe")
  })
})

runtime.test("a bounce of the bare address blocks a later gmail alias", async () => {
  await withStore(async (store) => {
    await recordBounce(store, "victim@gmail.com")
    await sendInquiry(store, "contact-confirmation", "victim+news@gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim@gmail.com", "alias after bounce of victim@gmail.com")
  })
})

runtime.test("a bounce reported for a gmail alias blocks the bare address", async () => {
  await withStore(async (store) => {
    await recordBounce(store, "v.ictim+news@gmail.com")
    await sendInquiry(store, "style-book-confirmation", "victim@gmail.com")
    await runWorker(store)
    assertNotDelivered(store, "victim@gmail.com", "bare address after bounce of v.ictim+news@gmail.com")
  })
})

runtime.test("a different gmail mailbox is still delivered", async () => {
  await withStore(async (store) => {
    await suppressByUnsubscribing(store, "contact-confirmation", "victim@gmail.com")
    const other = await sendInquiry(store, "contact-confirmation", "someone.else@gmail.com")
    await runWorker(store)
    assert(other.status === 200, other.body)
    const delivered = deliveredTo(store, "someone.else@gmail.com")
    assert(
      delivered.length === 1,
      `expected the other mailbox to be delivered, got ${JSON.stringify(store.sent)}`,
    )
    assert(
      delivered[0].sender_domain === "notify.bmbpalmbeach.com",
      `expected the company sender domain, got ${delivered[0].sender_domain}`,
    )
    assertNotDelivered(store, "victim@gmail.com", "must not also deliver the suppressed mailbox")
  })
})
