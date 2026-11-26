import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { validateCredentials } from "@/lib/privacyTunnelConfig.js";

export const dynamic = "force-dynamic";

const ACTIONS = new Set(["status", "connect", "disconnect", "credentials", "logout"]);
const TIMEOUT_MS = 20000;

/**
 * Relays a command to the VPN container's small control API (see docker/privacy-tunnel).
 * VPN account credentials are forwarded once and never stored, logged or returned by 9Router; the
 * VPN container keeps them in a root-only file.
 */
export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }

  const action = body?.action;
  if (!ACTIONS.has(action)) return NextResponse.json({ error: "Unknown action" }, { status: 400 });

  const settings = await getSettings();
  const { controlUrl, controlToken } = settings.privacyTunnel || {};
  if (!controlUrl || !controlToken) {
    return NextResponse.json({ error: "Set the control address and token first" }, { status: 400 });
  }

  let init = { method: action === "status" ? "GET" : "POST", headers: { Authorization: `Bearer ${controlToken}` } };
  if (action === "credentials") {
    const creds = validateCredentials(body);
    if (!creds.ok) return NextResponse.json({ error: creds.error }, { status: 400 });
    init = { ...init, headers: { ...init.headers, "Content-Type": "application/json" }, body: JSON.stringify(creds.value) };
  }

  try {
    const res = await fetch(`${controlUrl}/${action}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = await res.json().catch(() => ({}));
    // Pass back only the fields the page shows
    return NextResponse.json({ ok: res.ok, state: data.state ?? null, plan: data.plan ?? null, message: String(data.message ?? data.error ?? "").slice(0, 300) }, { status: res.ok ? 200 : 502 });
  } catch (e) {
    return NextResponse.json({ ok: false, state: null, message: `Cannot reach the VPN container: ${String(e?.cause?.code || e?.message || e).slice(0, 120)}` }, { status: 502 });
  }
}
