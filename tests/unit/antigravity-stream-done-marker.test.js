import { describe, expect, it } from "vitest";

import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";

// Antigravity streams Gemini-style SSE (wrapped in `response`) and never sends a
// `data: [DONE]` sentinel. OpenAI-compatible clients (openai SDKs, many agents) wait
// for it, so the gateway has to terminate the translated stream itself.
async function run(sourceFormat, input) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(input));
      controller.close();
    },
  });
  const output = stream.pipeThrough(
    createSSETransformStreamWithLogger(FORMATS.ANTIGRAVITY, sourceFormat, "antigravity", null, null, "gemini-3.1-pro-low"),
  );
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

const frame = (parts, extra = {}) =>
  "data: " + JSON.stringify({ response: { candidates: [{ content: { role: "model", parts }, ...extra }], modelVersion: "gemini-3.1-pro-low" } }) + "\n\n";

const upstream = [
  frame([{ text: "Hello" }]),
  frame([{ text: " world" }], {
    finishReason: "STOP",
  }).replace('"modelVersion"', '"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7},"modelVersion"'),
].join("");

const dataLines = (sse) => sse.split("\n").filter((l) => l.startsWith("data:"));

describe("Antigravity → OpenAI stream termination", () => {
  it("emits content, a finish_reason, and exactly one trailing [DONE]", async () => {
    const out = await run(FORMATS.OPENAI, upstream);
    const lines = dataLines(out);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-1)).toBe("data: [DONE]");
    expect(lines.filter((l) => l === "data: [DONE]")).toHaveLength(1);

    const chunks = lines.filter((l) => l !== "data: [DONE]").map((l) => JSON.parse(l.slice(5)));
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    expect(text).toBe("Hello world");
    expect(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop")).toBe(true);
  });

  it("does not add a second [DONE] if the upstream ever sends one", async () => {
    const out = await run(FORMATS.OPENAI, upstream + "data: [DONE]\n\n");
    expect(dataLines(out).filter((l) => l === "data: [DONE]")).toHaveLength(1);
  });

  it("does not append an OpenAI sentinel to a Claude-format client stream", async () => {
    const out = await run(FORMATS.CLAUDE, upstream);
    expect(out).not.toContain("[DONE]");
    expect(out).toContain("message_stop");
  });
});
