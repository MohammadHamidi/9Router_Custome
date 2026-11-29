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
export const MAX_LIMIT_VALUE = 1000;
const LIMIT_FIELDS = ["maxConcurrentRequests", "maxQueuedRequests"];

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

/** `limits`: each field an integer 1..MAX_LIMIT_VALUE, or null (= gateway default). Absent = keep. */
function validateLimits(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("limits must be an object");
  const unknown = rejectUnknown(value, LIMIT_FIELDS);
  if (unknown) return fail(`limits: ${unknown.error}`);
  const out = {};
  for (const f of LIMIT_FIELDS) {
    const v = value[f];
    if (v === undefined) continue;
    if (v !== null && !(Number.isInteger(v) && v >= 1 && v <= MAX_LIMIT_VALUE)) {
      return fail(`limits.${f} must be an integer from 1 to ${MAX_LIMIT_VALUE}, or null for the default`);
    }
    out[f] = v;
  }
  return ok(out);
}

/**
 * PUT consumer body. A field that is ABSENT is left undefined, meaning "keep what is stored":
 * leaving `allowModels` out must never widen what existing keys may call. `[]` is the explicit
 * way to say "no restriction".
 */
export function validateConsumerInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("body must be a JSON object");
  const unknown = rejectUnknown(body, ["displayName", "labels", "allowModels", "limits", "reason"]);
  if (unknown) return unknown;

  const value = { displayName: undefined, labels: undefined, allowModels: undefined, limits: undefined, reason: null };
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
  if (body.limits !== undefined) {
    const c = validateLimits(body.limits);
    if (!c.ok) return c;
    value.limits = c.value;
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

export const USAGE_DEFAULT_DAYS = 30;
export const USAGE_MAX_DAYS = 366;
const DAY_MS = 86_400_000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Midnight UTC of a real `YYYY-MM-DD` day, or undefined (rejects 2026-02-30, which Date rolls over). */
function dayToMs(day) {
  const m = typeof day === "string" ? DAY_RE.exec(day) : null;
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? ms : undefined;
}
const msToDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Usage period in UTC days, both ends inclusive (same rules as the STT gateway's contract):
 * none -> last 30 days up to today; `from` alone -> to today; `to` without `from` -> error;
 * at most 366 days. Returns the ISO instants to query as [fromIso, toIso).
 */
export function resolveUsagePeriod({ from, to }, nowMs = Date.now()) {
  const today = msToDay(nowMs);
  if (from === undefined) {
    if (to !== undefined) return fail("to needs from");
    from = msToDay(dayToMs(today) - (USAGE_DEFAULT_DAYS - 1) * DAY_MS);
  }
  const end = to ?? today;
  const startMs = dayToMs(from);
  const endMs = dayToMs(end);
  if (startMs === undefined || endMs === undefined) return fail("from and to must be real days written YYYY-MM-DD");
  if (endMs < startMs) return fail("to is before from");
  if ((endMs - startMs) / DAY_MS + 1 > USAGE_MAX_DAYS) return fail(`a period can span at most ${USAGE_MAX_DAYS} days`);
  return ok({ from, to: end, fromIso: new Date(startMs).toISOString(), toIso: new Date(endMs + DAY_MS).toISOString() });
}
