// An OpenAI chat request that omits `stream` must get one JSON object back (OpenAI spec:
// stream defaults to false). Clients that ask for SSE explicitly keep getting SSE.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));

vi.mock("../../open-sse/utils/streamHandler.js", () => ({
  createStreamController: vi.fn(() => ({
    signal: undefined,
    handleComplete: vi.fn(),
    handleError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/translator/formats/claude.js", () => ({
  normalizeClaudePassthrough: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/caveman.js", () => ({
  injectCaveman: vi.fn(),
}));

vi.mock("../../open-sse/rtk/ponytail.js", () => ({
  injectPonytail: vi.fn(),
}));

vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));

vi.mock("../../open-sse/rtk/headroom.js", () => ({
  compressWithHeadroom: vi.fn(async () => null),
  formatHeadroomLog: vi.fn(() => ""),
  // chatCore also imports these (fb543a1f); a mock missing them fails the import.
  formatHeadroomSizeLog: vi.fn(() => ""),
  isHeadroomPhantomSavings: vi.fn(() => false),
}));

vi.mock("../../open-sse/providers/capabilities.js", () => ({
  getCapabilitiesForModel: vi.fn(() => ({})),
  // the Antigravity (Gemini) translator imports this
  isGemini4Model: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", () => ({
  buildRequestDetail: vi.fn((detail) => detail),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
}));

function makeOptions({ bodyStream, accept, provider = "antigravity", model = "gemini-3.8-flash" }) {
  const body = { model, messages: [{ role: "user", content: "hello" }] };
  if (bodyStream !== undefined) body.stream = bodyStream;
  const headers = {};
  if (accept) headers.accept = accept;
  return {
    body,
    modelInfo: { provider, model },
    credentials: { accessToken: "t", projectId: "p" },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

async function streamSentUpstream(opts) {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
  await handleChatCore(makeOptions(opts));
  expect(executeMock).toHaveBeenCalledTimes(1);
  return executeMock.mock.calls[0][0].stream;
}

describe("OpenAI chat requests: default for an omitted `stream`", { timeout: 20_000 }, () => {
  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockRejectedValue(new Error("boom"));
  });

  it("is non-streaming when stream is omitted and the client states no preference", async () => {
    expect(await streamSentUpstream({})).toBe(false);
  });

  it("is non-streaming when stream is omitted and the client accepts any content type", async () => {
    expect(await streamSentUpstream({ accept: "*/*" })).toBe(false);
  });

  it("streams when the client explicitly asks for SSE via the Accept header", async () => {
    expect(await streamSentUpstream({ accept: "text/event-stream" })).toBe(true);
  });

  it("streams when stream:true", async () => {
    expect(await streamSentUpstream({ bodyStream: true })).toBe(true);
  });

  it("does not stream when stream:false", async () => {
    expect(await streamSentUpstream({ bodyStream: false })).toBe(false);
  });

  it("still streams for providers that force streaming", async () => {
    expect(await streamSentUpstream({ provider: "openai", model: "gpt-4.1" })).toBe(true);
  });
});
