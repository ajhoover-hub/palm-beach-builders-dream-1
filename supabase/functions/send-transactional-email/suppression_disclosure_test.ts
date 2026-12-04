/**
 * Spec for the public suppression oracle in send-transactional-email.
 *
 * These tests fail while a caller who only presents the public anon key can
 * tell a suppressed address from any other address by reading the HTTP body.
 * They pass when every template returns the same queued-success body for a
 * suppressed address and for an address that is not suppressed, and suppressed
 * addresses are still not enqueued.
 *
 * The function imports npm:@supabase/supabase-js@2, which resolves to 2.120.0.
 * This repo's package-lock pins the browser client to 2.91.0, and Deno would
 * otherwise bind the unpinned specifier to that lockfile copy, which does not
 * export ./cors. The import map pins the function's own specifier to 2.120.0.
 *
 * Run:
 *   deno test --node-modules-dir=none --allow-net --allow-env --allow-read --allow-write \
 *     --import-map=supabase/functions/send-transactional-email/suppression_disclosure_test.import_map.json \
 *     supabase/functions/send-transactional-email/suppression_disclosure_test.ts
 */
import { createClient } from 'npm:@supabase/supabase-js@2.91.0'
import { TEMPLATES } from '../_shared/transactional-email-templates/registry.ts'

const PUBLIC_ANON_PLACEHOLDER = 'public-anon-placeholder'
const SERVICE_ROLE_PLACEHOLDER = 'service-role-placeholder'
const SUCCESS_BODY = { success: true, queued: true }

type TokenRow = { token: string; email: string; used_at: string | null }

const suppressed = new Set<string>()
const tokens = new Map<string, TokenRow>()
const enqueued: Array<{ to: string; label: string }> = []
const lookedUp: string[] = []

function resetStore() {
  suppressed.clear()
  tokens.clear()
  enqueued.length = 0
  lookedUp.length = 0
}

function assertEquals(actual: unknown, expected: unknown, message: string) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) {
    throw new Error(`${message}\n  actual:   ${left}\n  expected: ${right}`)
  }
}

function eqValue(url: URL, column: string): string | null {
  const raw = url.searchParams.get(column)
  if (raw == null || !raw.startsWith('eq.')) return null
  return raw.slice('eq.'.length)
}

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * PostgREST stand-in for the queries this function issues.
 * Responses follow @supabase/postgrest-js 2.120.0, which @supabase/supabase-js@2.120.0
 * depends on: GET .maybeSingle() receives a JSON array and collapses 0 rows to
 * null and 1 row to the object (PostgrestBuilder.processResponse). Inserts and
 * upserts are acknowledged with an empty 201, which that client treats as data: null.
 */
function postgrest(req: Request): Response {
  const url = new URL(req.url)
  const path = url.pathname

  if (path === '/rest/v1/suppressed_emails' && req.method === 'GET') {
    const email = eqValue(url, 'email')
    lookedUp.push(email ?? '')
    if (email && suppressed.has(email)) {
      return json([{ id: 'suppressed-row' }])
    }
    return json([])
  }

  if (path === '/rest/v1/email_send_log' && req.method === 'POST') {
    return new Response(null, { status: 201 })
  }

  if (path === '/rest/v1/email_unsubscribe_tokens' && req.method === 'GET') {
    const email = eqValue(url, 'email')
    const row = email ? tokens.get(email) : undefined
    if (!row) return json([])
    const select = url.searchParams.get('select') ?? ''
    if (select === 'token') return json([{ token: row.token }])
    return json([{ token: row.token, used_at: row.used_at }])
  }

  if (path === '/rest/v1/email_unsubscribe_tokens' && req.method === 'POST') {
    return req.text().then((text) => {
      const body = JSON.parse(text) as { token: string; email: string }
      const prefer = req.headers.get('Prefer') ?? ''
      const existing = tokens.get(body.email)
      if (!(existing && prefer.includes('ignore-duplicates'))) {
        tokens.set(body.email, {
          token: body.token,
          email: body.email,
          used_at: null,
        })
      }
      return new Response(null, { status: 201 })
    }) as unknown as Response
  }

  if (path === '/rest/v1/rpc/enqueue_email' && req.method === 'POST') {
    return req.text().then((text) => {
      const body = JSON.parse(text) as {
        payload: { to: string; label: string }
      }
      enqueued.push({ to: body.payload.to, label: body.payload.label })
      return json(null)
    }) as unknown as Response
  }

  return json({ message: `unexpected postgrest request ${req.method} ${path}` }, 500)
}

