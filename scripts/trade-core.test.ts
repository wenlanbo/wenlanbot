import { expect, test } from "bun:test";
import { parseTokenId } from "./lib/safe.ts";
import {
  approvalAmount, parseAmount, parseSlippage, planClaims, requireV2, sellAmount,
} from "./lib/trade-core.ts";

test("token IDs stay exact and never truncate", () => {
  expect(parseTokenId("0")).toBe(0n);
  expect(parseTokenId("9007199254740993")).toBe(9007199254740993n);
  for (const raw of ["3.9", "3abc", "-1", "1e3", "NaN", "", undefined])
    expect(() => parseTokenId(raw)).toThrow("tokenId");
});

test("slippage is exact in basis points", () => {
  expect(parseSlippage()).toBe(100n);
  expect(parseSlippage("0.000")).toBe(0n);
  expect(parseSlippage("0.29")).toBe(29n);
  expect(parseSlippage("99.99")).toBe(9999n);
  for (const raw of ["0.001", "1.234", "100", "101", "NaN", "1e3", "-1", " 1", "2%", ""])
    expect(() => parseSlippage(raw)).toThrow("slippage");
});

test("positive plain amounts with up to 18 decimal places", () => {
  expect(parseAmount("1.000000000000000001")).toBe(1000000000000000001n);
  for (const raw of ["1e3", " 1", "0x10", "-1", "abc", "0", "0.00", "NaN", "1.0000000000000000001", ""])
    expect(() => parseAmount(raw)).toThrow("amount");
});

test("sales floor to whole ticks and respect holdings", () => {
  const holding = parseAmount("1.239");
  expect(sellAmount(holding, holding)).toBe(parseAmount("1.23"));
  expect(sellAmount("all", holding)).toBe(parseAmount("1.23"));
  expect(sellAmount("all", 10n ** 18n - 1n)).toBe(parseAmount("0.99"));
  expect(() => sellAmount(parseAmount("0.009"), holding)).toThrow("0.01 OT");
  expect(() => sellAmount("all", 0n)).toThrow("0.01 OT");
  expect(() => sellAmount(holding + 1n, holding)).toThrow("exceeds holding");
});

const market = "0x0000000000000000000000000000000000000001";
test("only Router version 2 passes, including when a read reverts", async () => {
  await requireV2(market, async () => 2);
  const message = `${market} is not a 42 V2 market`;
  for (const version of [0, 1, 3])
    await expect(requireV2(market, async () => version)).rejects.toThrow(message);
  await expect(requireV2(market, async () => { throw new Error("revert"); })).rejects.toThrow(`could not check that ${market} is a 42 V2 market: revert`);
});

test("approval replaces insufficient allowance with exactly the input", () => {
  expect(approvalAmount(1n, 10n)).toBe(10n);
  expect(approvalAmount(10n, 10n)).toBe(0n);
  expect(approvalAmount(11n, 10n)).toBe(0n);
});

test("claim all positive holdings across unfinished and empty markets", () => {
  const ots = [
    { tokenId: 5n, otHolding: 20n },
    { tokenId: 7n, otHolding: 0n },
    { tokenId: 9n, otHolding: 1n },
  ];
  expect(planClaims([
    { market, isFinalised: true, ots },
    { market: "0x02", isFinalised: false, ots },
    { market: "0x03", isFinalised: true, ots: ots.slice(2) },
    { market: "0x04", isFinalised: true, ots: [] },
  ])).toEqual({
    claims: [
      { market, tokenIds: [5n, 9n], amounts: [20n, 1n] },
      { market: "0x03", tokenIds: [9n], amounts: [1n] },
    ],
    skipped: ["0x02"],
    empty: 1,
  });
});
