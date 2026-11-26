import { describe, it, expect } from "vitest";
import { getLocaleDirection, RTL_LOCALES } from "../../src/i18n/config.js";

describe("getLocaleDirection", () => {
  it("is right to left for Persian, Arabic, Hebrew and Urdu", () => {
    for (const l of ["fa", "ar", "he", "ur"]) expect(getLocaleDirection(l)).toBe("rtl");
  });
  it("is left to right for everything else, including the default", () => {
    for (const l of ["en", "de", "ja", "zh-CN", "pt-BR", "tr", "ru", "hi", "bn", "", undefined, null]) {
      expect(getLocaleDirection(l)).toBe("ltr");
    }
  });
  it("handles regional variants and casing", () => {
    expect(getLocaleDirection("fa-IR")).toBe("rtl");
    expect(getLocaleDirection("AR-eg")).toBe("rtl");
    expect(getLocaleDirection("en-US")).toBe("ltr");
  });
  it("lists exactly the RTL languages the app ships translations for", () => {
    expect([...RTL_LOCALES].sort()).toEqual(["ar", "fa", "he", "ur"]);
  });
});
