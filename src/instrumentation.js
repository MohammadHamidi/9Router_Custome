export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Never fail startup over this (that would take the gateway down); say it loudly instead.
    const { isApiKeySecretConfigured } = await import("@/shared/utils/apiKey");
    if (!isApiKeySecretConfigured()) {
      console.warn("[SECURITY] API_KEY_SECRET is not set (or is the public default). Existing keys keep working, but set a long random API_KEY_SECRET in the server's .env.");
    }

    // Privacy tunnel: seed from the deploy environment and restore the saved switch before any
    // request is served (this hook runs at server start, not on the first page view).
    const { restorePrivacyTunnel } = await import("@/lib/privacyTunnelBoot.js");
    await restorePrivacyTunnel();

    // Default embedding model: seed its connection and alias from the deploy environment.
    const { seedDefaultEmbedding } = await import("@/lib/embeddingBoot.js");
    await seedDefaultEmbedding();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
  }
}
