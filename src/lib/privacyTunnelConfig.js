import { parseTunnelProxyUrl } from "open-sse/services/privacyTunnel.js";

const MAX_NO_PROXY = 500;

function isHttpUrl(value) {
  try { const u = new URL(value); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}

/**
 * Validate a settings update and merge it onto what is stored.
 * The control token is a secret: it is only replaced when a new one is sent (a string), cleared when
 * `null`, and otherwise kept, so the form never has to hold or re-send it.
 */
export function validateTunnelInput(input, existing = {}) {
  if (!input || typeof input !== "object") return { ok: false, error: "Invalid request" };

  const enabled = input.enabled === true;
  const proxyUrlRaw = input.proxyUrl === undefined ? existing.proxyUrl ?? "" : String(input.proxyUrl ?? "").trim();
  let proxyUrl = "";
  if (proxyUrlRaw) {
    const parsed = parseTunnelProxyUrl(proxyUrlRaw);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    proxyUrl = parsed.url;
  } else if (enabled) {
    return { ok: false, error: "Enter the tunnel's proxy address before turning it on" };
  }

  const noProxy = input.noProxy === undefined ? existing.noProxy ?? "" : String(input.noProxy ?? "").trim();
  if (noProxy.length > MAX_NO_PROXY) return { ok: false, error: "Bypass list is too long" };

  const controlUrlRaw = input.controlUrl === undefined ? existing.controlUrl ?? "" : String(input.controlUrl ?? "").trim();
  if (controlUrlRaw && !isHttpUrl(controlUrlRaw)) return { ok: false, error: "Control address must be an http:// or https:// URL" };
  const controlUrl = controlUrlRaw ? controlUrlRaw.replace(/\/$/, "") : "";

  let controlToken = existing.controlToken ?? "";
  if (input.controlToken === null) controlToken = "";
  else if (typeof input.controlToken === "string" && input.controlToken.trim()) controlToken = input.controlToken.trim();

  return { ok: true, value: { enabled, proxyUrl, noProxy, controlUrl, controlToken } };
}

/**
 * Deploy-time configuration. When the stack is started with the privacy-tunnel container, the compose
 * file passes PRIVACY_TUNNEL_* variables so 9Router is configured without opening the dashboard.
 *
 * It only SEEDS: if a tunnel was already configured (in the dashboard or by an earlier seed) the saved
 * setting wins, so a later change in the UI is not overwritten at the next restart.
 *
 * @returns {null | { value: object } | { error: string }}  null = nothing to do
 */
export function seedTunnelFromEnv(env, existing) {
  const proxyUrl = String(env?.PRIVACY_TUNNEL_PROXY_URL ?? "").trim();
  if (!proxyUrl) return null;
  if (existing && (existing.proxyUrl || existing.controlUrl)) return null;
  const checked = validateTunnelInput({
    // Off unless explicitly turned on: with fail-closed routing, switching it on before the VPN is
    // connected would block every outbound request.
    enabled: String(env.PRIVACY_TUNNEL_ENABLED ?? "").toLowerCase() === "true",
    proxyUrl,
    noProxy: env.PRIVACY_TUNNEL_NO_PROXY ?? "",
    controlUrl: env.PRIVACY_TUNNEL_CONTROL_URL ?? "",
    controlToken: env.PRIVACY_TUNNEL_CONTROL_TOKEN ?? "",
  }, {});
  return checked.ok ? { value: checked.value } : { error: checked.error };
}

/** What the browser may see: everything except the control token. */
export function publicTunnelConfig(cfg = {}) {
  return {
    enabled: cfg.enabled === true,
    proxyUrl: cfg.proxyUrl || "",
    noProxy: cfg.noProxy || "",
    controlUrl: cfg.controlUrl || "",
    hasControlToken: !!cfg.controlToken,
  };
}

/**
 * VPN account credentials are written to a line-based file inside the VPN container, so a line
 * break in either field would inject extra lines. Reject control characters outright.
 */
export function validateCredentials({ username, password } = {}) {
  const bad = (v) => typeof v !== "string" || !v || v.length > 256 || /[\u0000-\u001f\u007f]/.test(v);
  if (bad(username) || bad(password)) {
    return { ok: false, error: "Enter a username and password (no line breaks, up to 256 characters each)" };
  }
  return { ok: true, value: { username, password } };
}
