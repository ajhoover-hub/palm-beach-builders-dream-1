/**
 * Telephone-link injection in inquiry notifications.
 *
 * These tests are the spec for the fix. They fail while a submitted phone
 * that is not a simple subscriber number is placed in a tel: link, and they
 * pass once those values are shown as plain text. A normal subscriber number
 * must still be a tel: link.
 *
 * The render path is the one send-transactional-email uses: the template
 * registry component, rendered with renderAsync, for both HTML and plain text.
 * send-contact-email builds the same kind of link with string interpolation
 * and is exercised through its HTTP handler.
 */
import * as React from "npm:react@18.3.1";
import { renderAsync } from "npm:@react-email/components@0.0.22";
import { TEMPLATES } from "./registry.ts";

const CONTACT = "contact-notification";
const STYLE_BOOK = "style-book-notification";

/** A subscriber number: optional leading +, then digits and visual separators. */
const SUBSCRIBER = /^\+?(?:[0-9]|\([0-9]{3}\))[0-9\s().-]{5,22}[0-9]$/;

const SAFE_NUMBERS = [
  "(561) 555-0100",
  "+1 (561) 555-0100",
  "+1-561-555-0100",
  "561.555.0100",
  "5615550100",
  "+44 20 7946 0958",
  "+1-900-555-0199",
];

const UNSAFE_NUMBERS = [
  "*21*19005551212#",
  "**21*19005551212#",
  "*#21#",
  "*#*#4636#*#*",
  "%2A21%2A19005551212%23",
  "%2a21%2a19005551212%23",
  "%252A21%252A19005551212%2523",
  "+1-561-555-0100;ext=999",
  "+15615550100;phone-context=example.com",
  "+15615550100?isub=9",
  "+1-561-555-0100,123",
  "+15615550100#",
  "5615550100*",
  "tel:*21*19005551212#",
  "+1-561-555-0100\n*21*1#",
  "+1-561-555-0100\r\n*21*1#",
  '"><a href="tel:*21*19005551212#">office',
  "*21*",
  "+1+5615550100",
  "call 5615550100",
];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function decodeHtml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function reactEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function telHrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/gi)]
    .map((match) => decodeHtml(match[1]))
    .filter((href) => href.toLowerCase().startsWith("tel:"));
}

async function renderNotification(
  templateName: string,
  phone: string,
): Promise<{ html: string; text: string }> {
  const template = TEMPLATES[templateName];
  assert(template, `missing template ${templateName}`);
  const props = {
    fullName: "Jane Doe",
    email: "jane@example.com",
    phone,
    message: "Interested in a new build.",
    style: "Anglo-Caribbean",
  };
  const html = await renderAsync(React.createElement(template.component, props));
  const text = await renderAsync(React.createElement(template.component, props), {
    plainText: true,
  });
  return { html, text };
}

function assertSafeLink(html: string, text: string, phone: string, label: string) {
  assert(SUBSCRIBER.test(phone), `${label} fixture ${JSON.stringify(phone)} is not a subscriber number`);
  const hrefs = telHrefs(html);
  assert(
    hrefs.length === 1 && hrefs[0] === `tel:${phone}`,
    `${label} should link tel:${phone} and nothing else, got ${JSON.stringify(hrefs)}`,
  );
  assert(
    !hrefs[0].includes("%"),
    `${label} encoded a subscriber number into the telephone link: ${hrefs[0]}`,
  );
  assert(
    text.includes(phone),
    `${label} plain text dropped the subscriber number ${JSON.stringify(phone)}`,
  );
}

function assertUnsafePlain(html: string, text: string, phone: string, label: string) {
  const hrefs = telHrefs(html);
  assert(
    hrefs.length === 0,
    `${label} built a telephone link from ${JSON.stringify(phone)}: ${JSON.stringify(hrefs)}`,
  );
  assert(
    !/tel\s*:/i.test(text),
    `${label} plain text still contains a tel URI for ${JSON.stringify(phone)}:\n${text}`,
  );
  assert(
    html.includes(reactEscape(phone)),
    `${label} did not show ${JSON.stringify(phone)} as plain text`,
  );
  const collapsed = (value: string) => value.replace(/\s+/g, " ").trim();
  assert(
    collapsed(text).includes(collapsed(phone)),
    `${label} plain text did not show ${JSON.stringify(phone)}`,
  );
}

