import { formatUnits, parseUnits, type Address } from "viem";

export function parseSlippage(raw = "1"): bigint {
  if (/^0+(\.0+)?$/.test(raw)) return 0n;
  if (!/^\d+(\.\d{1,2})?$/.test(raw))
    throw new Error("slippage must be a plain decimal percentage in steps of 0.01");
  const bps = parseUnits(raw, 2);
  if (bps >= 10000n) throw new Error("slippage must be below 100%");
  return bps;
}

// Minimum output after slippage, floored; zero means the trade has no protection left, so refuse it.
export function minimumOut(expected: bigint, slippageBips: bigint): bigint {
  if (slippageBips < 0n || slippageBips >= 10000n) throw new Error("slippage must be below 100%");
  const min = (expected * (10000n - slippageBips)) / 10000n;
  if (min <= 0n) throw new Error("minimum output computed as zero");
  return min;
}

export function parseAmount(raw: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(raw) || !/[1-9]/.test(raw))
    throw new Error("amount must be a positive plain decimal with at most 18 decimal places");
  return parseUnits(raw, 18);
}

const OT_TICK = 10n ** 16n; // 0.01 OT
export function sellAmount(request: bigint | "all", holding: bigint): bigint {
  const amount = request === "all" ? holding : request;
  const rounded = amount - amount % OT_TICK;
  if (rounded <= 0n) throw new Error("minimum sell amount is 0.01 OT");
  if (amount > holding)
    throw new Error(`Sell amount exceeds holding of ${formatUnits(holding, 18)} OT`);
  return rounded;
}

export function approvalAmount(current: bigint, needed: bigint): bigint {
  if (needed <= 0n) throw new Error("amount must be > 0");
  return current >= needed ? 0n : needed;
}

export async function requireV2(market: Address, readVersion: (market: Address) => Promise<number>) {
  let version: number;
  try { version = await readVersion(market); }
  catch (error) {
    // A revert or an RPC failure is not proof either way: refuse, but say we couldn't check.
    throw new Error(`could not check that ${market} is a 42 V2 market: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (version !== 2) throw new Error(`${market} is not a 42 V2 market`);
}

type ClaimState = {
  market: Address;
  isFinalised: boolean;
  ots: readonly { tokenId: bigint; otHolding: bigint }[];
};

export function planClaims(states: readonly ClaimState[]) {
  const claims: { market: Address; tokenIds: bigint[]; amounts: bigint[] }[] = [];
  const skipped: Address[] = [];
  let empty = 0;
  for (const { market, isFinalised, ots } of states) {
    if (!isFinalised) {
      skipped.push(market);
      continue;
    }
    // Include losing positions so the claim clears them too.
    const held = ots.filter(ot => ot.otHolding > 0n);
    if (!held.length) {
      empty++;
      continue;
    }
    claims.push({
      market,
      tokenIds: held.map(ot => ot.tokenId),
      amounts: held.map(ot => ot.otHolding),
    });
  }
  return { claims, skipped, empty };
}
