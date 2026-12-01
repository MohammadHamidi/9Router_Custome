import { getModelUpstreamId } from "open-sse/config/providerModels.js";
import { ANTIGRAVITY_MODEL_FALLBACK as CONFIG, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import antigravity from "open-sse/providers/registry/antigravity.js";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { fetchAntigravityCatalog } from "open-sse/services/antigravityCatalog.js";
import { detectRequiredCapabilities } from "open-sse/services/combo.js";
import { stripThinkingSuffix, withProviderThinking } from "open-sse/translator/concerns/thinkingUnified.js";
import { createErrorResult } from "open-sse/utils/error.js";
import { getAntigravityModelQuota, getAntigravityQuotaCache } from "./antigravityQuota.js";
import { filterAdapterModels } from "./keyAccess.js";

const accounts = new Map();
const nonChatModel = /image|imagen|embedding|tts|speech|live|veo/i;
const chatModel = /^(gemini|claude|gpt-oss)-[a-z0-9][a-z0-9._-]*$/i;
const modelTier = /-(low|medium|high)$/i;

function getAccountState(credentials, connectionId) {
  const key = JSON.stringify([connectionId, credentials.projectId]);
  const now = Date.now();
  for (const [id, state] of accounts) {
    if (state.expiresAt <= now && !state.catalogRequest) accounts.delete(id);
  }
  if (!accounts.has(key)) {
    accounts.set(key, { missing: new Map(), preferred: new Map(), catalogExpiresAt: 0 });
  }
  const state = accounts.get(key);
  state.expiresAt = now + CONFIG.catalogTtlMs;
  return state;
}

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CONFIG.maxCachedModelsPerAccount) cache.delete(cache.keys().next().value);
}

function loadCatalog(state, credentials) {
  if (state.catalogRequest) return state.catalogRequest;
  if (state.catalogExpiresAt > Date.now()) return state.catalog;

  state.catalogRequest = (async () => {
    const data = credentials.providerSpecificData;
    try {
      const response = await fetchAntigravityCatalog(credentials.accessToken, credentials.projectId, {
        ...data,
        proxyPoolId: data?.connectionProxyPoolId,
      }, AbortSignal.timeout(CONFIG.catalogTimeoutMs));
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const { models } = await response.json();
      return models && typeof models === "object" && !Array.isArray(models) ? models : null;
    } catch {
      return null;
    }
  })().then(models => {
    state.catalog = models;
    state.catalogExpiresAt = Date.now() + (models ? CONFIG.catalogTtlMs : CONFIG.catalogErrorTtlMs);
    state.catalogRequest = null;
    return models;
  });
  return state.catalogRequest;
}

function hasLiveQuotaBlock(quota) {
  return quota?.remainingPercentage <= 0 && Date.parse(quota.resetAt) > Date.now();
}

function similarity(requested, candidate) {
  const family = id => id.replace(modelTier, "");
  const series = id => id.match(/^(gemini|claude|gpt-oss)-/i)?.[1];
  const tier = id => id.match(modelTier)?.[1];
  return (family(requested) === family(candidate) ? 8 : 0)
    + (series(requested) && series(requested) === series(candidate) ? 4 : 0)
    + (requested.includes("flash") && candidate.includes("flash") ? 2 : 0)
    + (tier(requested) && tier(requested) === tier(candidate) ? 1 : 0);
}

