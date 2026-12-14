import { describe, expect, it } from "bun:test";

import { fitsCodePage } from "./codePage";

describe("fitsCodePage", () => {
  it.each([
    [1250, "Łódź", "ñ"],
    [1251, "Привет", "é"],
    [1252, "straße", "Ł"],
    [1253, "Αθήνα", "é"],
    [1254, "İstanbul", "Ł"],
    [1255, "שלום", "é"],
    [1256, "مرحبا", "ß"],
    [1257, "Žemė", "ñ"],
  ])("knows that code page %p holds %j and lacks %j", (codePage, held, lacking) => {
    expect(fitsCodePage(held, codePage)).toBe(true);
    expect(fitsCodePage(lacking, codePage)).toBe(false);
    expect(fitsCodePage(held + lacking, codePage)).toBe(false);
  });

  it.each(["\u0080", "\u0081", "\u009f", "\ufffd"])(
    "counts %j, which stands for no character of a page, as lacking",
    (value) => {
      for (const codePage of [1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257]) {
        expect(fitsCodePage(value, codePage)).toBe(false);
      }
    },
  );

  it.each([437, 850, 932, 65_001, 0, null, undefined])(
    "takes only ASCII to fit code page %p, whose characters it does not know",
    (codePage) => {
      expect(fitsCodePage("user42\n", codePage)).toBe(true);
      expect(fitsCodePage("é", codePage)).toBe(false);
    },
  );
});
