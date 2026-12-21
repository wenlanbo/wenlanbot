import { expect, test } from "bun:test";
import { decimal, parseTokenId, safeLines, safeText } from "./lib/safe.ts";

test("safeText flattens control, format and whitespace characters and caps by code point", () => {
  expect(safeText("a\u001b[31m\nb\u202e\u200bc")).toBe("a [31m b c");
  expect(safeText("😀".repeat(5), 3)).toBe("😀😀…");
  expect(safeText(42 as unknown)).toBe("");
});

test("safeLines keeps line breaks and indentation but strips control and format characters", () => {
  expect(safeLines("  a\u001b[31m\n  b\u202e\u200bc")).toBe("  a [31m\n  b  c");
  expect(safeLines("x".repeat(5), 3)).toBe("xx…");
});

test("decimal accepts plain numbers only", () => {
  expect(decimal("1.5")).toBe(1.5);
  expect(decimal(2)).toBe(2);
  for (const bad of ["", " ", null, undefined, "0x10", "1,5", "abc", "1e400", "-1e400", Infinity, NaN]) expect(decimal(bad)).toBeNaN();
});

test("parseTokenId rejects anything but digits", () => {
  expect(parseTokenId("0")).toBe(0n);
  expect(parseTokenId("12")).toBe(12n);
  for (const bad of ["3.9", "3abc", "-1", "", " 1", undefined]) expect(() => parseTokenId(bad)).toThrow("tokenId");
});
