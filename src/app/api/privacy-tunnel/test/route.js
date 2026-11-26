import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { checkTunnel, TUNNEL_PROBES, DEFAULT_TUNNEL_PROBE } from "open-sse/services/privacyTunnel.js";

export const dynamic = "force-dynamic";

// Compares what the internet sees with and without the tunnel. The caller picks a probe by NAME
// ("ipleak" or "ipify"); the URLs are fixed in the engine and nothing in the request can change them.
export async function POST(request) {
  let probe = DEFAULT_TUNNEL_PROBE;
  try {
    const body = await request.json();
    if (body?.probe !== undefined) probe = String(body.probe);
  } catch { /* no body: use the default probe */ }
  if (!Object.hasOwn(TUNNEL_PROBES, probe)) {
    return NextResponse.json({ ok: false, error: "Unknown probe" }, { status: 400 });
  }

  const settings = await getSettings();
  const proxyUrl = settings.privacyTunnel?.proxyUrl;
  if (!proxyUrl) return NextResponse.json({ ok: false, error: "Save a proxy address first" }, { status: 400 });

  return NextResponse.json(await checkTunnel({ proxyUrl, probe }));
}
