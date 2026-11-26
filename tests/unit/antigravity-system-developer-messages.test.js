import { describe, expect, it } from "vitest";

import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.js";

// OpenAI clients send instructions as `system` and, for newer models, `developer`
// messages — often several of each. None of them may be dropped or turned into a
// conversation turn.
const creds = { projectId: "synthetic-project" };
const messages = [
  { role: "system", content: "RULE-ONE" },
  { role: "developer", content: "RULE-TWO" },
  { role: "user", content: "hello" },
  { role: "system", content: "RULE-THREE" },
];

const systemTexts = (req) => (req.request.systemInstruction?.parts || []).map((p) => p.text);
const contentTexts = (req) => req.request.contents.flatMap((c) => c.parts.map((p) => p.text)).filter(Boolean);

describe("Antigravity (Gemini models): system and developer messages", () => {
  const req = openaiToAntigravityRequest("gemini-3.1-pro-low", { messages }, true, creds);

  it("keeps every system and developer message, in order", () => {
    expect(systemTexts(req).join("\n")).toBe("RULE-ONE\nRULE-TWO\nRULE-THREE");
  });

  it("does not leak instructions into the conversation turns", () => {
    expect(contentTexts(req)).toEqual(["hello"]);
  });

  it("handles array-style content parts", () => {
    const r = openaiToAntigravityRequest(
      "gemini-3.1-pro-low",
      {
        messages: [
          { role: "developer", content: [{ type: "text", text: "DEV-A" }, { type: "text", text: "DEV-B" }] },
          { role: "user", content: "hi" },
        ],
      },
      true,
      creds,
    );
    expect(systemTexts(r).join("\n")).toContain("DEV-A");
    expect(systemTexts(r).join("\n")).toContain("DEV-B");
  });

  it("still treats a lone system message as the user turn", () => {
    const r = openaiToAntigravityRequest("gemini-3.1-pro-low", { messages: [{ role: "system", content: "only" }] }, true, creds);
    expect(contentTexts(r)).toEqual(["only"]);
    expect(r.request.systemInstruction).toBeUndefined();
  });

  it("treats a lone developer message the same way", () => {
    const r = openaiToAntigravityRequest("gemini-3.1-pro-low", { messages: [{ role: "developer", content: "only" }] }, true, creds);
    expect(contentTexts(r)).toEqual(["only"]);
  });
});

describe("Antigravity (Claude models): system and developer messages", () => {
  const req = openaiToAntigravityRequest("claude-sonnet-5-5-high", { messages }, true, creds);

  it("keeps every system and developer message", () => {
    const all = systemTexts(req).join("\n");
    for (const rule of ["RULE-ONE", "RULE-TWO", "RULE-THREE"]) expect(all).toContain(rule);
  });

  it("does not send a developer message as a model turn", () => {
    expect(req.request.contents.map((c) => c.role)).not.toContain("model");
    expect(contentTexts(req)).toEqual(["hello"]);
  });
});

describe("openaiToClaudeRequest: developer role", () => {
  it("folds developer messages into the system prompt, not an assistant turn", () => {
    const out = openaiToClaudeRequest("claude-sonnet-5-5", { messages }, false);
    const system = JSON.stringify(out.system);
    expect(system).toContain("RULE-TWO");
    expect(out.messages.every((m) => m.role === "user")).toBe(true);
  });
});
