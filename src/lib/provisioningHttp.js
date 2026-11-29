import { NextResponse } from "next/server";
import { checkProvisioningAuth } from "@/lib/provisioningAuth.js";

// Shared by the /api/provisioning/v1 routes. Error bodies follow the project shape plus a stable
// `code` the control plane can branch on:
//   unauthorized 401 · not_found 404 · consumer_disabled 409 · invalid_request 422
//   rate_limited 429 (guard only) · internal_error 500
const MAX_BODY_CHARS = 16 * 1024;

export function fail(status, code, message, headers) {
  return NextResponse.json({ error: message, code }, { status, headers });
}
export const invalid = (message) => fail(422, "invalid_request", message);

/**
 * Second check, behind src/dashboardGuard.js. The guard already refuses these requests; checking
 * again means the routes stay protected even if the guard's matcher or order ever changes.
 */
function denied(request) {
  const state = checkProvisioningAuth(request.headers.get("authorization"));
  if (state === "off") return fail(404, "not_found", "Not found");
  if (state === "bad") return fail(401, "unauthorized", "Unauthorized");
  return null;
}

/**
 * Auth + error boundary for a route. An unexpected error is reported by its NAME only: messages
 * and request bodies can carry keys or labels, and nothing here may log them.
 */
export async function withProvisioning(request, fn) {
  const refused = denied(request);
  if (refused) return refused;
  try {
    return await fn();
  } catch (err) {
    console.log(`[provisioning] internal error: ${err?.name || "Error"}`);
    return fail(500, "internal_error", "Internal error");
  }
}

/** Parse a small JSON object body. An empty body is `{}`. @returns {{ok:true,value:object}|{ok:false,error:string}} */
export async function readJson(request) {
  let text;
  try { text = await request.text(); } catch { return { ok: false, error: "could not read the request body" }; }
  if (text.length > MAX_BODY_CHARS) return { ok: false, error: "request body is too large" };
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: "body is not valid JSON" };
  }
}

/** A key id that cannot exist (wrong shape) is simply "not found", never a 422. */
export const isPlausibleKeyId = (v) => typeof v === "string" && /^[A-Za-z0-9-]{1,64}$/.test(v);
