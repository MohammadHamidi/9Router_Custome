import { NextResponse } from "next/server";
import pkg from "../../../../../../package.json" with { type: "json" };
import { withProvisioning } from "@/lib/provisioningHttp.js";
import { isApiKeySecretConfigured } from "@/shared/utils/apiKey";

export const dynamic = "force-dynamic";

// GET /api/provisioning/v1/whoami - the control plane's readiness probe
export async function GET(request) {
  return withProvisioning(request, async () =>
    NextResponse.json({
      service: "9router",
      contract: "provisioning/v1",
      version: pkg.version,
      // false: the server uses the public built-in key secret. Never the value itself.
      keySecretConfigured: isApiKeySecretConfigured(),
    })
  );
}
