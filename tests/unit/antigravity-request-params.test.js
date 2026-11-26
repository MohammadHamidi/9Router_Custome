import { describe, expect, it } from "vitest";

import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

// OpenAI request parameters that used to be silently ignored on the Antigravity path:
// max_completion_tokens, stop, response_format and tool_choice.
const creds = { projectId: "synthetic-project" };
const GEMINI = "gemini-3.1-pro-low";
const CLAUDE = "claude-sonnet-5-5-high";
const tool = (name) => ({
  type: "function",
  function: { name, description: "d", parameters: { type: "object", properties: { city: { type: "string" } } } },
});
const base = { messages: [{ role: "user", content: "hi" }] };
const translate = (model, extra) => openaiToAntigravityRequest(model, { ...base, ...extra }, true, creds);
const finalRequest = (model, extra) =>
  new AntigravityExecutor().transformRequest(model, translate(model, extra), true, creds).request;

describe.each([["Gemini", GEMINI], ["Claude", CLAUDE]])("%s model: stop and max_completion_tokens", (_label, model) => {
  it("maps a string stop to stopSequences", () => {
    expect(translate(model, { stop: "END" }).request.generationConfig.stopSequences).toEqual(["END"]);
  });

  it("maps an array stop and drops null/empty entries", () => {
    const seq = translate(model, { stop: ["A", "", null, "B"] }).request.generationConfig.stopSequences;
    expect(seq).toEqual(["A", "B"]);
  });

  it("sends no stopSequences for stop: null", () => {
    expect(translate(model, { stop: null }).request.generationConfig.stopSequences).toBeUndefined();
  });

  it("caps stopSequences at the 5 Gemini allows", () => {
    const seq = translate(model, { stop: ["1", "2", "3", "4", "5", "6", "7"] }).request.generationConfig.stopSequences;
    expect(seq).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("honours max_completion_tokens", () => {
    expect(translate(model, { max_completion_tokens: 777 }).request.generationConfig.maxOutputTokens).toBe(777);
  });

  it("lets max_tokens win when both are sent", () => {
    expect(translate(model, { max_tokens: 111, max_completion_tokens: 777 }).request.generationConfig.maxOutputTokens).toBe(111);
  });
});

describe("Gemini model: response_format", () => {
  const systemText = (req) => (req.request.systemInstruction?.parts || []).map((p) => p.text).join("\n");
  const strictSchema = {
    type: "object",
    properties: { temp: { type: "integer" }, note: { anyOf: [{ type: "string" }, { type: "null" }] } },
    required: ["temp", "note"],
    additionalProperties: false,
  };

  it("json_object requests a JSON mime type and says so in the instructions", () => {
    const req = translate(GEMINI, { response_format: { type: "json_object" } });
    expect(req.request.generationConfig.responseMimeType).toBe("application/json");
    expect(systemText(req)).toMatch(/valid JSON/);
  });

  it("json_schema puts the untouched schema in the instructions, not in responseSchema", () => {
    const req = translate(GEMINI, {
      response_format: { type: "json_schema", json_schema: { name: "weather", schema: strictSchema } },
    });
    expect(req.request.generationConfig.responseMimeType).toBe("application/json");
    expect(req.request.generationConfig.responseSchema).toBeUndefined();
    // the full strict schema survives verbatim (a tool-schema cleaner would have rewritten it)
    expect(systemText(req)).toContain(JSON.stringify(strictSchema));
  });

  it("keeps the client's own system message alongside the JSON instruction", () => {
    const req = openaiToAntigravityRequest(
      GEMINI,
      { messages: [{ role: "system", content: "BE-BRIEF" }, { role: "user", content: "hi" }], response_format: { type: "json_object" } },
      true,
      creds,
    );
    expect(systemText(req)).toContain("BE-BRIEF");
    expect(systemText(req)).toMatch(/valid JSON/);
  });

  it("does not set a JSON mime type when tools are present (some models reject the combination)", () => {
    const req = translate(GEMINI, { tools: [tool("get_weather")], response_format: { type: "json_object" } });
    expect(req.request.generationConfig.responseMimeType).toBeUndefined();
    expect(systemText(req)).toMatch(/valid JSON/);
  });

  it("text (or nothing) adds no response config or instruction", () => {
    const text = translate(GEMINI, { response_format: { type: "text" } });
    expect(text.request.generationConfig.responseMimeType).toBeUndefined();
    expect(systemText(text)).toBe("");
    expect(translate(GEMINI, {}).request.generationConfig.responseMimeType).toBeUndefined();
  });
});

describe.each([["Gemini", GEMINI], ["Claude", CLAUDE]])("%s model: tool_choice", (_label, model) => {
  const tools = [tool("get_weather"), tool("get_time")];
  const mode = (choice) => finalRequest(model, { tools, ...(choice === undefined ? {} : { tool_choice: choice }) }).toolConfig?.functionCallingConfig;

  it("keeps VALIDATED when unset or auto", () => {
    expect(mode(undefined)).toEqual({ mode: "VALIDATED" });
    expect(mode("auto")).toEqual({ mode: "VALIDATED" });
  });

  it("maps required to ANY", () => {
    expect(mode("required")).toEqual({ mode: "ANY" });
  });

  it("maps a forced function to ANY restricted to that function", () => {
    expect(mode({ type: "function", function: { name: "get_weather" } })).toEqual({
      mode: "ANY",
      allowedFunctionNames: ["get_weather"],
    });
  });

  it("sends no toolConfig when there are no tools", () => {
    expect(finalRequest(model, { tool_choice: "required" }).toolConfig).toBeUndefined();
  });
});

describe("Gemini model: tool_choice none", () => {
  it("maps none to NONE", () => {
    const cfg = finalRequest(GEMINI, { tools: [tool("get_weather")], tool_choice: "none" }).toolConfig.functionCallingConfig;
    expect(cfg).toEqual({ mode: "NONE" });
  });
});

describe("forced function that is not declared", () => {
  it("falls back to VALIDATED instead of sending a name Google would reject", () => {
    const req = finalRequest(GEMINI, {
      tools: [tool("get_weather")],
      tool_choice: { type: "function", function: { name: "not_declared" } },
    });
    expect(req.toolConfig.functionCallingConfig).toEqual({ mode: "VALIDATED" });
  });
});

describe("forced function names follow the sanitized declaration", () => {
  it("rewrites an unsafe name the same way the declaration is rewritten", () => {
    const req = finalRequest(GEMINI, {
      tools: [tool("my tool!")],
      tool_choice: { type: "function", function: { name: "my tool!" } },
    });
    const declared = req.tools[0].functionDeclarations[0].name;
    expect(req.toolConfig.functionCallingConfig.allowedFunctionNames).toEqual([declared]);
  });
});
