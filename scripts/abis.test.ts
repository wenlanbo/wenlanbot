import { expect, test } from "bun:test";
import { lensV2Abi, marketAbi, routerV2Abi } from "../references/abis.ts";

const names = (abi: readonly { type: string; name?: string }[]) =>
  new Set(abi.filter(x => x.type === "function").map(x => x.name));

test("generated ABIs expose the functions trade.ts calls", () => {
  expect([...names(routerV2Abi)]).toEqual(expect.arrayContaining(["swap", "isMarketVersion", "multicall"]));
  expect([...names(lensV2Abi)]).toEqual(expect.arrayContaining(["getUserState", "snapshotMarket", "snapshotOt"]));
  const swap = routerV2Abi.find(x => x.type === "function" && x.name === "swap") as { inputs: readonly { type: string }[] };
  expect(swap.inputs.map(i => i.type)).toEqual(
    ["address", "address", "uint256", "tuple", "bytes", "bytes", "address", "uint256"]);
  expect([...names(marketAbi)]).toEqual(expect.arrayContaining(["claim", "approve", "allowance", "registry"]));
});
