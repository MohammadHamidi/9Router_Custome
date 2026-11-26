// The OAuth popup returns to <host>:<port>/callback and hands the code back to the dashboard tab via
// postMessage / BroadcastChannel / localStorage. All three are scoped to ONE origin, and browsers
// treat "localhost" and "127.0.0.1" as different origins. A dashboard opened at 127.0.0.1 therefore
// never receives a code delivered to localhost (and vice versa): the login page says "you can close
// this tab" while the dashboard waits forever.
//
// So the redirect host must match the dashboard's own host whenever that host is a loopback name.
// Non-loopback hosts keep "localhost", the historical value the provider consoles are registered with.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function getLoopbackRedirectHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(h)) return "localhost";
  return h === "::1" ? "[::1]" : h;
}

export function buildLocalCallbackUri(hostname, port) {
  return `http://${getLoopbackRedirectHost(hostname)}:${port}/callback`;
}

// Providers verified to accept a loopback IP as well as "localhost" (Google "desktop" OAuth
// clients allow any loopback redirect). Other providers may have registered "localhost" exactly,
// so they keep it: an unverified change could turn "stuck waiting" into "redirect_uri_mismatch".
const FOLLOWS_PAGE_HOST = new Set(["antigravity"]);

export function getCallbackUriFor(provider, hostname, port) {
  return FOLLOWS_PAGE_HOST.has(provider)
    ? buildLocalCallbackUri(hostname, port)
    : `http://localhost:${port}/callback`;
}
