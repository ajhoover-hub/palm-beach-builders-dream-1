// A plain subscriber number: optional leading "+", ASCII digits, and the
// visual separators space ( ) . -. Anything else (service codes with * or #,
// URI parameters like ;ext= or ?isub=, pause characters, percent-encoding,
// line breaks) can make a dialer place a different call than the one shown,
// so it must never reach a tel: URI.
const SUBSCRIBER_NUMBER = /^\+?(?:[0-9]|\([0-9]{3}\))[0-9 ().-]{5,22}[0-9]$/

export function telHref(phone: unknown): string | null {
  if (typeof phone !== 'string' || !SUBSCRIBER_NUMBER.test(phone)) return null
  return `tel:${phone}`
}
