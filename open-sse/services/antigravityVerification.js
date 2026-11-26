/**
 * Antigravity / Google Cloud Code 403 classifier.
 *
 * Google answers some Antigravity requests with:
 *   - 403 VALIDATION_REQUIRED   ("Verify your account to continue")
 *   - 403 PERMISSION_DENIED     ("This service has been disabled in this account
 *                                for violation of Terms of Service")
 * Both are account-level states: retrying with the same account never helps, so the
 * caller should surface a clear message and move on to the next account.
 *
 * Pure module (no I/O, no logging). The error body may carry a continuation URL with
 * an embedded token, so this module deliberately returns only a *classification* and
 * a fixed, token-free message. Never log the raw body or echo it to API clients.
 */

export const ANTIGRAVITY_FORBIDDEN_KIND = Object.freeze({
  VALIDATION_REQUIRED: "validation_required",
  TOS_VIOLATION: "tos_violation",
});

const VALIDATION_RE = /validation_required|verify your account|account verification/i;
const TOS_RE = /tos_violation|violation of terms|disabled in this account/i;

const MESSAGES = Object.freeze({
  [ANTIGRAVITY_FORBIDDEN_KIND.VALIDATION_REQUIRED]:
    "Antigravity: Google requires this account to be verified. Open the Antigravity app with this account, complete the verification, then retry.",
  [ANTIGRAVITY_FORBIDDEN_KIND.TOS_VIOLATION]:
    "Antigravity: Google disabled this account for a Terms of Service violation. Requests will keep failing until Google restores access; use another account or file an appeal with Google.",
});

/**
 * Classify a 403 response body.
 * @param {string} bodyText raw upstream body (may be JSON or plain text)
 * @returns {{ kind: string, message: string } | null} null when the 403 is something else
 */
export function classifyAntigravityForbidden(bodyText) {
  if (typeof bodyText !== "string" || !bodyText) return null;

  // Look at structured fields first, then fall back to the raw text.
  let haystack = bodyText;
  try {
    const err = JSON.parse(bodyText)?.error;
    if (err && typeof err === "object") {
      const parts = [err.status, err.message];
      if (Array.isArray(err.details)) {
        for (const d of err.details) {
          if (d && typeof d === "object") parts.push(d.reason, d.metadata?.reason);
        }
      }
      haystack = parts.filter((p) => typeof p === "string").join(" ") || bodyText;
    }
  } catch { /* not JSON: classify the raw text */ }

  // TOS first: a ToS ban body can also contain generic "verify" wording.
  if (TOS_RE.test(haystack)) {
    return { kind: ANTIGRAVITY_FORBIDDEN_KIND.TOS_VIOLATION, message: MESSAGES[ANTIGRAVITY_FORBIDDEN_KIND.TOS_VIOLATION] };
  }
  if (VALIDATION_RE.test(haystack)) {
    return { kind: ANTIGRAVITY_FORBIDDEN_KIND.VALIDATION_REQUIRED, message: MESSAGES[ANTIGRAVITY_FORBIDDEN_KIND.VALIDATION_REQUIRED] };
  }
  return null;
}

export const ANTIGRAVITY_NO_PROJECT_MESSAGE =
  "Antigravity account has no Google Cloud Code project (Google did not assign one at login). " +
  "Reconnect the account, or complete Gemini Code Assist onboarding for it, then retry.";
