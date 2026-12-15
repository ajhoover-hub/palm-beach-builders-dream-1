// Security property: a recipient who is on the suppression list must not be
// handed to the provider, including mail that was queued before they opted out.
// The row is stored lowercased by handle-email-unsubscribe; the queued "to"
// keeps the address the caller submitted. Delivery is compared case-insensitively.
import { expireVisibility, freshState, loadState, queueTargets, saveState, type EmailState } from "../_test_support/state.ts"

const ROOT = new URL("../../..", import.meta.url).pathname
const IMPORT_MAP = new URL("../_test_support/import_map.json", import.meta.url).pathname
const SEND_FN = new URL("../send-transactional-email/index.ts", import.meta.url).pathname
const UNSUBSCRIBE_FN = new URL("../handle-email-unsubscribe/index.ts", import.meta.url).pathname
const WORKER_FN = new URL("./index.ts", import.meta.url).pathname
const BASE = "http://127.0.0.1:8000/"

const VICTIM = "Victim.Inquiry@Example.com"
const STILL_SUBSCRIBED = "still.listening@example.com"
const AUTH_VICTIM = "Queued.Auth@Example.com"
const AUTH_KEEP = "auth.keep@example.com"

function bearer(role: string): string {
  const enc = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
  return `Bearer ${enc({ alg: "none", typ: "JWT" })}.${enc({ role })}.placeholder`
}

const ANON = bearer("anon")
const SERVICE = bearer("service_role")

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface Server {
  stop: () => Promise<void>
  logs: () => string
}

function startServer(script: string, statePath: string): Server {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", `--import-map=${IMPORT_MAP}`, script],
    cwd: ROOT,
    env: {
      ...Deno.env.toObject(),
      EMAIL_TEST_STATE_PATH: statePath,
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
      LOVABLE_API_KEY: "test-lovable-api-key",
      LOVABLE_SEND_URL: "http://127.0.0.1:9/send",
    },
    stdout: "piped",
    stderr: "piped",
  }).spawn()

  let logs = ""
  const decoder = new TextDecoder()
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      logs += decoder.decode(value)
    }
  }
  drain(child.stdout)
  drain(child.stderr)

  return {
    logs: () => logs,
    stop: async () => {
      try {
        child.kill("SIGTERM")
      } catch {
        // already exited
      }
      await child.status
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        try {
          await fetch(BASE)
          await delay(50)
        } catch {
          return
        }
      }
    },
  }
}

