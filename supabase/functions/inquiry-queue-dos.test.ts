/**
 * Security properties for public inquiry mail.
 *
 * Run from the repository root:
 *   deno test --no-check --allow-net --allow-env --allow-read --config supabase/functions/send-transactional-email/deno.json supabase/functions/inquiry-queue-dos.test.ts
 *
 * The queue stand-in follows public.enqueue_email / read_email_batch /
 * delete_email / move_to_dlq in supabase/migrations/20260603215630_email_infra.sql
 * and pgmq 1.5.1 send/read/delete (immediately visible send, read hides a
 * message for vt seconds and increments read_ct, delete removes by msg_id).
 * The email API stand-in follows @lovable.dev/email-js 0.19.0, the version the
 * unpinned npm: import resolved to when these tests ran: prepare-uploads then
 * POST the send URL, and a 429 with Retry-After becomes EmailAPIError.
 */
import { assert, assertEquals } from "jsr:@std/assert@1";

const ALLOWED_LOG_STATUSES = new Set([
  "pending",
  "sent",
  "suppressed",
  "failed",
  "bounced",
  "complained",
  "dlq",
]);

const ATTACK_TEMPLATES = [
  "contact-notification",
  "style-book-notification",
  "contact-confirmation",
  "style-book-confirmation",
] as const;

interface QueueMessage {
  msg_id: number;
  read_ct: number;
  message: Record<string, unknown>;
  visibleAt: number;
}

interface SendState {
  id: number;
  retry_after_until: string | null;
  batch_size: number;
  send_delay_ms: number;
  auth_email_ttl_minutes: number;
  transactional_email_ttl_minutes: number;
  updated_at: string;
}

interface ProviderCall {
  messageId: string;
  status: number;
}

const realServe = Deno.serve;
let clockShiftMs = 0;
const RealDate = Date;

class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) {
      super(RealDate.now() + clockShiftMs);
    } else {
      super(...(args as [string | number | Date]));
    }
  }

  static override now(): number {
    return RealDate.now() + clockShiftMs;
  }
}

globalThis.Date = ShiftedDate as DateConstructor;

const queues = new Map<string, QueueMessage[]>();
const logs: Record<string, unknown>[] = [];
const tokens: Record<string, unknown>[] = [];
const suppressed: Record<string, unknown>[] = [];
let nextMsgId = 1;
let state: SendState;
const providerCalls: ProviderCall[] = [];
let providerMode: "normal" | "always429" = "normal";

function resetStore(): void {
  clockShiftMs = 0;
  queues.clear();
  for (const name of [
    "auth_emails",
    "transactional_emails",
    "auth_emails_dlq",
    "transactional_emails_dlq",
  ]) {
    queues.set(name, []);
  }
  logs.length = 0;
  tokens.length = 0;
  suppressed.length = 0;
  nextMsgId = 1;
  providerCalls.length = 0;
  providerMode = "normal";
  state = {
    id: 1,
    retry_after_until: null,
    batch_size: 10,
    send_delay_ms: 200,
    auth_email_ttl_minutes: 15,
    transactional_email_ttl_minutes: 60,
    updated_at: new Date().toISOString(),
  };
}

function queueOf(name: string): QueueMessage[] {
  const queue = queues.get(name);
  if (!queue) throw new Error(`unknown queue ${name}`);
  return queue;
}

function attackBacklog(): number {
  return queueOf("transactional_emails").filter((msg) =>
    String(msg.message.idempotency_key ?? "").startsWith("attack-")
  ).length;
}

function providerSaturated(): boolean {
  return providerMode === "normal" && attackBacklog() > state.batch_size;
}

resetStore();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function matches(row: Record<string, unknown>, params: URLSearchParams): boolean {
  for (const [key, raw] of params) {
    if (key === "select" || key === "on_conflict" || key === "columns") continue;
    if (raw.startsWith("eq.")) {
      if (String(row[key]) !== raw.slice(3)) return false;
    } else if (raw.startsWith("in.(") && raw.endsWith(")")) {
      const allowed = raw.slice(4, -1).split(",").filter((part) => part.length > 0);
      if (!allowed.includes(String(row[key]))) return false;
    } else {
      throw new Error(`unsupported filter ${key}=${raw}`);
    }
  }
  return true;
}

