/**
 * "Re-login required" connection state.
 *
 * Set when an OAuth provider reports that the stored refresh token is permanently dead
 * (revoked, expired, or reused: `invalid_grant`). Retrying is pointless and costs a Google
 * round trip per attempt, so selection and the background refresher skip such connections
 * until the user signs in again. A fresh login saves `testStatus: "active"`, which clears
 * `errorCode` (see connectionsRepo), so no explicit reset is needed here.
 */

export const REAUTH_STATUS = "expired";
export const REAUTH_ERROR_CODE = "invalid_grant";
export const REAUTH_MESSAGE =
  "Refresh token was revoked or has expired. Reconnect this account from the dashboard (Providers → Connect).";

export function isReauthRequired(conn) {
  return !!conn && conn.testStatus === REAUTH_STATUS && conn.errorCode === REAUTH_ERROR_CODE;
}

/** Connection patch that records the re-login-required state. */
export function buildReauthPatch(nowIso = new Date().toISOString()) {
  return {
    testStatus: REAUTH_STATUS,
    errorCode: REAUTH_ERROR_CODE,
    lastError: REAUTH_MESSAGE,
    lastErrorAt: nowIso,
  };
}
