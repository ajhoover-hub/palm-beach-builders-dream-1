/**
 * Security property for the legacy contact email function:
 * a Resend send must not name an address that is on the suppression list,
 * compared the same way the product stores those addresses (case-insensitive).
 * If the suppression list cannot be read, no Resend send may be submitted.
 *
 * The legacy handler is started as it ships and its Resend client is pointed
 * at a local recorder via RESEND_BASE_URL, which resend@2.0.0 reads before
 * POST /emails. Suppression reads use the PostgREST shape from
 * @supabase/postgrest-js 2.91.0 (GET /rest/v1/suppressed_emails, email=eq.<value>).
 * `eq` is case-sensitive, matching that client. Rows are stored lowercased,
 * which is how unsubscribe and bounce suppression write them.
 *
 * Removing the legacy function satisfies the property: there is no send.
 */
import { assert } from "jsr:@std/assert@1";

const OFFICE_INBOX = "ajhoover@mac.com";
const OPTED_OUT = "opted-out@example.com";
const FUNCTION_URL = new URL(
  "../supabase/functions/send-contact-email/index.ts",
  import.meta.url,
);

type SendRecord = {
  to: string[];
  cc: string[];
  bcc: string[];
};

type Harness = {
  suppressed: Set<string>;
  sends: SendRecord[];
  lookups: URL[];
  failLookups: boolean;
};

function normalize(address: string): string {
  return address.trim().toLowerCase();
}

function asAddresses(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function recipients(send: SendRecord): string[] {
  return [...send.to, ...send.cc, ...send.bcc];
}

function matchesSuppressed(address: string, suppressed: Set<string>): boolean {
  return suppressed.has(normalize(address));
}

function assertNoDeliveryToSuppressed(harness: Harness, label: string): void {
  const delivered = harness.sends.flatMap((send) =>
    recipients(send).filter((address) =>
      matchesSuppressed(address, harness.suppressed)
    )
  );
  assert(
    delivered.length === 0,
    `${label}: Resend received a send for a suppressed address: ${
      delivered.join(", ")
    }. Sends: ${JSON.stringify(harness.sends)}`,
  );
}

function parseEqFilters(url: URL): { column: string; value: string }[] | null {
  const filters: { column: string; value: string }[] = [];
  for (const [column, raw] of url.searchParams.entries()) {
    if (column === "select" || column === "limit" || column === "offset" || column === "order") {
      continue;
    }
    if (!raw.startsWith("eq.")) return null;
    filters.push({ column, value: raw.slice(3) });
  }
  return filters;
}

function startHarness(): { harness: Harness; baseUrl: string; stop: () => Promise<void> } {
  const harness: Harness = {
    suppressed: new Set<string>(),
    sends: [],
    lookups: [],
    failLookups: false,
  };

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
    const url = new URL(req.url);

    if (req.method === "POST" && (url.pathname === "/emails" || url.pathname.startsWith("/emails/"))) {
      const body = await req.json();
      harness.sends.push({
        to: asAddresses(body.to),
        cc: asAddresses(body.cc),
        bcc: asAddresses(body.bcc),
      });
      return Response.json({ id: "recorded-send" });
    }

    if (url.pathname.endsWith("/suppressed_emails")) {
      harness.lookups.push(url);
      if (harness.failLookups) {
        return Response.json(
          {
            code: "PGRST000",
            details: "suppression store unavailable",
            hint: null,
            message: "suppression store unavailable",
          },
          { status: 500 },
        );
      }

      const filters = parseEqFilters(url);
      if (filters === null) {
        return Response.json(
          {
            code: "PGRST100",
            details: "unsupported suppression filter",
            hint: null,
            message: "unsupported suppression filter",
          },
          { status: 400 },
        );
      }

      let rows = [...harness.suppressed].map((email) => ({ id: email, email }));
      for (const filter of filters) {
        rows = rows.filter((row) => {
          const cell = filter.column === "email" ? row.email : "";
          return cell === filter.value;
        });
      }

      const accept = req.headers.get("accept") ?? "";
      if (accept.includes("application/vnd.pgrst.object+json")) {
        if (rows.length === 1) return Response.json(rows[0]);
        return Response.json(
          {
            code: "PGRST116",
            details: "The result contains 0 rows",
            hint: null,
            message: "JSON object requested, multiple (or no) rows returned",
          },
          { status: 406 },
        );
      }
      return Response.json(rows);
    }

    return new Response("not found", { status: 404 });
  });

  const port = server.addr.port;
  return {
    harness,
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => server.shutdown(),
  };
}