function tableRows(name: string): Record<string, unknown>[] {
  if (name === "email_send_log") return logs;
  if (name === "email_unsubscribe_tokens") return tokens;
  if (name === "suppressed_emails") return suppressed;
  if (name === "email_send_state") return [state as unknown as Record<string, unknown>];
  throw new Error(`unknown table ${name}`);
}

async function handleRest(req: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "rest" || parts[1] !== "v1") {
    return json({ message: `no route ${url.pathname}` }, 404);
  }

  if (parts[2] === "rpc") {
    const fn = parts[3];
    const args = await req.json() as Record<string, unknown>;
    if (fn === "enqueue_email") {
      const queue = queueOf(String(args.queue_name));
      const msg: QueueMessage = {
        msg_id: nextMsgId++,
        read_ct: 0,
        message: args.payload as Record<string, unknown>,
        visibleAt: Date.now(),
      };
      queue.push(msg);
      return json(msg.msg_id);
    }
    if (fn === "read_email_batch") {
      const queue = queueOf(String(args.queue_name));
      const batchSize = Number(args.batch_size);
      const vtMs = Number(args.vt) * 1000;
      const now = Date.now();
      const visible = queue
        .filter((msg) => msg.visibleAt <= now)
        .sort((a, b) => a.msg_id - b.msg_id)
        .slice(0, batchSize);
      for (const msg of visible) {
        msg.read_ct += 1;
        msg.visibleAt = now + vtMs;
      }
      return json(visible.map((msg) => ({
        msg_id: msg.msg_id,
        read_ct: msg.read_ct,
        message: msg.message,
      })));
    }
    if (fn === "delete_email") {
      const queue = queueOf(String(args.queue_name));
      const id = Number(args.message_id);
      const index = queue.findIndex((msg) => msg.msg_id === id);
      if (index < 0) return json(false);
      queue.splice(index, 1);
      return json(true);
    }
    if (fn === "move_to_dlq") {
      const source = queueOf(String(args.source_queue));
      const dlq = queueOf(String(args.dlq_name));
      const id = Number(args.message_id);
      const index = source.findIndex((msg) => msg.msg_id === id);
      if (index >= 0) source.splice(index, 1);
      const moved: QueueMessage = {
        msg_id: nextMsgId++,
        read_ct: 0,
        message: args.payload as Record<string, unknown>,
        visibleAt: Date.now(),
      };
      dlq.push(moved);
      return json(moved.msg_id);
    }
    return json({ message: `unknown rpc ${fn}` }, 404);
  }

  const table = parts[2];
  const rows = tableRows(table);
  const selected = rows.filter((row) => matches(row, url.searchParams));
  const wantsObject = (req.headers.get("accept") ?? "").includes(
    "application/vnd.pgrst.object+json",
  );

  if (req.method === "GET") {
    if (wantsObject) {
      if (selected.length !== 1) {
        return json({
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
          details: `Results contain ${selected.length} rows`,
        }, 406);
      }
      return json(selected[0]);
    }
    return json(selected);
  }

  if (req.method === "POST") {
    const body = await req.json();
    const incoming = Array.isArray(body) ? body : [body];
    const prefer = req.headers.get("prefer") ?? "";
    const ignoreDuplicates = prefer.includes("ignore-duplicates");
    if (table === "email_send_log") {
      for (const row of incoming) {
        if (!ALLOWED_LOG_STATUSES.has(String(row.status))) {
          return json({
            code: "23514",
            message: 'new row for relation "email_send_log" violates check constraint "email_send_log_status_check"',
          }, 400);
        }
        logs.push({ id: crypto.randomUUID(), ...row });
      }
      return new Response(null, { status: 201 });
    }
    if (table === "email_unsubscribe_tokens") {
      for (const row of incoming) {
        const email = String(row.email);
        if (tokens.some((token) => token.email === email)) {
          if (ignoreDuplicates) continue;
          return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
        }
        tokens.push({ id: crypto.randomUUID(), used_at: null, ...row });
      }
      return new Response(null, { status: 201 });
    }
    return json({ message: `insert into ${table} is not supported` }, 400);
  }

  if (req.method === "PATCH") {
    const body = await req.json() as Record<string, unknown>;
    if (table !== "email_send_state") {
      return json({ message: `update ${table} is not supported` }, 400);
    }
    const targets = rows.filter((row) => matches(row, url.searchParams));
    if (targets.length !== 1) return json({ message: "expected one send-state row" }, 400);
    Object.assign(state, body);
    return new Response(null, { status: 204 });
  }

  return json({ message: `method ${req.method}` }, 405);
}

