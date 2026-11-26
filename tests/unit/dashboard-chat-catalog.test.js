import { describe, it, expect } from "vitest";
import {
  isChatModel, buildComboGroup, attachmentKind, attachmentToContentPart, ATTACHMENT_ACCEPT,
} from "../../src/app/(dashboard)/dashboard/basic-chat/modelCatalog.js";

describe("isChatModel", () => {
  it("keeps plain and llm models", () => {
    expect(isChatModel({ id: "gemini-3.8-flash" })).toBe(true);
    expect(isChatModel({ id: "x", kind: "llm" })).toBe(true);
  });
  it("drops embeddings, images, speech and video", () => {
    for (const kind of ["embedding", "image", "tts", "stt", "video", "imageToText", "music"]) {
      expect(isChatModel({ id: "m", kind })).toBe(false);
    }
    expect(isChatModel({ id: "m", type: "embedding" })).toBe(false);
  });
});

describe("buildComboGroup", () => {
  it("lists combos by bare name with their member chain", () => {
    const g = buildComboGroup([{ name: "gemini-flash-safe", models: ["ag/gemini-3.8-flash", "openrouter/google/gemini-3.8-flash"] }]);
    expect(g.providerName).toBe("Combos");
    expect(g.models).toHaveLength(1);
    expect(g.models[0].requestModel).toBe("gemini-flash-safe");
    expect(g.models[0].id).toBe("combo:gemini-flash-safe");
    expect(g.models[0].detail).toContain("→");
  });
  it("returns null when there is nothing usable", () => {
    expect(buildComboGroup([])).toBeNull();
    expect(buildComboGroup(undefined)).toBeNull();
    expect(buildComboGroup([{ name: "empty", models: [] }, { models: ["a"] }])).toBeNull();
  });
});

describe("attachments", () => {
  it("accepts images and PDFs only", () => {
    expect(attachmentKind({ type: "image/png" })).toBe("image");
    expect(attachmentKind({ type: "application/pdf" })).toBe("pdf");
    expect(attachmentKind({ type: "text/plain" })).toBeNull();
    expect(attachmentKind({})).toBeNull();
    expect(ATTACHMENT_ACCEPT).toContain("application/pdf");
  });
  it("turns an image into an image_url part and a PDF into a file part", () => {
    expect(attachmentToContentPart({ type: "image/png", dataUrl: "data:image/png;base64,AAA" })).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } });
    expect(attachmentToContentPart({ type: "application/pdf", name: "a.pdf", dataUrl: "data:application/pdf;base64,BBB" })).toEqual({ type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,BBB" } });
    expect(attachmentToContentPart({ type: "image/png" })).toBeNull();
  });
});