async function postContact(
  body: Record<string, string>,
): Promise<Response> {
  return await fetch("http://127.0.0.1:8000/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Placeholder credential. The shipped handler does not inspect it.
      authorization: "Bearer anon-test-placeholder",
      apikey: "anon-test-placeholder",
    },
    body: JSON.stringify(body),
  });
}

async function waitForListener(child: Deno.ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.stdout === null) break;
    try {
      const response = await fetch("http://127.0.0.1:8000/", { method: "OPTIONS" });
      await response.body?.cancel();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error("legacy contact email function did not accept connections");
}

Deno.test({
  name: "legacy contact email does not deliver to a suppressed address",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    let functionExists = true;
    try {
      await Deno.stat(FUNCTION_URL);
    } catch {
      functionExists = false;
    }

    const { harness, baseUrl, stop } = startHarness();
    let child: Deno.ChildProcess | undefined;
    const stderrChunks: string[] = [];

    try {
      if (functionExists) {
        const command = new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "--allow-net",
            "--allow-env",
            FUNCTION_URL.pathname,
          ],
          cwd: new URL("..", import.meta.url).pathname,
          clearEnv: true,
          env: {
            HOME: Deno.env.get("HOME") ?? "",
            RESEND_API_KEY: "re_test_placeholder",
            RESEND_BASE_URL: baseUrl,
            SUPABASE_URL: baseUrl,
            SUPABASE_SERVICE_ROLE_KEY: "service-role-test-placeholder",
          },
          stdout: "piped",
          stderr: "piped",
        });
        child = command.spawn();
        const decode = new TextDecoder();
        child.stderr.pipeTo(
          new WritableStream({
            write: (chunk) => {
              stderrChunks.push(decode.decode(chunk));
            },
          }),
        ).catch(() => {});
        child.stdout.pipeTo(new WritableStream({ write: () => {} })).catch(() => {});
        await waitForListener(child);
      }

      await t.step("confirmation is not sent to an opted-out visitor", async () => {
        harness.sends = [];
        harness.lookups = [];
        harness.failLookups = false;
        harness.suppressed = new Set([OPTED_OUT]);

        if (functionExists) {
          const response = await postContact({
            firstName: "Ada",
            lastName: "Lovelace",
            email: "Opted-Out@Example.com",
            phone: "555-0100",
            message: "This address has unsubscribed",
          });
          await response.body?.cancel();
        }

        assertNoDeliveryToSuppressed(
          harness,
          "visitor confirmation after unsubscribe",
        );
      });

      await t.step("style-book confirmation is not sent to an opted-out visitor", async () => {
        harness.sends = [];
        harness.lookups = [];
        harness.failLookups = false;
        harness.suppressed = new Set([OPTED_OUT]);

        if (functionExists) {
          const response = await postContact({
            firstName: "Ada",
            email: "Opted-Out@Example.com",
            source: "style-book",
            style: "Coastal",
          });
          await response.body?.cancel();
        }

        assertNoDeliveryToSuppressed(
          harness,
          "style-book confirmation after unsubscribe",
        );
      });

      await t.step("office notice is not sent when the office inbox is suppressed", async () => {
        harness.sends = [];
        harness.lookups = [];
        harness.failLookups = false;
        harness.suppressed = new Set([OFFICE_INBOX]);

        if (functionExists) {
          const response = await postContact({
            firstName: "Grace",
            lastName: "Hopper",
            email: "grace.hopper@example.com",
            phone: "555-0199",
            message: "Office inbox has unsubscribed",
          });
          await response.body?.cancel();
        }

        assertNoDeliveryToSuppressed(
          harness,
          "office notice after the office inbox unsubscribed",
        );
      });

      await t.step("no send is submitted when the suppression list cannot be read", async () => {
        harness.sends = [];
        harness.lookups = [];
        harness.failLookups = true;
        harness.suppressed = new Set([OPTED_OUT, OFFICE_INBOX]);

        if (functionExists) {
          const response = await postContact({
            firstName: "Ada",
            lastName: "Lovelace",
            email: "Opted-Out@Example.com",
            message: "Suppression store is down",
          });
          await response.body?.cancel();
        }

        assert(
          harness.sends.length === 0,
          `suppression lookup failed closed, but Resend still received ${harness.sends.length} send(s): ${
            JSON.stringify(harness.sends)
          }`,
        );
      });
    } catch (error) {
      const stderr = stderrChunks.join("");
      if (stderr.trim()) {
        console.error(stderr);
      }
      throw error;
    } finally {
      if (child !== undefined) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
        await child.status.catch(() => {});
      }
      await stop();
    }
  },
});