async function handleEmailApi(req: Request, url: URL): Promise<Response> {
  if (url.pathname === "/v1/messaging/email/prepare-uploads") {
    return new Response(null, { status: 204 });
  }
  if (url.pathname !== "/v1/messaging/email/send") {
    return json({ message: `no email route ${url.pathname}` }, 404);
  }
  const body = await req.json() as { message_id?: string };
  const messageId = String(body.message_id ?? "");
  const limited = providerMode === "always429" || providerSaturated();
  const status = limited ? 429 : 200;
  providerCalls.push({ messageId, status });
  if (limited) {
    return new Response("rate limited", {
      status: 429,
      headers: { "Retry-After": "60", "Content-Type": "text/plain" },
    });
  }
  return json({ success: true });
}

const server = realServe({ port: 0, hostname: "127.0.0.1" }, (req) => {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/v1/messaging/email/")) return handleEmailApi(req, url);
  return handleRest(req, url);
});
const origin = `http://127.0.0.1:${server.addr.port}`;

Deno.env.set("SUPABASE_URL", origin);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-placeholder");
Deno.env.set("LOVABLE_API_KEY", "test-lovable-api-placeholder");
Deno.env.set("LOVABLE_SEND_URL", `${origin}/v1/messaging/email/send`);

const handlers: Array<(req: Request) => Response | Promise<Response>> = [];
Deno.serve = ((...args: unknown[]) => {
  const handler = args.find((arg) => typeof arg === "function") as (req: Request) => Response;
  handlers.push(handler);
  return {
    finished: Promise.resolve(),
    shutdown: () => Promise.resolve(),
    ref() {},
    unref() {},
    addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" as const },
  };
}) as typeof Deno.serve;

await import("./send-transactional-email/index.ts");
await import("./process-email-queue/index.ts");

const sendInquiry = handlers[0];
const processQueue = handlers[1];

function bearer(role: string): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `Bearer ${encode({ alg: "HS256", typ: "JWT" })}.${encode({ role })}.placeholder`;
}

function inquiryBody(templateName: string, idempotencyKey: string, index: number): Record<string, unknown> {
  if (templateName === "contact-notification") {
    return {
      templateName,
      idempotencyKey,
      templateData: {
        fullName: `Attacker ${index}`,
        email: `attacker-${index}@example.com`,
        phone: "555-0100",
        message: "unsolicited inquiry",
      },
    };
  }
  if (templateName === "style-book-notification") {
    return {
      templateName,
      idempotencyKey,
      templateData: {
        fullName: `Attacker ${index}`,
        email: `attacker-${index}@example.com`,
        style: "Coastal",
        message: "unsolicited style inquiry",
      },
    };
  }
  if (templateName === "contact-confirmation") {
    return {
      templateName,
      idempotencyKey,
      recipientEmail: `attacker-${index}@example.com`,
      templateData: { firstName: "Attacker" },
    };
  }
  return {
    templateName,
    idempotencyKey,
    recipientEmail: `attacker-${index}@example.com`,
    templateData: { firstName: "Attacker", style: "Coastal" },
  };
}

