import { NextResponse } from "next/server";
import { createConsumerKey, listConsumerKeys } from "@/lib/db/repos/provisioningRepo.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { fail, invalid, readJson, withProvisioning } from "@/lib/provisioningHttp.js";
import { isValidExternalId, validateKeyInput } from "@/lib/provisioningValidation.js";

export const dynamic = "force-dynamic";

const BAD_ID = "externalId must be 1-128 characters: letters, digits, . _ : - (starting with a letter or digit)";

// GET /api/provisioning/v1/consumers/{externalId}/keys - never returns a key's full value
export async function GET(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId } = await params;
    if (!isValidExternalId(externalId)) return invalid(BAD_ID);

    const result = await listConsumerKeys(externalId);
    if (result.code === "not_found") return fail(404, "not_found", "Consumer not found");
    return NextResponse.json({ keys: result.keys });
  });
}

// POST /api/provisioning/v1/consumers/{externalId}/keys - the full key is in THIS response only
export async function POST(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId } = await params;
    if (!isValidExternalId(externalId)) return invalid(BAD_ID);

    const body = await readJson(request);
    if (!body.ok) return invalid(body.error);
    const input = validateKeyInput(body.value);
    if (!input.ok) return invalid(input.error);

    const result = await createConsumerKey(externalId, input.value, await getConsistentMachineId());
    if (result.code === "not_found") return fail(404, "not_found", "Consumer not found");
    if (result.code === "consumer_disabled") return fail(409, "consumer_disabled", "Consumer is disabled");
    if (result.code === "too_many_keys") return invalid("This consumer already has the maximum number of active keys; revoke some first");
    return NextResponse.json(result.key, { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}
