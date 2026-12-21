import { encodeFunctionData, erc20Abi, maxUint256, parseUnits, type Address, type Hex } from "viem";
import { routerV2Abi } from "../../references/abis.ts";
import { parseTokenId } from "./safe.ts";

function stake(raw: string) {
  if (!/^(?:\d+(?:\.\d{0,18})?|\.\d{1,18})$/.test(raw))
    throw new Error("Expected USDT with at most 18 decimal places");
  const amount = parseUnits(raw, 18);
  if (amount <= 0n || amount > maxUint256) throw new Error("Stake out of range");
  return amount;
}

export function parsePicks(raw: string, usdt: string) {
  const total = stake(usdt);
  const entries = raw.split(",");
  const explicit = raw.includes(":");
  const count = BigInt(entries.length);
  const seen = new Set<bigint>();
  const picks = entries.map((entry, index) => {
    const parts = entry.split(":");
    if (parts.length !== (explicit ? 2 : 1)) throw new Error("Specify all stakes or none");
    const tokenId = parseTokenId(parts[0]);
    if (tokenId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsafe tokenId for Lens");
    if (seen.has(tokenId)) throw new Error("Duplicate tokenId");
    seen.add(tokenId);
    // Assign indivisible wei in input order.
    const amount = explicit ? stake(parts[1]!) : total / count + (BigInt(index) < total % count ? 1n : 0n);
    if (!amount) throw new Error("Zero stake");
    return { tokenId, amount };
  });
  if (picks.reduce((sum, p) => sum + p.amount, 0n) !== total)
    throw new Error("Stakes must sum to total USDT");
  return { total, picks };
}

export function minimumOut(expected: bigint, slip: number) {
  if (!Number.isFinite(slip) || slip < 0 || slip >= 100 || (slip > 0 && slip < 0.01))
    throw new Error("Invalid slippage");
  const min = expected * (10000n - BigInt(Math.floor(slip * 100))) / 10000n;
  if (!min) throw new Error("Zero minimum output");
  return min;
}

type Leg = { tokenId: bigint; amount: bigint; minOut: bigint; dataGuess: Hex };

export function buyCalldata(market: Address, wallet: Address, legs: Leg[], integrator: Address, fee: bigint) {
  const calls = legs.map(({tokenId, amount, minOut, dataGuess}) => ({
    allowFailure: false,
    callData: encodeFunctionData({
      abi: routerV2Abi, functionName: "swap",
      args: [market, wallet, tokenId, {isMint: true, isExactIn: true, amount, minOutOrMaxIn: minOut},
        "0x", dataGuess, integrator, fee],
    }),
  }));
  return encodeFunctionData({abi: routerV2Abi, functionName: "multicall", args: [calls]});
}

export function approvalCalldata(router: Address, total: bigint) {
  return encodeFunctionData({abi: erc20Abi, functionName: "approve", args: [router, total]});
}
