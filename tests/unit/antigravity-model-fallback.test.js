import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  core: vi.fn(),
  catalog: vi.fn(),
  markUnavailable: vi.fn(),
  key: null,
  accounts: [],
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({}),
  getComboByName: async () => null,
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => mocks.key }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: async (_provider, excluded) => mocks.accounts.find(account => !excluded.has(account.connectionId)),
  markAccountUnavailable: mocks.markUnavailable,
  markReauthRequired: vi.fn(),
  clearAccountError: vi.fn(),
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.core }));
vi.mock("open-sse/services/antigravityCatalog.js", () => ({ fetchAntigravityCatalog: mocks.catalog }));

import { handleChat } from "../../src/sse/handlers/chat.js";
import { ANTIGRAVITY_MODEL_FALLBACK } from "../../open-sse/config/runtimeConfig.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { stripThinkingSuffix } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { createErrorResult } from "../../open-sse/utils/error.js";

const original = "gemini-3.8-flash-low";
const replacement = "gemini-3.8-flash";
const wireModel = ({ modelInfo, body }) =>
  stripThinkingSuffix(modelInfo.upstreamModelId ?? getModelUpstreamId("ag", modelInfo.model, body));
const notFound = () => createErrorResult(404, "Requested entity was not found.");
const success = model => ({ success: true, response: Response.json({ model }) });
const catalog = models => Response.json({ models });
const account = id => ({ connectionId: id, projectId: `project-${id}`, accessToken: `token-${id}` });

function request(model = original) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer client-key" },
    body: JSON.stringify({ model: `ag/${model}`, messages: [{ role: "user", content: "Hi" }] }),
  });
}

let accountNumber = 0;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.key = null;
  mocks.accounts = [account(`account-${++accountNumber}`)];
  mocks.catalog.mockImplementation(async () => catalog({
    [original]: {},
    [replacement]: {},
    "gemini-3.8-flash-image": {},
    "gemini-3.8-flash-internal": { isInternal: true },
  }));
  mocks.markUnavailable.mockResolvedValue({ shouldFallback: false });
});
afterEach(() => vi.useRealTimers());

describe("Antigravity gateway model fallback", () => {
  it("uses the literal advertised model after a 404 and skips the missing model on the next call", async () => {
    mocks.core.mockImplementation(async args => {
      expect(args.body.messages[0].content).toBe("Hi");
      args.body.messages[0].content = "mutated by translator";
      return wireModel(args) === replacement ? success(wireModel(args)) : notFound();
    });

    expect(await (await handleChat(request())).json()).toEqual({ model: replacement });
    expect(await (await handleChat(request())).json()).toEqual({ model: replacement });
    expect(mocks.core.mock.calls.map(([args]) => wireModel(args))).toEqual([original, replacement, replacement]);
    expect(mocks.catalog).toHaveBeenCalledOnce();
    expect(mocks.catalog.mock.calls[0].slice(0, 2)).toEqual([
      mocks.accounts[0].accessToken, mocks.accounts[0].projectId,
    ]);
    expect(mocks.markUnavailable).not.toHaveBeenCalled();
  });

  it("retries the requested model after its temporary 404 expires", async () => {
    const start = Date.now();
    mocks.core.mockImplementation(async args => wireModel(args) === original ? notFound() : success(wireModel(args)));
    expect((await handleChat(request())).status).toBe(200);

    vi.setSystemTime(start + ANTIGRAVITY_MODEL_FALLBACK.unavailableTtlMs + 1_000);
    mocks.core.mockImplementation(async args => success(wireModel(args)));
    expect(await (await handleChat(request())).json()).toEqual({ model: original });
  });

  it("tries another account when the first has no working model", async () => {
    mocks.accounts.push(account("later-account"));
    mocks.core.mockImplementation(async args =>
      args.connectionId === "later-account" ? success(wireModel(args)) : notFound()
    );
    expect(await (await handleChat(request("retired-model"))).json()).toEqual({ model: "retired-model" });
    expect(mocks.core.mock.calls.filter(([args]) => args.connectionId === mocks.accounts[0].connectionId))
      .toHaveLength(ANTIGRAVITY_MODEL_FALLBACK.maxAttemptsPerAccount);
    expect(mocks.markUnavailable).not.toHaveBeenCalled();
  });

  it("keeps a restricted API key on allowed models", async () => {
    mocks.key = { id: "restricted", access: { restricted: true, allow: [`ag/${original}`] } };
    mocks.core.mockImplementation(async args => wireModel(args) === original ? notFound() : success(wireModel(args)));

    expect((await handleChat(request())).status).toBe(404);
    expect(mocks.core).toHaveBeenCalledOnce();
  });

  it("leaves a healthy request on its requested model without discovery", async () => {
    mocks.core.mockImplementation(async args => success(wireModel(args)));
    expect(await (await handleChat(request())).json()).toEqual({ model: original });
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
});
