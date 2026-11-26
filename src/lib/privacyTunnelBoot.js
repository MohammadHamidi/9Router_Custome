import { getSettings, updateSettings } from "@/lib/localDb";
import { setPrivacyTunnel } from "open-sse/services/privacyTunnel.js";
import { seedTunnelFromEnv } from "@/lib/privacyTunnelConfig.js";

/**
 * Runs once when the server starts (from src/instrumentation.js), before any request is served and
 * whether or not anyone ever opens a dashboard page:
 *   1. on a deploy that includes the VPN container, seed the tunnel settings from PRIVACY_TUNNEL_*
 *      (first start only; a saved setting always wins),
 *   2. switch the gateway's tunnel to match the saved setting.
 * It never throws: a problem here must not stop the server from starting.
 */
export async function restorePrivacyTunnel(env = process.env, log = console.log) {
  try {
    const settings = await getSettings();
    const seeded = seedTunnelFromEnv(env, settings.privacyTunnel);
    if (seeded?.value) {
      await updateSettings({ privacyTunnel: seeded.value });
      settings.privacyTunnel = seeded.value;
      log(`[PrivacyTunnel] configured from the environment (${seeded.value.enabled ? "on" : "off"})`);
    } else if (seeded?.error) {
      log(`[PrivacyTunnel] environment configuration ignored: ${seeded.error}`);
    }
    setPrivacyTunnel(settings.privacyTunnel);
    return { enabled: !!settings.privacyTunnel?.enabled, seeded: !!seeded?.value };
  } catch (e) {
    log(`[PrivacyTunnel] could not restore the setting: ${e?.message || e}`);
    return { enabled: false, seeded: false, error: true };
  }
}