async function waitUntilUp(server: Server): Promise<void> {
  const deadline = Date.now() + 120_000
  let lastError = ""
  while (Date.now() < deadline) {
    try {
      const response = await fetch(BASE)
      await response.text()
      return
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await delay(200)
  }
  throw new Error(`edge function did not listen: ${lastError}\n${server.logs()}`)
}

async function withServer(script: string, statePath: string, body: () => Promise<void>): Promise<void> {
  const server = startServer(script, statePath)
  try {
    await waitUntilUp(server)
    await body()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\n--- function logs ---\n${server.logs()}`)
  } finally {
    await server.stop()
  }
}

async function postJson(path: string, payload: unknown, authorization?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (authorization) headers.Authorization = authorization
  const response = await fetch(new URL(path, BASE), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  let body: Record<string, unknown> = {}
  if (text) body = JSON.parse(text) as Record<string, unknown>
  return { status: response.status, body }
}

async function enqueueConfirmation(templateName: string, recipientEmail: string): Promise<void> {
  const result = await postJson("/", {
    templateName,
    recipientEmail,
    idempotencyKey: `${templateName}-${recipientEmail}-${crypto.randomUUID()}`,
    templateData: { firstName: "Ada", style: "Anglo-Caribbean" },
  }, ANON)
  if (result.status !== 200 || result.body.queued !== true) {
    throw new Error(`expected ${templateName} to queue for ${recipientEmail}, got ${result.status} ${JSON.stringify(result.body)}`)
  }
}

function deliveredTo(state: EmailState, email: string): string[] {
  return state.sends
    .map((send) => String(send.to ?? ""))
    .filter((to) => to.toLowerCase() === email.toLowerCase())
}

function assertNeverDelivered(state: EmailState, email: string): void {
  const hits = deliveredTo(state, email)
  if (hits.length > 0) {
    throw new Error(
      `${email} was handed to the provider after suppression: ${JSON.stringify(state.sends)}`,
    )
  }
}

function assertDelivered(state: EmailState, email: string): void {
  if (deliveredTo(state, email).length === 0) {
    throw new Error(
      `expected ${email} to be delivered, provider calls were ${JSON.stringify(state.sends.map((send) => send.to))}`,
    )
  }
}

function enqueueAuth(state: EmailState, to: string, token: string): void {
  const messageId = crypto.randomUUID()
  state.nextId += 1
  const msgId = state.nextId
  state.queues.auth_emails.push({
    msg_id: msgId,
    read_ct: 0,
    enqueued_at: new Date().toISOString(),
    invisible_until: null,
    message: {
      message_id: messageId,
      to,
      from: "Beau Monde Builders <noreply@bmbpalmbeach.com>",
      sender_domain: "notify.bmbpalmbeach.com",
      subject: "Account email",
      html: "<p>account</p>",
      text: "account",
      purpose: "auth",
      label: "auth",
      idempotency_key: messageId,
      unsubscribe_token: token,
      queued_at: new Date().toISOString(),
    },
  })
  state.tables.email_unsubscribe_tokens.push({
    id: crypto.randomUUID(),
    token,
    email: to.toLowerCase(),
    created_at: new Date().toISOString(),
    used_at: null,
  })
}

Deno.test("queued mail is not delivered after unsubscribe while the worker is paused", async () => {
  const statePath = await Deno.makeTempFile({ suffix: ".json" })
  saveState(statePath, freshState())

  await withServer(SEND_FN, statePath, async () => {
    await enqueueConfirmation("contact-confirmation", VICTIM)
    await enqueueConfirmation("style-book-confirmation", VICTIM)
    await enqueueConfirmation("contact-confirmation", STILL_SUBSCRIBED)
  })

  const queued = loadState(statePath)
  const transactional = queueTargets(queued, "transactional_emails")
  if (transactional.length !== 3) {
    throw new Error(`expected three queued messages, got ${JSON.stringify(transactional)}`)
  }
  const victimToken = queued.tables.email_unsubscribe_tokens.find(
    (row) => String(row.email).toLowerCase() === VICTIM.toLowerCase(),
  )
  if (!victimToken) throw new Error("confirmation enqueue did not store an unsubscribe token")

  const authVictimToken = crypto.randomUUID()
  const authKeepToken = crypto.randomUUID()
  enqueueAuth(queued, AUTH_VICTIM, authVictimToken)
  enqueueAuth(queued, AUTH_KEEP, authKeepToken)
  saveState(statePath, queued)

  await withServer(UNSUBSCRIBE_FN, statePath, async () => {
    for (const token of [String(victimToken.token), authVictimToken]) {
      const result = await postJson(`/?token=${encodeURIComponent(token)}`, { token })
      if (result.status !== 200 || result.body.success !== true) {
        throw new Error(`unsubscribe failed: ${result.status} ${JSON.stringify(result.body)}`)
      }
    }
  })

  const suppressed = loadState(statePath)
  for (const email of [VICTIM, AUTH_VICTIM]) {
    const row = suppressed.tables.suppressed_emails.find(
      (entry) => String(entry.email).toLowerCase() === email.toLowerCase(),
    )
    if (!row) throw new Error(`${email} was not written to suppressed_emails`)
  }
  if (queueTargets(suppressed, "transactional_emails").length !== 3) {
    throw new Error("unsubscribe removed queued transactional mail")
  }
  if (queueTargets(suppressed, "auth_emails").length !== 2) {
    throw new Error("unsubscribe removed queued auth mail")
  }

  await withServer(SEND_FN, statePath, async () => {
    const again = await postJson("/", {
      templateName: "contact-confirmation",
      recipientEmail: VICTIM,
      idempotencyKey: `again-${crypto.randomUUID()}`,
      templateData: { firstName: "Ada" },
    }, ANON)
    if (again.body.queued === true) {
      throw new Error("a new confirmation was queued after unsubscribe")
    }
  })
  if (queueTargets(loadState(statePath), "transactional_emails").length !== 3) {
    throw new Error("enqueue-time suppression check did not keep the queue unchanged")
  }

  const paused = loadState(statePath)
  paused.tables.email_send_state[0].retry_after_until = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  saveState(statePath, paused)

  await withServer(WORKER_FN, statePath, async () => {
    const skipped = await postJson("/", {}, SERVICE)
    if (skipped.status !== 200) {
      throw new Error(`paused worker returned ${skipped.status} ${JSON.stringify(skipped.body)}`)
    }
    const duringPause = loadState(statePath)
    if (duringPause.sends.length !== 0) {
      throw new Error(`worker delivered mail during the rate-limit pause: ${JSON.stringify(duringPause.sends)}`)
    }
    if (queueTargets(duringPause, "transactional_emails").length !== 3 || queueTargets(duringPause, "auth_emails").length !== 2) {
      throw new Error("paused worker dropped queued mail")
    }

    const resumed = loadState(statePath)
    resumed.tables.email_send_state[0].retry_after_until = null
    saveState(statePath, resumed)

    const sent = await postJson("/", {}, SERVICE)
    if (sent.status !== 200) {
      throw new Error(`worker returned ${sent.status} ${JSON.stringify(sent.body)}`)
    }
    let after = loadState(statePath)
    assertNeverDelivered(after, VICTIM)
    assertNeverDelivered(after, AUTH_VICTIM)
    assertDelivered(after, STILL_SUBSCRIBED)
    assertDelivered(after, AUTH_KEEP)

    expireVisibility(after)
    saveState(statePath, after)
    const again = await postJson("/", {}, SERVICE)
    if (again.status !== 200) {
      throw new Error(`follow-up worker returned ${again.status} ${JSON.stringify(again.body)}`)
    }
    after = loadState(statePath)
    assertNeverDelivered(after, VICTIM)
    assertNeverDelivered(after, AUTH_VICTIM)
  })
})

Deno.test("suppression that lands when the queued message is claimed still blocks that delivery", async () => {
  const statePath = await Deno.makeTempFile({ suffix: ".json" })
  saveState(statePath, freshState())

  await withServer(SEND_FN, statePath, async () => {
    await enqueueConfirmation("contact-confirmation", VICTIM)
    await enqueueConfirmation("style-book-confirmation", STILL_SUBSCRIBED)
  })

  const before = loadState(statePath)
  if (before.tables.suppressed_emails.length !== 0) {
    throw new Error("recipient was suppressed before the worker claimed the queue")
  }
  before.suppressOnClaim = VICTIM
  saveState(statePath, before)

  await withServer(WORKER_FN, statePath, async () => {
    const first = await postJson("/", {}, SERVICE)
    if (first.status !== 200) {
      throw new Error(`worker returned ${first.status} ${JSON.stringify(first.body)}`)
    }
    let state = loadState(statePath)
    assertNeverDelivered(state, VICTIM)
    assertDelivered(state, STILL_SUBSCRIBED)

    expireVisibility(state)
    saveState(statePath, state)
    const second = await postJson("/", {}, SERVICE)
    if (second.status !== 200) {
      throw new Error(`follow-up worker returned ${second.status} ${JSON.stringify(second.body)}`)
    }
    state = loadState(statePath)
    assertNeverDelivered(state, VICTIM)
  })
})
