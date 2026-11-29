import { NextResponse } from "next/server";
import { upsertConsumer, deleteConsumer } from "@/lib/db/repos/provisioningRepo.js";
import { fail, invalid, readJson, withProvisioning } from "@/lib/provisioningHttp.js";
import { isValidExternalId, validateConsumerInput, validateReason } from "@/lib/provisioningValidation.js";

export const dynamic = "force-dynamic";

const BAD_ID = "externalId must be 1-128 characters: letters, digits, . _ : - (starting with a letter or digit)";

// PUT /api/provisioning/v1/consumers/{externalId} - create or update (idempotent)
export async function PUT(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId } = await params;
    if (!isValidExternalId(externalId)) return invalid(BAD_ID);

    const body = await readJson(request);
    if (!body.ok) return invalid(body.error);
    const input = validateConsumerInput(body.value);
    if (!input.ok) return invalid(input.error);

    const result = await upsertConsumer(externalId, input.value);
    if (result.code === "consumer_disabled") return fail(409, "consumer_disabled", "Consumer is disabled");
    return NextResponse.json(result.consumer, { status: result.code === "created" ? 201 : 200 });
  });
}

// DELETE /api/provisioning/v1/consumers/{externalId}?reason=... - disable and revoke every key
export async function DELETE(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId } = await params;
    if (!isValidExternalId(externalId)) return invalid(BAD_ID);

    const reason = validateReason(new URL(request.url).searchParams.get("reason") ?? undefined);
    if (!reason.ok) return invalid(reason.error);

    const result = await deleteConsumer(externalId, reason.value);
    if (result.code === "not_found") return fail(404, "not_found", "Consumer not found");
    return NextResponse.json({ externalId: result.externalId, disabledAt: result.disabledAt, revokedKeys: result.revokedKeys });
  });
}