const realServe = Deno.serve.bind(Deno)
let edgeHandler: ((req: Request) => Response | Promise<Response>) | undefined

Deno.serve = ((arg1: unknown, arg2?: unknown) => {
  const handler = typeof arg1 === 'function' ? arg1 : arg2
  if (!edgeHandler && typeof handler === 'function') {
    edgeHandler = handler as (req: Request) => Response | Promise<Response>
    return {
      finished: Promise.resolve(),
      shutdown: () => Promise.resolve(),
      addr: { hostname: '127.0.0.1', port: 0 },
      ref() {},
      unref() {},
    } as unknown as ReturnType<typeof Deno.serve>
  }
  return realServe(arg1 as Parameters<typeof Deno.serve>[0])
}) as typeof Deno.serve

const postgrestServer = realServe({ port: 0, hostname: '127.0.0.1' }, (req) => {
  try {
    return postgrest(req)
  } catch (error) {
    return json({ message: error instanceof Error ? error.message : 'mock failure' }, 500)
  }
})

Deno.env.set('SUPABASE_URL', `http://127.0.0.1:${postgrestServer.addr.port}`)
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', SERVICE_ROLE_PLACEHOLDER)

await import('./index.ts')

if (!edgeHandler) {
  throw new Error('send-transactional-email did not register a request handler')
}

const handler = edgeHandler

// Same construction as src/integrations/supabase/client.ts: a public key, no user session.
// @supabase/supabase-js 2.91.0 (package-lock) sends that key as Authorization and apikey
// when auth.getSession() has no session, then FunctionsClient.invoke JSON-encodes the body.
const caller = createClient('http://127.0.0.1:9', PUBLIC_ANON_PLACEHOLDER, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
  global: {
    fetch: async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      if (url.includes('/functions/v1/')) {
        return handler(new Request(url, init))
      }
      return json({})
    },
  },
})

async function invoke(body: Record<string, unknown>) {
  const before = enqueued.length
  const { data, error } = await caller.functions.invoke('send-transactional-email', { body })
  return {
    data,
    errorName: error ? error.name ?? error.constructor?.name ?? 'error' : null,
    errorMessage: error ? String(error.message ?? error) : null,
    enqueued: enqueued.slice(before),
    lookedUp: lookedUp.slice(),
  }
}

function assertHidden(result: Awaited<ReturnType<typeof invoke>>, label: string) {
  if (result.errorName) {
    throw new Error(
      `${label} returned a transport error (${result.errorName}: ${result.errorMessage}) instead of the queued-success body`,
    )
  }
  assertEquals(result.data, SUCCESS_BODY, `${label} disclosed a different result to the public caller`)
  assertEquals(result.enqueued, [], `${label} enqueued mail for a suppressed recipient`)
}

