import { NextResponse } from "next/server";
import { revokeConsumerKey } from "@/lib/db/repos/provisioningRepo.js";
import { fail, invalid, isPlausibleKeyId, readJson, withProvisioning } from "@/lib/provisioningHttp.js";
import { isValidExternalId, validateRevokeInput } from "@/lib/provisioningValidation.js";

export const dynamic = "force-dynamic";

// POST /api/provisioning/v1/consumers/{externalId}/keys/{keyId}/revoke (idempotent)
export async function POST(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId, keyId } = await params;
    if (!isValidExternalId(externalId)) return invalid("externalId is not valid");
    if (!isPlausibleKeyId(keyId)) return fail(404, "not_found", "Key not found");

    const body = await readJson(request);
    if (!body.ok) return invalid(body.error);
    const input = validateRevokeInput(body.value);
    if (!input.ok) return invalid(input.error);

    const result = await revokeConsumerKey(externalId, keyId, input.value.reason);
    // Same answer for "no such key" and "belongs to someone else": do not reveal which.
    if (result.code === "not_found") return fail(404, "not_found", "Key not found");
    return NextResponse.json(result.key);
  });
}
