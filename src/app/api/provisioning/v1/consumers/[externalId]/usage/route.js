import { NextResponse } from "next/server";
import { getConsumerUsage } from "@/lib/db/repos/provisioningRepo.js";
import { fail, invalid, withProvisioning } from "@/lib/provisioningHttp.js";
import { isValidExternalId, resolveUsagePeriod } from "@/lib/provisioningValidation.js";

export const dynamic = "force-dynamic";

const BAD_ID = "externalId must be 1-128 characters: letters, digits, . _ : - (starting with a letter or digit)";

// GET /api/provisioning/v1/consumers/{externalId}/usage?from=YYYY-MM-DD&to=YYYY-MM-DD
// A disabled consumer still reports: the control plane needs its final usage.
export async function GET(request, { params }) {
  return withProvisioning(request, async () => {
    const { externalId } = await params;
    if (!isValidExternalId(externalId)) return invalid(BAD_ID);

    const q = new URL(request.url).searchParams;
    const period = resolveUsagePeriod({ from: q.get("from") ?? undefined, to: q.get("to") ?? undefined });
    if (!period.ok) return invalid(period.error);

    const result = await getConsumerUsage(externalId, period.value.fromIso, period.value.toIso);
    if (result.code === "not_found") return fail(404, "not_found", "Consumer not found");
    return NextResponse.json({
      externalId,
      from: period.value.from,
      to: period.value.to,
      timezone: "UTC",
      disabledAt: result.consumer.disabledAt,
      totals: result.totals,
      byModel: result.byModel,
    });
  });
}
