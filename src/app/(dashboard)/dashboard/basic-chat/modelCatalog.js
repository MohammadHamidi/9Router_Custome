// Pure helpers for the dashboard Chat page's model list and attachments.

const NON_CHAT_KINDS = new Set([
  "embedding", "image", "imageToText", "tts", "stt", "video", "music", "webSearch", "webFetch", "systemone", "rerank",
]);

/** True for models you can hold a text conversation with (no kind, or an explicit llm/chat kind). */
export function isChatModel(model) {
  const kind = model?.kind || model?.type;
  if (!kind) return true;
  return !NON_CHAT_KINDS.has(kind);
}

/**
 * Combos behave like models (they route across several providers with fallback), so the chat model
 * menu lists them as one extra group. A combo is requested by its bare name.
 */
export function buildComboGroup(combos) {
  const models = (Array.isArray(combos) ? combos : [])
    .filter((combo) => combo?.name && Array.isArray(combo.models) && combo.models.length > 0)
    .map((combo) => ({
      id: `combo:${combo.name}`,
      requestModel: combo.name,
      name: combo.name,
      providerId: "combo",
      providerName: "Combos",
      source: "combo",
      detail: `${combo.models.length} models: ${combo.models.join(" → ")}`,
    }));
  if (models.length === 0) return null;
  return { providerId: "combo", providerName: "Combos", providerType: "combo", connections: [], models };
}

export const ATTACHMENT_ACCEPT = "image/*,application/pdf";
export const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;

/** Classify a picked file: "image", "pdf", or null when the chat cannot send it. */
export function attachmentKind(file) {
  const type = String(file?.type || "").toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf") return "pdf";
  return null;
}

/** OpenAI-format content part for one stored attachment, or null if it has no data. */
export function attachmentToContentPart(attachment) {
  if (!attachment?.dataUrl) return null;
  if (String(attachment.type || "").toLowerCase() === "application/pdf") {
    return { type: "file", file: { filename: attachment.name || "document.pdf", file_data: attachment.dataUrl } };
  }
  return { type: "image_url", image_url: { url: attachment.dataUrl } };
}
