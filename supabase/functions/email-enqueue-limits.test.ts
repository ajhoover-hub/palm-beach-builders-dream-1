/**
 * Run from the repository root:
 *   deno test --no-check --allow-net --allow-env --allow-read --config supabase/functions/send-transactional-email/deno.json supabase/functions/email-enqueue-limits.test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@1";

type Msg = { msg_id: number; read_ct: number; message: Record<string, unknown>; visibleAt: number };

let queues: Record<string, Msg[]>;
let state: Record<string, unknown>;
let slots: Map<string, number>;
let providerCalls: string[];
let nextId: number;

function reset(): void {
  queues = { auth_emails: [], transactional_emails: [], auth_emails_dlq: [], transactional_emails_dlq: [] };
  state = {
    id: 1,
    retry_after_until: null,
    transactional_retry_after_until: null,
    batch_size: 10,
    send_delay_ms: 0,
    auth_email_ttl_minutes: 15,
    transactional_email_ttl_minutes: 60,
  };
  slots = new Map();
  providerCalls = [];
  nextId = 1;
}
reset();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/v1/messaging/email/prepare-uploads") return new Response(null, { status: 204 });
  if (url.pathname === "/v1/messaging/email/send") {
    const body = await req.json() as { message_id: string };
    providerCalls.push(body.message_id);
    return new Response("rate limited", { status: 429, headers: { "Retry-After": "60" } });
  }
  const [, , , table, fn] = url.pathname.split("/");
  if (table === "rpc") {
    const args = await req.json() as Record<string, unknown>;
    if (fn === "claim_email_enqueue_slot") {
      const key = String(args.p_bucket);
      const count = (slots.get(key) ?? 0) + 1;
      slots.set(key, count);
      return json(count <= Number(args.p_max_requests));
    }
    if (fn === "enqueue_email") {
      const id = nextId++;
      queues[String(args.queue_name)].push({
        msg_id: id,
        read_ct: 0,
        message: args.payload as Record<string, unknown>,
        visibleAt: Date.now(),
      });
      return json(id);
    }
    if (fn === "read_email_batch") {
      const now = Date.now();
      const batch = queues[String(args.queue_name)].filter((m) => m.visibleAt <= now)
        .slice(0, Number(args.batch_size));
      for (const m of batch) {
        m.read_ct++;
        m.visibleAt = now + Number(args.vt) * 1000;
      }
      return json(batch.map(({ msg_id, read_ct, message }) => ({ msg_id, read_ct, message })));
    }
    return json(true);
  }
  if (table === "email_send_state") {
    if (req.method === "PATCH") {
      Object.assign(state, await req.json());
      return new Response(null, { status: 204 });
    }
    return json(state);
  }
  if (table === "email_unsubscribe_tokens" && req.method === "GET") {
    return json({ token: "placeholder-token", used_at: null });
  }
  if (req.method === "GET") {
    return (req.headers.get("accept") ?? "").includes("vnd.pgrst.object")
      ? json({ code: "PGRST116", message: "no rows" }, 406)
      : json([]);
  }
  return new Response(null, { status: 201 });
}

const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, handle);
const origin = `http://127.0.0.1:${server.addr.port}`;
Deno.env.set("SUPABASE_URL", origin);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-placeholder");
Deno.env.set("LOVABLE_API_KEY", "test-api-key-placeholder");
Deno.env.set("LOVABLE_SEND_URL", `${origin}/v1/messaging/email/send`);

const realServe = Deno.serve;
const handlers: Array<(req: Request) => Promise<Response>> = [];
Deno.serve = ((...args: unknown[]) => {
  handlers.push(args.find((a) => typeof a === "function") as (req: Request) => Promise<Response>);
  return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref() {}, unref() {}, addr: server.addr };
}) as typeof Deno.serve;
await import("./send-transactional-email/index.ts");
await import("./process-email-queue/index.ts");
Deno.serve = realServe;
const [sendEmail, processQueue] = handlers;

function jwt(role: string): string {
  const enc = (v: unknown) => btoa(JSON.stringify(v)).replaceAll("=", "");
  return `Bearer ${enc({ alg: "HS256" })}.${enc({ role })}.sig`;
}

function inquiry(ip: string, n: number): Promise<Response> {
  return sendEmail(new Request(`${origin}/send-transactional-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: jwt("anon"), "x-forwarded-for": ip },
    body: JSON.stringify({
      templateName: "contact-notification",
      idempotencyKey: `burst-${n}`,
      templateData: { fullName: `Sender ${n}`, email: `s${n}@example.com`, message: "hi" },
    }),
  }));
}

async function runWorker(): Promise<Record<string, unknown>> {
  const res = await processQueue(new Request(`${origin}/process-email-queue`, {
    method: "POST",
    headers: { Authorization: jwt("service_role") },
  }));
  return await res.json();
}

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  ...opts,
  name: "one caller cannot keep enqueuing, sequentially or in parallel, while another caller still can",
  async fn() {
    reset();
    const sequential = [];
    for (let i = 0; i < 10; i++) sequential.push((await inquiry("198.51.100.1", i)).status);
    const parallel = await Promise.all(
      Array.from({ length: 20 }, (_, i) => inquiry("198.51.100.1", 100 + i).then((r) => r.status)),
    );
    const accepted = [...sequential, ...parallel].filter((s) => s === 200).length;
    assert(accepted <= 6, `caller enqueued ${accepted} messages`);
    assertEquals(sequential.at(-1), 429);
    assertEquals((await inquiry("198.51.100.2", 999)).status, 200);
    assertEquals(queues.transactional_emails.length, accepted + 1);
  },
});

Deno.test({
  ...opts,
  name: "rotating caller addresses is bounded by the global enqueue cap",
  async fn() {
    reset();
    let accepted = 0;
    for (let i = 0; i < 300; i++) {
      if ((await inquiry(`203.0.113.${i % 250}`, i)).status === 200) accepted++;
    }
    assertEquals(accepted, 120);
    assertEquals(queues.transactional_emails.length, 120);
  },
});

Deno.test({
  ...opts,
  name: "a transactional rate limit does not pause auth mail",
  async fn() {
    reset();
    assertEquals((await inquiry("192.0.2.1", 1)).status, 200);
    assertEquals((await runWorker()).stopped, "rate_limited");
    assertEquals(state.retry_after_until, null);
    assert(state.transactional_retry_after_until);

    queues.auth_emails.push({
      msg_id: nextId++,
      read_ct: 0,
      visibleAt: Date.now(),
      message: {
        message_id: "auth-1",
        to: "user@example.com",
        from: "x <noreply@example.com>",
        sender_domain: "notify.example.com",
        subject: "Confirm",
        html: "<p>x</p>",
        text: "x",
        purpose: "auth",
        label: "auth-signup",
        queued_at: new Date().toISOString(),
      },
    });
    const before = providerCalls.length;
    await runWorker();
    assertEquals(providerCalls.slice(before), ["auth-1"]);
    assert(state.retry_after_until, "auth 429 should still pause every queue");
    assertEquals((await runWorker()).skipped, true);
  },
});
