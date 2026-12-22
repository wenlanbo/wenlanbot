import { expect, test } from "bun:test";
import { decodeFunctionData, parseEther, zeroAddress } from "viem";
import { routerV2Abi } from "../references/abis.ts";
import { buyCalldata, parsePicks } from "./lib/multi-buy.ts";
import { minimumOut } from "./lib/trade-core.ts";

test("split exact USDT including indivisible wei and explicit stakes", () => {
  expect(parsePicks("1,4","10").picks.map(p => p.amount)).toEqual([parseEther("5"),parseEther("5")]);
  expect(parsePicks("1,4","0.000000000000000003").picks.map(p => p.amount)).toEqual([2n,1n]);
  expect(parsePicks("1:7,4:3","10").picks.map(p => p.amount)).toEqual([parseEther("7"),parseEther("3")]);
  for (const raw of ["1,01","1:7,4:2","1:10,4:0","1:7,4","1,","1.2","1:7.0000000000000000001,4:3"])
    expect(() => parsePicks(raw,"10")).toThrow();
  expect(() => parsePicks("1,4","0.000000000000000001")).toThrow();
});

test("slippage floors to basis points and rejects unusable minima", () => {
  expect(minimumOut(10001n,123n)).toBe(9877n);
  for (const bps of [-1n, 10000n, 10001n]) expect(() => minimumOut(100n,bps)).toThrow("slippage");
  expect(() => minimumOut(1n,100n)).toThrow("zero");
});

test("atomic Router multicall with per-leg hints and minima", () => {
  const wallet = "0x1111111111111111111111111111111111111111";
  const market = "0x2222222222222222222222222222222222222222";
  const {total,picks} = parsePicks("1:7,4:3","10");
  expect(total).toBe(parseEther("10"));
  const legs = picks.map((pick,i) => ({...pick, minOut:minimumOut(i ? 100n : 200n,100n),
    dataGuess: i ? "0xab" as const : "0xcd" as const}));
  const data = buyCalldata(market,wallet,legs,zeroAddress,0n);
  const outer = decodeFunctionData({abi:routerV2Abi,data});
  if (outer.functionName !== "multicall") throw new Error("Expected multicall");
  expect(outer.args[0]).toHaveLength(2);
  outer.args[0].forEach(({allowFailure,callData},i) => {
    expect(allowFailure).toBe(false);
    expect(decodeFunctionData({abi:routerV2Abi,data:callData})).toEqual({
      functionName:"swap", args:[market,wallet,i ? 4n : 1n,{
        isMint:true,isExactIn:true,amount:parseEther(i ? "3":"7"),minOutOrMaxIn:i ? 99n : 198n,
      },"0x",i ? "0xab":"0xcd",zeroAddress,0n],
    });
  });
});
