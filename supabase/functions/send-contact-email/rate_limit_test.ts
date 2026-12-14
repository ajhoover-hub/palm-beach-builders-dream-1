/**
 * Security spec for the legacy contact email function.
 *
 * An untrusted caller (no server-side secret; only a public client credential)
 * must not be able to turn every submission into an outbound email. The burst
 * below uses distinct names, addresses, and messages, on both the contact-form
 * and style-book branches.
 *
 * Run:
 *   deno test --no-check --allow-net --allow-env --allow-read --allow-run \
 *     supabase/functions/send-contact-email/rate_limit_test.ts
 *
 * These tests fail while every request still creates email sends.
 */
const HARNESS_FLAG = "CONTACT_EMAIL_RATE_LIMIT_HARNESS";
const LISTEN_PORT = 8000;
const PUBLIC_CLIENT_CREDENTIAL = "public-anon-key-placeholder";
const PLACEHOLDER_RESEND_KEY = "placeholder-not-a-real-key";

function isEmailCreate(method: string, bodyText: string): boolean {
  if (method !== "POST" || !bodyText) return false;
  try {
    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    const hasRecipient = payload.to != null || payload.recipient != null;
    const hasContent = payload.html != null || payload.text != null ||
      payload.subject != null;
    const hasFrom = payload.from != null || payload.sender != null;
    return hasRecipient && hasContent && hasFrom;
  } catch {
    return false;
  }
}

async function runHarness(): Promise<void> {
  const originalFetch = globalThis.fetch;
  Deno.env.set("RESEND_API_KEY", PLACEHOLDER_RESEND_KEY);

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    const method = (init?.method ??
      (input instanceof Request ? input.method : "GET")).toUpperCase();
    const bodyText = typeof init?.body === "string"
      ? init.body
      : input instanceof Request
      ? await input.clone().text()
      : "";

    if (isEmailCreate(method, bodyText)) {
      let to: unknown = null;
      let subject: unknown = null;
      try {
        const payload = JSON.parse(bodyText) as { to?: unknown; subject?: unknown };
        to = payload.to ?? null;
        subject = payload.subject ?? null;
      } catch {
        // Counted as a send from the shape check above; fields stay null.
      }
      console.log(
        `EMAIL_CREATE ${JSON.stringify({ to, subject, url: new URL(url).pathname })}`,
      );
      return new Response(JSON.stringify({ id: "stubbed-email-create" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const host = new URL(url).hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      return originalFetch(input, init);
    }

    // Do not forward other outbound calls. A limiter may contact a store;
    // an email provider must not receive a real request from this test.
    return new Response(JSON.stringify({ error: "outbound blocked in test" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  };

  await import("./index.ts");
}

if (Deno.env.get(HARNESS_FLAG) === "1") {
  await runHarness();
} else {
  Deno.test({
    name:
      "untrusted caller cannot create an email send for every legacy contact submission",
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const indexPath = new URL("./index.ts", import.meta.url);
      try {
        await Deno.stat(indexPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          return;
        }
        throw error;
      }

      const command = new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-net",
          "--allow-env",
          "--allow-read",
          selfPath(),
        ],
        env: {
          RESEND_API_KEY: PLACEHOLDER_RESEND_KEY,
          [HARNESS_FLAG]: "1",
        },
        stdout: "piped",
        stderr: "piped",
      });
      const child = command.spawn();
      const emailCreates: Array<{ to: unknown; subject: unknown }> = [];
      const logs: string[] = [];
      const pump = pumpLines(child.stdout, (line) => {
        logs.push(line);
        recordCreate(line, emailCreates);
      });
      const pumpErr = pumpLines(child.stderr, (line) => {
        logs.push(line);
      });

      try {
        await waitUntilListening(child);
        const submissions = buildSubmissions();
        const responses = await postSubmissions(submissions);
        await waitForCreates(emailCreates, 500);

        const accepted = responses.filter((status) => status >= 200 && status < 300);
        if (emailCreates.length >= submissions.length) {
          throw new Error(
            `A caller presenting only the public client credential caused ${emailCreates.length} email creates from ${submissions.length} submissions (${accepted.length} HTTP 2xx). Distinct messages and addresses were not limited.`,
          );
        }
      } finally {
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        await Promise.race([
          child.status,
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await Promise.allSettled([pump, pumpErr, child.status]);
      }
    },
  });
}

function selfPath(): string {
  return new URL(import.meta.url).pathname;
}

function recordCreate(
  line: string,
  emailCreates: Array<{ to: unknown; subject: unknown }>,
): void {
  const marker = "EMAIL_CREATE ";
  const index = line.indexOf(marker);
  if (index === -1) return;
  const payload = JSON.parse(line.slice(index + marker.length)) as {
    to: unknown;
    subject: unknown;
  };
  emailCreates.push({ to: payload.to, subject: payload.subject });
}

function buildSubmissions(): Array<Record<string, string>> {
  const submissions: Array<Record<string, string>> = [];
  for (let i = 0; i < 10; i++) {
    submissions.push({
      firstName: `Pat${i}`,
      lastName: `Caller${i}`,
      email: `caller${i}@example.com`,
      phone: "555-0100",
      message: `Consultation request ${i} ${crypto.randomUUID()}`,
    });
  }
  for (let i = 0; i < 10; i++) {
    submissions.push({
      firstName: `Style${i}`,
      email: `style${i}@example.com`,
      source: "style-book",
      style: `Coastal ${i} ${crypto.randomUUID()}`,
    });
  }
  return submissions;
}

async function postSubmissions(
  submissions: Array<Record<string, string>>,
): Promise<number[]> {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${PUBLIC_CLIENT_CREDENTIAL}`,
    apikey: PUBLIC_CLIENT_CREDENTIAL,
  };
  const statuses: number[] = [];
  for (const body of submissions.slice(0, 10)) {
    const response = await fetch(`http://127.0.0.1:${LISTEN_PORT}/`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    statuses.push(response.status);
    await response.arrayBuffer();
  }
  const concurrent = await Promise.all(
    submissions.slice(10).map(async (body) => {
      const response = await fetch(`http://127.0.0.1:${LISTEN_PORT}/`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      await response.arrayBuffer();
      return response.status;
    }),
  );
  statuses.push(...concurrent);
  return statuses;
}

async function waitUntilListening(child: Deno.ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const exited = await Promise.race([
      child.status.then((status) => status),
      Promise.resolve(null),
    ]);
    if (exited) {
      throw new Error(
        `legacy contact function exited before listening (code ${exited.code})`,
      );
    }
    try {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port: LISTEN_PORT });
      conn.close();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error("legacy contact function did not accept connections");
}

async function waitForCreates(
  emailCreates: Array<unknown>,
  quietMs: number,
): Promise<void> {
  let last = emailCreates.length;
  let stableFor = 0;
  while (stableFor < quietMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (emailCreates.length === last) {
      stableFor += 50;
    } else {
      last = emailCreates.length;
      stableFor = 0;
    }
  }
}

async function pumpLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      onLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer.length > 0) onLine(buffer);
}
