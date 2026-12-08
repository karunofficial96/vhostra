/** Canonicalize a Site URL before it crosses the renderer/main boundary.
 * Bare local hostnames default to HTTP; backend validation remains authoritative.
 */
export function normalizeSiteUrlInput(value: string) {
  if (typeof value !== 'string') throw new Error('Enter a valid local domain, or a credential-free HTTP or HTTPS URL.')
  const input = value.trim()
  if (!input || input.startsWith('//') || /^(?:https?:\/\/){2}/i.test(input) || /^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !/^https?:\/\//i.test(input)) {
    throw new Error('Enter a valid local domain, or a credential-free HTTP or HTTPS URL.')
  }
  let url: URL
  try { url = new URL(/^https?:\/\//i.test(input) ? input : `http://${input}`) }
  catch { throw new Error('Enter a valid local domain, or a credential-free HTTP or HTTPS URL.') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('Only credential-free HTTP or HTTPS site URLs can be opened.')
  }
  return url.href
}