if (Deno.env.get("PHONE_LINK_CHILD") === "send-contact-email") {
  const realFetch = globalThis.fetch;
  const capturePath = Deno.env.get("PHONE_LINK_CAPTURE");
  if (!capturePath) throw new Error("PHONE_LINK_CAPTURE is required");
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    if (url.includes("api.resend.com")) {
      const body = typeof init?.body === "string" ? init.body : "";
      await Deno.writeTextFile(capturePath, body + "\n", { append: true });
      return new Response(JSON.stringify({ id: "local-test" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (
      url.startsWith("https://deno.land/") ||
      url.startsWith("https://esm.sh/") ||
      url.startsWith("https://registry.npmjs.org/") ||
      url.includes("jsr.io")
    ) {
      return await realFetch(input, init);
    }
    throw new Error(`blocked outbound request to ${url}`);
  };
  Deno.env.set("RESEND_API_KEY", "placeholder");
  await import("../../send-contact-email/index.ts");
} else {
  for (const templateName of [CONTACT, STYLE_BOOK]) {
    Deno.test(`${templateName} keeps a subscriber number as a telephone link`, async () => {
      for (const phone of SAFE_NUMBERS) {
        const rendered = await renderNotification(templateName, phone);
        assertSafeLink(rendered.html, rendered.text, phone, templateName);
      }
    });

    Deno.test(`${templateName} does not put service codes, encodings, or URI parameters in a telephone link`, async () => {
      for (const phone of UNSAFE_NUMBERS) {
        const rendered = await renderNotification(templateName, phone);
        assertUnsafePlain(rendered.html, rendered.text, phone, templateName);
      }
    });
  }

  Deno.test("send-contact-email does not put an unsanitized phone in a telephone link", async () => {
    const capturePath = await Deno.makeTempFile();
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--quiet",
        "--allow-net",
        "--allow-env",
        "--allow-read",
        "--allow-write",
        "--config",
        new URL("../../send-transactional-email/deno.json", import.meta.url).pathname,
        new URL(import.meta.url).pathname,
      ],
      env: {
        PHONE_LINK_CHILD: "send-contact-email",
        PHONE_LINK_CAPTURE: capturePath,
        RESEND_API_KEY: "placeholder",
      },
      stdout: "null",
      stderr: "null",
    }).spawn();

    try {
      await waitForServer(child);
      const cases = [
        { phone: "(561) 555-0100", source: undefined, safe: true },
        { phone: "*21*19005551212#", source: undefined, safe: false },
        { phone: "%2A21%2A19005551212%23", source: "style-book", safe: false },
        { phone: "+1-561-555-0100;ext=999", source: undefined, safe: false },
        {
          phone: '"><a href="tel:*21*19005551212#">office',
          source: undefined,
          safe: false,
        },
      ];
      for (const item of cases) {
        const response = await fetch("http://127.0.0.1:8000/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            firstName: "Jane",
            lastName: item.source === "style-book" ? "" : "Doe",
            email: "jane@example.com",
            phone: item.phone,
            message: item.source === "style-book" ? "" : "Hello",
            source: item.source,
            style: item.source === "style-book" ? "Anglo-Caribbean" : undefined,
          }),
        });
        const payload = await response.text();
        assert(response.ok, `send-contact-email returned ${response.status}: ${payload}`);
      }

      const captured = await Deno.readTextFile(capturePath);
      const bodies = captured.split("\n").filter((line) => line.length > 0);
      assert(bodies.length >= cases.length, `expected a captured email per request, got ${bodies.length}`);

      for (const item of cases) {
        const team = bodies.filter((body) => body.includes(reactEscape(item.phone)) || body.includes(item.phone));
        assert(team.length > 0, `office email did not contain ${JSON.stringify(item.phone)}`);
        for (const body of team) {
          let html = body;
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed.html === "string") html = parsed.html;
          } catch {
            // The captured line is already the HTML document.
          }
          if (item.safe) {
            const hrefs = telHrefs(html);
            assert(
              hrefs.length === 1 && hrefs[0] === `tel:${item.phone}`,
              `send-contact-email should link tel:${item.phone}, got ${JSON.stringify(hrefs)}`,
            );
          } else {
            const hrefs = telHrefs(html);
            assert(
              hrefs.length === 0,
              `send-contact-email built a telephone link from ${JSON.stringify(item.phone)}: ${JSON.stringify(hrefs)}`,
            );
            assert(
              html.includes(reactEscape(item.phone)) || html.includes(item.phone),
              `send-contact-email dropped ${JSON.stringify(item.phone)} instead of showing it as text`,
            );
          }
        }
      }
    } finally {
      try {
        child.kill("SIGTERM");
      } catch {
        // The child already exited.
      }
      await child.status;
      await Deno.remove(capturePath).catch(() => {});
    }
  });
}

async function waitForServer(_child: Deno.ChildProcess) {
  const deadline = Date.now() + 30_000;
  let lastError = "server did not start";
  while (Date.now() < deadline) {
    try {
      const response = await fetch("http://127.0.0.1:8000/", { method: "OPTIONS" });
      if (response.status === 204 || response.status === 200) return;
      lastError = `OPTIONS returned ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(lastError);
}
