// Input rules for the provisioning API. Pure functions: no DB, no request objects.
//
// Strict on purpose. Unknown fields are rejected, not ignored: a control plane that mistypes
// `allowModel` must get an error, not a consumer that quietly has no model restriction.
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_MAX_ENTRIES, KEY_ACCESS_MAX_ENTRY_LENGTH } from "@/shared/constants/keyAccess.js";

const EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LABEL_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
// Control characters would let a value forge extra lines in logs, audit rows or the dashboard.
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const MAX_REASON = 200;
export const MAX_KEY_LABEL = 200;
export const MAX_DISPLAY_NAME = 128;
export const MAX_LABELS = 20;
export const MAX_LABEL_VALUE = 128;

const fail = (error) => ({ ok: false, error });
const ok = (value) => ({ ok: true, value });

export function isValidExternalId(value) {
  return typeof value === "string" && EXTERNAL_ID_RE.test(value);
}

function checkText(value, max, field) {
  if (typeof value !== "string") return fail(`${field} must be a string`);
  if (value.length > max) return fail(`${field} must be at most ${max} characters`);
  if (CONTROL_RE.test(value)) return fail(`${field} must not contain control characters`);
  return ok(value);
}

function rejectUnknown(body, allowed) {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  return extra.length ? fail(`unexpected field(s): ${extra.join(", ")}`) : null;
}

/** `reason` is optional everywhere; an absent or empty one is stored as null. */
export function validateReason(value) {
  if (value === undefined || value === null || value === "") return ok(null);
  return checkText(value, MAX_REASON, "reason");
}

function validateLabels(value) {
  if (value === null) return ok({});
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("labels must be an object");
  const entries = Object.entries(value);
  if (entries.length > MAX_LABELS) return fail(`labels has more than ${MAX_LABELS} entries`);
  const out = {};
  for (const [k, v] of entries) {
    if (!LABEL_KEY_RE.test(k)) return fail(`labels key "${k.slice(0, 20)}" is not allowed`);
    const checked = checkText(v, MAX_LABEL_VALUE, `labels.${k}`);
    if (!checked.ok) return checked;
    out[k] = v;
  }
  return ok(out);
}

function validateAllowModels(value) {
  if (!Array.isArray(value) || value.some((e) => typeof e !== "string")) return fail("allowModels must be an array of strings");
  if (value.length > KEY_ACCESS_MAX_ENTRIES) return fail(`allowModels has more than ${KEY_ACCESS_MAX_ENTRIES} entries`);
  if (value.some((e) => e.trim().length > KEY_ACCESS_MAX_ENTRY_LENGTH)) return fail(`allowModels entries must be at most ${KEY_ACCESS_MAX_ENTRY_LENGTH} characters`);
  if (value.some((e) => CONTROL_RE.test(e))) return fail("allowModels must not contain control characters");
  return ok(normalizeAllowList(value));
}

/**
 * PUT consumer body. A field that is ABSENT is left undefined, meaning "keep what is stored":
 * leaving `allowModels` out must never widen what existing keys may call. `[]` is the explicit
 * way to say "no restriction".
 */
export function validateConsumerInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const unknown = rejectUnknown(body, ["displayName", "labels", "allowModels", "reason"]);
  if (unknown) return unknown;

  const value = { displayName: undefined, labels: undefined, allowModels: undefined, reason: null };
  if (body.displayName !== undefined) {
    if (body.displayName === null) value.displayName = null;
    else {
      const c = checkText(body.displayName, MAX_DISPLAY_NAME, "displayName");
      if (!c.ok) return c;
      value.displayName = c.value;
    }
  }
  if (body.labels !== undefined) {
    const c = validateLabels(body.labels);
    if (!c.ok) return c;
    value.labels = c.value;
  }
  if (body.allowModels !== undefined) {
    const c = validateAllowModels(body.allowModels);
    if (!c.ok) return c;
    value.allowModels = c.value;
  }
  const reason = validateReason(body.reason);
  if (!reason.ok) return reason;
  value.reason = reason.value;
  return ok(value);
}

/** POST key body. `label` is what the control plane uses to recognise its own keys after a crash. */
export function validateKeyInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const unknown = rejectUnknown(body, ["label", "reason"]);
  if (unknown) return unknown;
  let label = null;
  if (body.label !== undefined && body.label !== null) {
    const c = checkText(body.label, MAX_KEY_LABEL, "label");
    if (!c.ok) return c;
    label = c.value;
  }
  const reason = validateReason(body.reason);
  if (!reason.ok) return reason;
  return ok({ label, reason: reason.value });
}

/** POST revoke body. */
export function validateRevokeInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const unknown = rejectUnknown(body, ["reason"]);
  if (unknown) return unknown;
  const reason = validateReason(body.reason);
  return reason.ok ? ok({ reason: reason.value }) : reason;
}
