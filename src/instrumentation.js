export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Privacy tunnel: seed from the deploy environment and restore the saved switch before any
    // request is served (this hook runs at server start, not on the first page view).
    const { restorePrivacyTunnel } = await import("@/lib/privacyTunnelBoot.js");
    await restorePrivacyTunnel();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
  }
}