Deno.test({
  name: 'public transactional email responses do not disclose suppression status',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const office = TEMPLATES['contact-notification'].to
    if (!office) throw new Error('contact-notification no longer has a fixed recipient')

    await t.step('contact-confirmation hides a suppressed address', async () => {
      resetStore()
      suppressed.add('blocked.person@example.com')
      const hidden = await invoke({
        templateName: 'contact-confirmation',
        recipientEmail: 'Blocked.Person@Example.com',
        templateData: { firstName: 'Ada' },
      })
      assertEquals(
        hidden.lookedUp,
        ['blocked.person@example.com'],
        'confirmation lookup must use the caller-supplied address, lowercased',
      )
      assertHidden(hidden, 'contact-confirmation')
    })

    await t.step('an address that is not suppressed is queued and reports the same body', async () => {
      resetStore()
      const visible = await invoke({
        templateName: 'contact-confirmation',
        recipientEmail: 'clear.person@example.com',
        templateData: { firstName: 'Ada' },
      })
      assertEquals(visible.data, SUCCESS_BODY, 'clear contact-confirmation')
      assertEquals(
        visible.enqueued.map((row) => row.to),
        ['clear.person@example.com'],
        'clear contact-confirmation should enqueue once',
      )
    })

    await t.step('style-book-confirmation hides a suppressed address', async () => {
      resetStore()
      suppressed.add('reader@example.com')
      const hidden = await invoke({
        templateName: 'style-book-confirmation',
        recipientEmail: 'reader@example.com',
        templateData: { firstName: 'Ada', style: 'Anglo-Caribbean' },
      })
      assertHidden(hidden, 'style-book-confirmation')
    })

    await t.step('snake_case confirmation fields hide a suppressed address', async () => {
      resetStore()
      suppressed.add('snake@example.com')
      const hidden = await invoke({
        template_name: 'contact-confirmation',
        recipient_email: 'snake@example.com',
      })
      assertEquals(hidden.lookedUp, ['snake@example.com'], 'snake_case recipient must be the lookup key')
      assertHidden(hidden, 'snake_case contact-confirmation')
    })

    await t.step('a used unsubscribe token is not reported as suppressed', async () => {
      resetStore()
      tokens.set('optout@example.com', {
        token: 'unsubscribe-token-placeholder',
        email: 'optout@example.com',
        used_at: '2026-01-01T00:00:00.000Z',
      })
      const hidden = await invoke({
        templateName: 'contact-confirmation',
        recipientEmail: 'optout@example.com',
      })
      assertEquals(hidden.lookedUp, ['optout@example.com'], 'token path still looks up the caller address')
      assertEquals(suppressed.has('optout@example.com'), false, 'fixture must miss the suppression list')
      assertHidden(hidden, 'used-unsubscribe-token')
    })

    await t.step('notification templates do not reveal their fixed recipient', async () => {
      resetStore()
      suppressed.add(office.toLowerCase())
      const hidden = await invoke({
        templateName: 'contact-notification',
        recipientEmail: 'someone-else@example.com',
        templateData: { fullName: 'Ada Lovelace', email: 'someone-else@example.com' },
      })
      assertEquals(hidden.lookedUp, [office.toLowerCase()], 'notification lookup is the template recipient')
      assertHidden(hidden, 'contact-notification')
    })

    await t.step('style-book notification does not reveal its fixed recipient', async () => {
      resetStore()
      const styleOffice = TEMPLATES['style-book-notification'].to
      if (!styleOffice) throw new Error('style-book-notification no longer has a fixed recipient')
      suppressed.add(styleOffice.toLowerCase())
      const hidden = await invoke({
        templateName: 'style-book-notification',
        recipientEmail: 'someone-else@example.com',
        templateData: { fullName: 'Ada Lovelace', email: 'someone-else@example.com', style: 'Anglo-Caribbean' },
      })
      assertEquals(hidden.lookedUp, [styleOffice.toLowerCase()], 'style-book notification lookup')
      assertHidden(hidden, 'style-book-notification')
    })

    await t.step('a suppressed caller address is not consulted for notification templates', async () => {
      resetStore()
      suppressed.add('secret-opt-out@example.com')
      const visible = await invoke({
        templateName: 'contact-notification',
        recipientEmail: 'secret-opt-out@example.com',
        templateData: { fullName: 'Ada Lovelace', email: 'secret-opt-out@example.com' },
      })
      assertEquals(visible.lookedUp.includes('secret-opt-out@example.com'), false, 'victim address was queried')
      assertEquals(visible.data, SUCCESS_BODY, 'notification of an unsuppressed office inbox')
      assertEquals(
        visible.enqueued.map((row) => row.to),
        [office],
        'notification enqueues only the fixed recipient',
      )
    })
  },
})
