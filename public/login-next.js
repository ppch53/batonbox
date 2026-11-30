// Shared allowlist for login `next` redirects: only these admin pages may be jumped
// back to after auth, always same-origin and preserving the original query string.
export const ADMIN_NEXT_PATHS = ["/collaboration", "/collaboration.html", "/agent/authorize", "/agent/grants"];

export function safeNext(raw, origin) {
  if (typeof raw !== "string" || raw.length > 2048 || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
    return null;
  }
  const url = new URL(raw, origin);
  if (url.origin !== origin || !ADMIN_NEXT_PATHS.includes(url.pathname)) return null;
  return url.pathname + url.search + url.hash;
}
