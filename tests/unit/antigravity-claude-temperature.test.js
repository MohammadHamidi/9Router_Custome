import { describe, expect, it } from "vitest";

import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";

// Claude models behind Antigravity go through wrapInCloudCodeEnvelopeForClaude. An explicit
// temperature of 0 (deterministic output) used to be rewritten to 1 by a `||` fallback.
const creds = { projectId: "synthetic-project" };
const temperatureSent = (model, body) =>
  openaiToAntigravityRequest(model, { messages: [{ role: "user", content: "hi" }], ...body }, true, creds)
    .request.generationConfig.temperature;

describe("Antigravity Claude temperature", () => {
  it.each(["claude-sonnet-5-5-high", "claude-opus-5-5-low", "claude-sonnet-4-6"])(
    "%s keeps an explicit temperature of 0",
    (model) => {
      expect(temperatureSent(model, { temperature: 0 })).toBe(0);
    },
  );

  it("passes other explicit values through unchanged", () => {
    expect(temperatureSent("claude-sonnet-5-5-high", { temperature: 0.7 })).toBe(0.7);
    expect(temperatureSent("claude-sonnet-5-5-high", { temperature: 1 })).toBe(1);
  });

  it("still defaults to 1 when the client sets no temperature", () => {
    expect(temperatureSent("claude-sonnet-5-5-high", {})).toBe(1);
  });
});
