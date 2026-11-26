// Helpers for mapping OpenAI request parameters onto Gemini-style (Cloud Code) requests.
// Pure functions, shared by the Gemini and Claude-on-Antigravity translators.

// Gemini accepts at most 5 stop sequences; more is a 400.
export const MAX_GEMINI_STOP_SEQUENCES = 5;

/**
 * OpenAI `stop` (string | string[] | null) -> clean string array.
 * `stop: null` is how many clients serialize "no stop", and `[null]` or `[""]` would be
 * rejected upstream, so only non-empty strings survive.
 */
export function normalizeStopSequences(stop, max = MAX_GEMINI_STOP_SEQUENCES) {
  if (stop === undefined || stop === null) return [];
  const list = Array.isArray(stop) ? stop : [stop];
  return list.filter((s) => typeof s === "string" && s !== "").slice(0, max);
}

/**
 * OpenAI tool_choice -> Gemini functionCallingConfig, or null to keep the default.
 *   "none"                      -> NONE
 *   "required"                  -> ANY
 *   {type:"function",function}  -> ANY restricted to that function
 *   "auto" / unset / unknown    -> null (default VALIDATED, unchanged behaviour)
 * `mapName` rewrites a forced function name the same way declarations are rewritten.
 */
export function openaiToolChoiceToGemini(choice, mapName = (n) => n) {
  if (!choice) return null;
  if (typeof choice === "string") {
    if (choice === "none") return { mode: "NONE" };
    if (choice === "required" || choice === "any") return { mode: "ANY" };
    return null;
  }
  if (typeof choice === "object") {
    const name = choice.function?.name;
    if (name) return { mode: "ANY", allowedFunctionNames: [mapName(name)] };
    if (choice.type === "none") return { mode: "NONE" };
    if (choice.type === "required" || choice.type === "any") return { mode: "ANY" };
  }
  return null;
}

/**
 * Claude-format tool_choice ({type:"any"} | {type:"tool",name}) -> Gemini functionCallingConfig.
 * Used on the Claude-on-Antigravity path, where the request is already in Claude shape.
 */
export function claudeToolChoiceToGemini(choice, mapName = (n) => n) {
  if (!choice || typeof choice !== "object") return null;
  if (choice.type === "any") return { mode: "ANY" };
  if (choice.type === "tool" && choice.name) return { mode: "ANY", allowedFunctionNames: [mapName(choice.name)] };
  return null;
}