export async function executeWithAntigravityFallback({
  model, body, providerThinking, credentials, connectionId, keyAccess, signal, execute, log,
}) {
  const original = { model };
  const outputModalities = body.modalities || body.generationConfig?.responseModalities
    || body.request?.generationConfig?.responseModalities;
  const nonTextOutput = Array.isArray(outputModalities) && outputModalities.some(modality => /^(image|audio|video)$/i.test(modality));
  if (nonChatModel.test(model) || nonTextOutput || !credentials.accessToken || !credentials.projectId) return execute(original);

  const state = getAccountState(credentials, connectionId);
  const routingBody = withProviderThinking(body, providerThinking);
  const wireId = route => stripThinkingSuffix(
    route.upstreamModelId ?? getModelUpstreamId(antigravity.alias, route.model, routingBody)
  );
  const requestedWireId = wireId(original);
  const tried = new Set();
  let lastResult;
  const attempt = async route => {
    const id = wireId(route);
    if (tried.has(id) || state.missing.get(id) > Date.now()) return null;
    tried.add(id);
    if (route !== original) log?.info?.("AG_MODEL", `${model} → ${id}`);
    const result = await execute(route);
    lastResult = result;
    if (result.status === HTTP_STATUS.NOT_FOUND) {
      remember(state.missing, id, Date.now() + CONFIG.unavailableTtlMs);
    }
    return result;
  };

  const first = await attempt(original);
  if (first && first.status !== HTTP_STATUS.NOT_FOUND) return first;
  if (signal?.aborted) return createErrorResult(499, "Request aborted");

  // Refresh only when routing needs alternatives. Client traffic verifies generation.
  const catalog = await loadCatalog(state, credentials);
  const advertised = Object.entries(catalog || {}).filter(([id, info]) =>
    chatModel.test(id) && !nonChatModel.test(id) && info && !info.isInternal && !info.disabled
  );
  const routes = antigravity.models.filter(entry => !entry.kind || entry.kind === "llm")
    .map(entry => ({ model: entry.id }));
  if (!keyAccess) {
    // The catalog can advertise newer models or a literal id that differs from a gateway alias.
    routes.push(...advertised.map(([id]) => ({ model: id, upstreamModelId: id })));
  }
  const preferred = state.preferred.get(requestedWireId);
  const advertisedIds = new Set(advertised.map(([id]) => id));
  const required = detectRequiredCapabilities(body);
  const quotas = getAntigravityQuotaCache().get(connectionId);
  const candidates = routes.filter(route => {
    const id = wireId(route);
    if (route.model === model && id === requestedWireId) return false;
    if (tried.has(id) || state.missing.get(id) > Date.now()) return false;
    if (isModelLockActive(credentials._connection || {}, route.model)) return false;
    if (hasLiveQuotaBlock(getAntigravityModelQuota(quotas, route.model))) return false;
    const info = catalog?.[id] ?? catalog?.[route.model];
    if (info?.isInternal || info?.disabled) return false;
    const quota = info?.quotaInfo;
    if (quota?.remainingFraction === 0 && Date.parse(quota.resetTime) > Date.now()) return false;
    const caps = getCapabilitiesForModel(antigravity.id, route.model);
    return [...required].every(capability => caps[capability]);
  });
  const priority = route => {
    const id = wireId(route);
    return (id === preferred ? 32 : 0)
      + (advertisedIds.has(id) ? 16 : 0)
      + similarity(stripThinkingSuffix(model), route.model);
  };
  candidates.sort((a, b) => priority(b) - priority(a));

  const allowed = await filterAdapterModels(keyAccess, [...new Set(candidates.map(route => `antigravity/${route.model}`))], []);
  const allowedModels = new Set(allowed);
  for (const route of candidates) {
    if (signal?.aborted) return createErrorResult(499, "Request aborted");
    if (tried.size >= CONFIG.maxAttemptsPerAccount) break;
    if (!allowedModels.has(`antigravity/${route.model}`)) continue;
    const result = await attempt(route);
    if (!result || result.status === HTTP_STATUS.NOT_FOUND) continue;
    if (result.success) remember(state.preferred, requestedWireId, wireId(route));
    return { ...result, attemptedModel: route.model };
  }

  const failure = lastResult || createErrorResult(HTTP_STATUS.NOT_FOUND, `No available Antigravity chat model for ${model} on this account`);
  return { ...failure, modelUnavailable: true };
}
