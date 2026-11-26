import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getPrivacyTunnel, setPrivacyTunnel } from "open-sse/services/privacyTunnel.js";
import { validateTunnelInput, publicTunnelConfig } from "@/lib/privacyTunnelConfig.js";

export const dynamic = "force-dynamic";

// Behind the dashboard login (the guard denies every /api/* path that is not explicitly public).

export async function GET() {
  const settings = await getSettings();
  const stored = settings.privacyTunnel || {};
  const active = getPrivacyTunnel();
  return NextResponse.json({
    config: publicTunnelConfig(stored),
    // What the gateway is actually doing right now, which can differ from the saved form
    active: { enabled: active.enabled, proxyUrl: active.proxyUrl },
  });
}

export async function PUT(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }); }

  const settings = await getSettings();
  const checked = validateTunnelInput(body, settings.privacyTunnel || {});
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });

  await updateSettings({ privacyTunnel: checked.value });
  const active = setPrivacyTunnel(checked.value); // takes effect immediately, no restart
  return NextResponse.json({
    config: publicTunnelConfig(checked.value),
    active: { enabled: active.enabled, proxyUrl: active.proxyUrl },
  });
}