async function postInquiry(
  body: Record<string, unknown>,
  forwardedFor: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await sendInquiry(new Request(`${origin}/send-transactional-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: bearer("anon"),
      "x-forwarded-for": forwardedFor,
    },
    body: JSON.stringify(body),
  }));
  const parsed = await response.json() as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

async function runWorker(): Promise<Record<string, unknown>> {
  const response = await processQueue(new Request(`${origin}/process-email-queue`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: bearer("service_role"),
    },
  }));
  return await response.json() as Record<string, unknown>;
}

function messageByIdempotency(key: string): QueueMessage | undefined {
  for (const queue of queues.values()) {
    const found = queue.find((msg) => msg.message.idempotency_key === key);
    if (found) return found;
  }
  return undefined;
}

function delivered(messageId: string): boolean {
  return providerCalls.some((call) => call.messageId === messageId && call.status === 200);
}

function deadLettered(messageId: string): boolean {
  return queueOf("transactional_emails_dlq").some((msg) => msg.message.message_id === messageId) ||
    queueOf("auth_emails_dlq").some((msg) => msg.message.message_id === messageId);
}

Deno.test({
  name: "delivers a single consultation when the provider accepts mail",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    resetStore();
    const posted = await postInquiry({
      templateName: "contact-notification",
      idempotencyKey: "legitimate-consultation",
      templateData: {
        fullName: "Real Client",
        email: "client@example.com",
        message: "We would like to schedule a consultation.",
      },
    }, "203.0.113.20");
    assertEquals(posted.status, 200);
    assertEquals(posted.body.queued, true);
    const queued = messageByIdempotency("legitimate-consultation");
    assert(queued, "consultation was not stored in transactional_emails");
    const messageId = String(queued.message.message_id);
    await runWorker();
    assert(delivered(messageId), "provider did not accept the consultation");
    assert(!deadLettered(messageId), "consultation was dead-lettered");
  },
});

Deno.test({
  name: "public inquiry burst dead-letters a later consultation",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    resetStore();
    const attempts = state.batch_size + 1;
    for (let index = 0; index < attempts; index++) {
      const templateName = ATTACK_TEMPLATES[index % ATTACK_TEMPLATES.length];
      const idempotencyKey = index === 1 ? "attack-same-key" : `attack-${index}`;
      await postInquiry(
        inquiryBody(templateName, idempotencyKey, index),
        "203.0.113.10",
      );
    }
    // Same idempotency key must not mint a second office message once a caller is limited.
    await postInquiry(
      inquiryBody("contact-notification", "attack-same-key", 99),
      "203.0.113.10",
    );

    const posted = await postInquiry({
      templateName: "contact-notification",
      idempotencyKey: "legitimate-consultation",
      templateData: {
        fullName: "Real Client",
        email: "client@example.com",
        phone: "321-555-0100",
        message: "We would like to schedule a consultation.",
      },
    }, "203.0.113.20");
    assertEquals(posted.status, 200, JSON.stringify(posted.body));
    assertEquals(posted.body.queued, true);
    const queued = messageByIdempotency("legitimate-consultation");
    assert(queued, "a distinct caller could not enqueue a consultation");
    const messageId = String(queued.message.message_id);

    for (let cycle = 0; cycle < 5 && !delivered(messageId); cycle++) {
      clockShiftMs = 0;
      await runWorker();
    }
    if (!delivered(messageId)) {
      clockShiftMs = (state.transactional_email_ttl_minutes + 2) * 60 * 1000;
      for (let cycle = 0; cycle < 5 && !delivered(messageId) && !deadLettered(messageId); cycle++) {
        await runWorker();
      }
    }

    assert(
      delivered(messageId),
      `consultation ${messageId} was not delivered; transactional backlog=${attackBacklog()}, dlq=${deadLettered(messageId)}`,
    );
    assert(
      !deadLettered(messageId),
      "consultation was moved to the dead-letter queue instead of being delivered",
    );
  },
});

Deno.test({
  name: "transactional provider cooldown still delivers authentication mail",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    resetStore();
    providerMode = "always429";
    const posted = await postInquiry({
      templateName: "contact-notification",
      idempotencyKey: "attack-rate-limit",
      templateData: {
        fullName: "Burst",
        email: "burst@example.com",
        message: "flood",
      },
    }, "203.0.113.10");
    assertEquals(posted.body.queued, true);

    const first = await runWorker();
    assertEquals(first.stopped, "rate_limited");

    const authId = crypto.randomUUID();
    const enqueued = await fetch(`${origin}/rest/v1/rpc/enqueue_email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        queue_name: "auth_emails",
        payload: {
          message_id: authId,
          to: "user@example.com",
          from: "Beau Monde Builders <noreply@bmbpalmbeach.com>",
          sender_domain: "notify.bmbpalmbeach.com",
          subject: "Confirm your account",
          html: "<p>Confirm your account</p>",
          text: "Confirm your account",
          purpose: "auth",
          label: "auth-signup",
          idempotency_key: "auth-signup-user",
          queued_at: new Date().toISOString(),
        },
      }),
    });
    assertEquals(enqueued.status, 200);

    await runWorker();
    const authAttempted = providerCalls.some((call) => call.messageId === authId);
    assert(
      authAttempted,
      "authentication mail was not handed to the provider while inquiry mail was rate-limited",
    );
    assert(!deadLettered(authId), "authentication mail was dead-lettered during the inquiry cooldown");
  },
});
