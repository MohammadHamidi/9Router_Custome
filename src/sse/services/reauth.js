import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { buildReauthPatch } from "open-sse/services/reauthState.js";
import * as log from "../utils/logger.js";

/**
 * Flag a connection whose OAuth refresh token is permanently dead (invalid_grant).
 * Shows as "expired" in the dashboard and is skipped by selection and the background
 * refresher until the user reconnects the account.
 *
 * `failedRefreshToken` is the token the failed refresh actually used. If the stored token has
 * since changed (a concurrent refresh rotated it, or the user just reconnected the account)
 * the failure is stale and the connection is left alone, so a healthy account is never locked
 * out by a request that was holding an old credential snapshot.
 *
 * @returns {Promise<boolean>} true when the connection was flagged
 */
export async function markReauthRequired(connectionId, failedRefreshToken = null) {
  if (!connectionId || connectionId === "noauth") return false;

  if (failedRefreshToken) {
    const conn = await getProviderConnectionById(connectionId).catch(() => null);
    if (conn?.refreshToken && conn.refreshToken !== failedRefreshToken) {
      log.info("AUTH", `${connectionId.slice(0, 8)} refresh failure is stale (token changed since); not flagging`);
      return false;
    }
  }

  await updateProviderConnection(connectionId, buildReauthPatch());
  log.warn("AUTH", `${connectionId.slice(0, 8)} refresh token revoked/expired → re-login required`);
  return true;
}
