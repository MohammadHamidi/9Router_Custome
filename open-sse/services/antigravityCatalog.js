import { PROVIDERS } from "../providers/index.js";
import { ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "../providers/shared.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

export function fetchAntigravityCatalog(accessToken, projectId, proxyOptions, signal) {
  return proxyAwareFetch(PROVIDERS.antigravity.usage.quotaApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
      "Content-Type": "application/json",
      "X-Client-Name": "antigravity",
      "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
    },
    body: JSON.stringify(projectId ? { project: projectId } : {}),
    signal,
  }, proxyOptions);
}
