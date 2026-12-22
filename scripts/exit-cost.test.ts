import { expect, test } from "bun:test";
import { decodeFunctionData, encodeFunctionData, pad, toEventSelector, toHex, zeroAddress, type Hex } from "viem";
import { routerV2Abi } from "../references/abis.ts";
import { buyCalldata } from "./lib/multi-buy.ts";
import {
  EXIT_COST_WARN_BPS, ROUTER, USDT, exitCostBps, exitCostGate, parseRoundTrip, roundTripRequest, sellExitCostBps,
} from "./lib/exit-cost.ts";

const unit = 10n ** 18n;
const wallet = "0x1111111111111111111111111111111111111111" as const;
const market = "0x2222222222222222222222222222222222222222" as const;

test("exit cost rounds up, is never negative and is unknown without a cost", () => {
  expect(exitCostBps(0n, 0n)).toBeNull();
  expect(exitCostBps(unit, 0n)).toBe(10000);
  expect(exitCostBps(unit, unit)).toBe(0);
  expect(exitCostBps(unit, unit * 9n / 10n + 1n)).toBe(1000); // never slips under the gate
  expect(exitCostBps(unit, unit * 9002n / 10000n)).toBe(998);
  expect(exitCostBps(unit, unit + 1n)).toBe(0);
  // 2 OT at 0.5 USDT is worth 1 USDT; 0.47 back is a 53% exit cost.
  expect(sellExitCostBps(2n * unit, unit / 2n, unit * 47n / 100n)).toBe(5300);
});

test("the gate refuses 10% or more and unknown costs unless accepted", () => {
  expect(exitCostGate(EXIT_COST_WARN_BPS - 1, false, "buy")).toBeNull();
  expect(exitCostGate(EXIT_COST_WARN_BPS, false, "buy")).toContain("loses 10.00% if sold straight back");
  expect(exitCostGate(5300, false, "sell")).toContain("loses 53.00% if sold now");
  expect(exitCostGate(null, false, "sell")).toContain("could not measure");
  expect(exitCostGate(null, true, "buy")).toBeNull();
  expect(exitCostGate(9000, true, "sell")).toBeNull();
});

test("the round trip approves the cost and every quoted OT, then mints before it sells", () => {
  const legs = [1n, 4n].map(tokenId => ({ tokenId, amount: unit, minOut: 9n, dataGuess: "0x" as Hex }));
  const buy = buyCalldata(market, wallet, legs, zeroAddress, 0n);
  const req = roundTripRequest(market, wallet, 2n * unit, buy, [{ tokenId: 1n, otOut: 10n }, { tokenId: 4n, otOut: 12n }], zeroAddress, 0n);
  expect(req.method).toBe("eth_simulateV1");
  const calls = req.params[0].blockStateCalls[0]!.calls;
  expect(calls.map(c => c.to)).toEqual([USDT, market, market, ROUTER]);
  expect(calls.every(c => c.from === wallet)).toBe(true);
  const inner = decodeFunctionData({ abi: routerV2Abi, data: calls[3]!.data }).args[0] as unknown as { callData: Hex }[];
  const kinds = inner.map(c => (decodeFunctionData({ abi: routerV2Abi, data: c.callData }).args[3] as { isMint: boolean }).isMint);
  expect(kinds).toEqual([true, true, false, false]);
  // A single swap (not a multicall) is wrapped the same way.
  const single = encodeFunctionData({ abi: routerV2Abi, functionName: "swap",
    args: [market, wallet, 1n, { isMint: true, isExactIn: true, amount: unit, minOutOrMaxIn: 9n }, "0x", "0x", zeroAddress, 0n] });
  const one = roundTripRequest(market, wallet, unit, single, [{ tokenId: 1n, otOut: 10n }], zeroAddress, 0n);
  expect((decodeFunctionData({ abi: routerV2Abi, data: one.params[0].blockStateCalls[0]!.calls[2]!.data }).args[0] as unknown[]).length).toBe(2);
});

test("only successful USDT transfers involving the wallet in the last call count", () => {
  const transfer = (from: Hex, to: Hex, amount: bigint) => ({
    address: USDT, topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)],
    data: toHex(amount, { size: 32 }),
  });
  const logs = [transfer(wallet, market, 8n), transfer(wallet, ROUTER, 2n), transfer(market, wallet, 4n),
    transfer(ROUTER, wallet, 3n), transfer(market, ROUTER, 1n), { ...transfer(wallet, market, 8n), address: market }];
  const ok = { status: "0x1", logs };
  expect(parseRoundTrip([{ calls: [ok, ok] }], wallet)).toEqual({ cost: 10n, back: 7n });
  expect(parseRoundTrip([{ calls: [{ ...ok, status: "0x0" }] }], wallet)).toBeNull();
  expect(parseRoundTrip([{ calls: [ok, { status: "0x1" }] }], wallet)).toBeNull();
  expect(parseRoundTrip(null, wallet)).toBeNull();
});
