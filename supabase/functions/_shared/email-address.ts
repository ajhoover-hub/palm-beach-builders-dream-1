// A single plain address: one "@", no display name, no list separators,
// no quoted local part, no whitespace.
const PLAIN_ADDRESS =
  /^[a-z0-9!#$%&'*/=?^_`{|}~.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/

// Providers that ignore dots in the local part and deliver every dotted
// variant to the same inbox.
const DOT_INSENSITIVE_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

/**
 * Returns the trimmed, lowercased address if it is a single plain address,
 * otherwise null.
 */
export function plainAddress(address: unknown): string | null {
  if (typeof address !== 'string') return null
  const trimmed = address.trim().toLowerCase()
  if (trimmed.length > 254 || !PLAIN_ADDRESS.test(trimmed)) return null
  return trimmed
}

/**
 * Canonical mailbox key used for every suppression-list and unsubscribe-token
 * read and write, so that aliases a provider delivers to the same inbox
 * (plus-tags, and dots on Gmail) share one key. Returns null when the input is
 * not a single plain address.
 */
export function mailboxKey(address: unknown): string | null {
  const plain = plainAddress(address)
  if (!plain) return null
  const at = plain.lastIndexOf('@')
  let local = plain.slice(0, at)
  let domain = plain.slice(at + 1)

  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)

  if (DOT_INSENSITIVE_DOMAINS.has(domain)) {
    local = local.replaceAll('.', '')
    domain = 'gmail.com'
  }

  if (!local) return null
  return `${local}@${domain}`
}
