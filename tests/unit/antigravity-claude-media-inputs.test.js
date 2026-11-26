import { describe, expect, it } from "vitest";

import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

// Claude models behind Antigravity are translated OpenAI -> Claude blocks -> Cloud Code
// (Gemini-style) parts. Image and document blocks used to be skipped there, so the model
// silently answered without ever seeing the attachment.
const creds = { projectId: "synthetic-project" };
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PDF_B64 = "JVBERi0xLjQKJcfs";

const partsFor = (content, model = "claude-sonnet-5-5-high") =>
  openaiToAntigravityRequest(model, { messages: [{ role: "user", content }] }, true, creds)
    .request.contents.flatMap((c) => c.parts);

describe("Antigravity Claude models: image and document inputs", () => {
  it("forwards a base64 image as inlineData, after the text", () => {
    const parts = partsFor([
      { type: "text", text: "what is this?" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
    ]);
    expect(parts[0]).toEqual({ text: "what is this?" });
    const image = parts.find((p) => p.inlineData);
    expect(image).toBeTruthy();
    expect(image.inlineData.data).toBe(PNG_B64);
    expect(image.inlineData.mime_type ?? image.inlineData.mimeType).toBe("image/png");
  });

  it("forwards a remote image as fileData with a guessed mime type", () => {
    const parts = partsFor([
      { type: "text", text: "describe" },
      { type: "image_url", image_url: { url: "https://example.com/photo.jpg" } },
    ]);
    const image = parts.find((p) => p.fileData);
    expect(image?.fileData.fileUri).toBe("https://example.com/photo.jpg");
    expect(image?.fileData.mimeType).toBe("image/jpeg");
  });

  it("forwards a PDF file input as inlineData", () => {
    const parts = partsFor([
      { type: "text", text: "summarise" },
      { type: "file", file: { filename: "a.pdf", file_data: `data:application/pdf;base64,${PDF_B64}` } },
    ]);
    const doc = parts.find((p) => p.inlineData);
    expect(doc?.inlineData.data).toBe(PDF_B64);
    expect(doc?.inlineData.mime_type ?? doc?.inlineData.mimeType).toBe("application/pdf");
  });

  it("keeps several images in order", () => {
    const parts = partsFor([
      { type: "image_url", image_url: { url: `data:image/png;base64,AAAA` } },
      { type: "text", text: "and" },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,BBBB` } },
    ]);
    expect(parts.map((p) => p.text ?? p.inlineData?.data)).toEqual(["AAAA", "and", "BBBB"]);
  });

  it("leaves text-only requests unchanged", () => {
    expect(partsFor("plain")).toEqual([{ text: "plain" }]);
  });

  it("survives the executor's final request cleanup", () => {
    const body = openaiToAntigravityRequest(
      "claude-sonnet-5-5-high",
      {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
          ],
        }],
      },
      true,
      creds,
    );
    const sent = new AntigravityExecutor().transformRequest("claude-sonnet-5-5-high", body, true, creds);
    const parts = sent.request.contents.flatMap((c) => c.parts);
    expect(parts.some((p) => p.inlineData?.data === PNG_B64)).toBe(true);
  });

  it("does not forward an image the client sent without usable data", () => {
    const parts = partsFor([
      { type: "text", text: "hi" },
      { type: "image_url", image_url: { url: "ftp://nope/x.png" } },
    ]);
    expect(parts).toEqual([{ text: "hi" }]);
  });
});
