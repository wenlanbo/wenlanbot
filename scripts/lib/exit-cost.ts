// Shared with wenlanbo/42space-binance-skill (scripts/lib/exit-cost.ts). Keep the two in step.
// What a buy would return if sold straight back, measured by simulating the real buy plus an immediate sell in
// one eth_simulateV1 call from the wallet. Selling early pays a redeem tax that rises steeply late in a market
// (the "kink"); this makes that cost visible before the user commits.
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, pad, toEventSelector, type Address, type Hex } from "viem";
import { marketAbi, routerV2Abi } from "../../references/abis.ts";

export const ROUTER: Address = getAddress("0x888888886619275d33c00D3BC62DF94D700DCD42");
export const USDT: Address = getAddress("0x55d398326f99059fF775485246999027B3197955");
export const EXIT_COST_WARN_BPS = 1000;

export function exitCostBps(cost: bigint, back: bigint) {
  if (cost <= 0n) return null;
  if (back >= cost) return 0;
  // Round up, so a cost just under the 10% gate never slips below it.
  return Number(((cost - back) * 10_000n + cost - 1n) / cost);
}

// A sell's exit cost against the position's value at the current price (fees, redeem tax and price impact).
export function sellExitCostBps(amount: bigint, price: bigint, back: bigint) {
  return exitCostBps(amount * price / 10n ** 18n, back);
}

export function exitPercent(bps: number) {
  return `${(bps / 100).toFixed(2)}%`;
}

export function sellSwapCalldata(market: Address, wallet: Address, tokenId: bigint, amount: bigint, minOut: bigint,
  integrator: Address, fee: bigint): Hex {
  return encodeFunctionData({ abi: routerV2Abi, functionName: "swap",
    args: [market, wallet, tokenId, { isMint: false, isExactIn: true, amount, minOutOrMaxIn: minOut }, "0x", "0x", integrator, fee] });
}

export function roundTripRequest(market: Address, wallet: Address, cost: bigint, buy: Hex,
  quotes: readonly { tokenId: bigint; otOut: bigint }[], integrator: Address, fee: bigint) {
  // Flatten the real buy so all mints precede all redeems in one atomic multicall.
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: buy });
  const mints = decoded.functionName === "multicall" ? decoded.args[0] : [{ allowFailure: false, callData: buy }];
  const sells = quotes.map(({ tokenId, otOut }) => ({
    allowFailure: false, callData: sellSwapCalldata(market, wallet, tokenId, otOut, 1n, integrator, fee),
  }));
  const calls = [
    { from: wallet, to: USDT, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROUTER, cost] }) },
    ...quotes.map(({ tokenId, otOut }) => ({ from: wallet, to: market,
      data: encodeFunctionData({ abi: marketAbi, functionName: "approve", args: [ROUTER, tokenId, otOut] }) })),
    { from: wallet, to: ROUTER, data: encodeFunctionData({
      abi: routerV2Abi, functionName: "multicall", args: [[...mints, ...sells]],
    }) },
  ];
  const simulation = { validation: false, blockStateCalls: [{ calls }] };
  return { method: "eth_simulateV1" as const, params: [simulation, "latest"] as [typeof simulation, "latest"] };
}

const transfer = toEventSelector("Transfer(address,address,uint256)");
type SimulationCall = {
  status: string;
  error?: unknown;
  logs?: readonly { address: string; topics: readonly string[]; data: string }[] | undefined;
};

export function parseRoundTrip(result: readonly { calls: readonly SimulationCall[] }[] | null, wallet: Address) {
  const calls = result?.[0]?.calls;
  if (!calls?.length || calls.some(call => call.error || call.status !== "0x1")) return null;
  const owner = pad(wallet).toLowerCase();
  let cost = 0n, back = 0n;
  for (const { address, topics, data } of calls.at(-1)!.logs ?? []) {
    if (address.toLowerCase() !== USDT.toLowerCase() || topics[0]?.toLowerCase() !== transfer) continue;
    if (topics.length !== 3 || !/^0x[0-9a-f]{64}$/i.test(data)) return null;
    if (topics[1]!.toLowerCase() === owner) cost += BigInt(data);
    if (topics[2]!.toLowerCase() === owner) back += BigInt(data);
  }
  return cost > 0n ? { cost, back } : null;
}

// Fast trades send without a second look, so a 10%+ or unknown exit cost needs explicit acceptance.
export function exitCostGate(bps: number | null, accepted: boolean, what: "buy" | "sell") {
  if (accepted) return null;
  if (bps === null)
    return `could not measure what this ${what} loses if sold early; nothing was sent. Re-run with --accept-exit-cost only after the user accepts an unknown exit cost`;
  if (bps >= EXIT_COST_WARN_BPS)
    return `this ${what} loses ${exitPercent(bps)} if sold ${what === "buy" ? "straight back" : "now"} (fees, redeem tax and price impact); nothing was sent. Re-run with --accept-exit-cost only after the user accepts that`;
  return null;
}
