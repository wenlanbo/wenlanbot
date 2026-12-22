// Shared with wenlanbo/42space-binance-skill (scripts/lib/blitz-auto.ts). Keep the two in step.
// Blitz (Token Race) round timing, read from 42's API and the on-chain price clock; nothing is hard-coded.
import { randomInt } from "node:crypto";
import { maxUint256, parseUnits } from "viem";
import { parseTokenId, safeText } from "./safe.ts";

export const BLITZ_SLIPPAGE_BIPS = 1000n;

export type BlitzTiming = { tradingStart: number; raceStart?: number; tradingEnd: number; raceEnd: number };
export type PriceProbe = { t: number; price: bigint };

export function blitzTiming(round: BlitzTiming) {
  const { tradingStart, raceStart, tradingEnd, raceEnd } = round;
  if (raceStart === undefined || ![tradingStart, raceStart, tradingEnd, raceEnd].every(Number.isSafeInteger)
      || !(tradingStart < raceStart && raceStart <= tradingEnd && tradingEnd <= raceEnd)) {
    throw new Error("invalid Blitz round timing: expected safe integers tradingStart < raceStart <= tradingEnd <= raceEnd");
  }
  return { tradingStart, raceStart, tradingEnd, raceEnd };
}

export function blitzSchedule(round: BlitzTiming, probes: PriceProbe[]) {
  const { tradingStart, tradingEnd, raceEnd } = blitzTiming(round);
  const prices = new Map(probes.map(p => [p.t, p.price]));
  function read(t: number) {
    const price = prices.get(t);
    if (typeof price !== "bigint" || price <= 0n) throw new Error(`missing or non-positive Blitz price at ${t}`);
    return price;
  }
  const basePrice = read(tradingStart);
  // A round that already opens above the price just before it has no base-price window we can trust.
  if (read(tradingStart - 1) !== basePrice) throw new Error("Blitz price at trading open differs from the second before; cannot identify the base price");
  let baseEnd = tradingEnd;
  const steps: PriceProbe[] = [];
  for (let t = tradingStart; t < tradingEnd; t++) {
    const price = read(t);
    if (baseEnd === tradingEnd) {
      if (price < basePrice) throw new Error("Blitz price fell before the first premium");
      if (price > basePrice) baseEnd = t;
    }
    if (steps.at(-1)?.price !== price) steps.push({ t, price });
  }
  // The curve's price table ends at raceEnd (reading raceEnd itself reverts), so check its last second.
  const raceEndPrice = read(raceEnd - 1);
  if (raceEndPrice <= basePrice) throw new Error("Blitz price did not rise by the end of the race; BSC_RPC may have ignored the time override");
  return { basePrice, baseEnd, steps, raceEndPrice };
}

export function blitzWindow(round: BlitzTiming, baseEnd: number) {
  const { tradingStart, raceStart, tradingEnd, raceEnd } = blitzTiming(round);
  if (!Number.isSafeInteger(baseEnd) || baseEnd <= tradingStart || baseEnd > tradingEnd)
    throw new Error("invalid Blitz base-price cutoff");
  // Sending starts at tradingStart: a simulation on a block from before the round fails, and a passing one
  // proves the chain has opened, so the signed mint may follow at once. Keep a second for inclusion at close.
  const entryStart = tradingStart;
  const entryEnd = baseEnd - 1;
  return { baseStart: tradingStart, baseEnd, raceStart, tradingEnd, raceEnd, hasLive: raceStart < tradingEnd,
    entryStart, entryEnd, usable: entryStart < entryEnd };
}

export const ENTRY_LEAD_SECONDS = 8;
export const QUOTE_LEAD_SECONDS = 60;

export function selectBlitzRound<T extends { roundId: string | number; tradingStart: number }>(
  rounds: readonly T[], id: string | undefined, quote: boolean, now: number,
): T | undefined {
  if (id !== undefined) {
    const matches = rounds.filter(r => String(r.roundId) === id);
    if (matches.length > 1) {
      throw new Error(`Blitz round ${id} appears more than once in the 42 API; refusing to guess which one`);
    }
    return matches[0];
  }
  return rounds.find(r => quote ? r.tradingStart >= now + QUOTE_LEAD_SECONDS : r.tradingStart > now + ENTRY_LEAD_SECONDS);
}


function money(value: string, key = "--stake") {
  // Reject rounding, including a confirmation that differs by less than one wei.
  if (!/^(?:\d+|\d*\.\d{1,18}0*)$/.test(value)) throw new Error(`${key} requires a decimal ${key === "--min-bnb" ? "BNB" : "USDT"} amount`);
  const amount = parseUnits(value, 18);
  if (amount <= 0n || amount > maxUint256) throw new Error(`Invalid ${key}`);
  return amount;
}

type PickPlan = { kind: "explicit"; picks: { token: bigint; stake: bigint }[]; cost: bigint }
  | { kind: "all" | "random"; count: number; stake: bigint; cost: bigint };

export function parsePicks(raw: string, defaultStake?: string, stakeLabel = "--stake"): PickPlan {
  const fallback = defaultStake === undefined ? undefined : money(defaultStake, stakeLabel);
  function required() {
    if (fallback === undefined) throw new Error("--stake required for picks without a stake");
    return fallback;
  }
  if (raw === "all" || raw === "random" || /^random:\d+$/.test(raw)) {
    const count = raw.includes(":") ? Number(raw.slice(7)) : 1;
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid random count");
    const stake = required();
    // For all this is a lower bound until the outcome list is known.
    return { kind: raw === "all" ? "all" : "random", count, stake, cost: stake * BigInt(count) };
  }
  const seen = new Set<bigint>();
  const picks = raw.split(",").map(part => {
    const [id, amount, extra] = part.split(":");
    const token = parseTokenId(id);
    if (extra !== undefined || token > maxUint256 || seen.has(token)) throw new Error("Invalid or duplicate tokenId");
    seen.add(token);
    return { token, stake: amount === undefined ? required() : money(amount, `stake for tokenId ${token}`) };
  });
  return { kind: "explicit", picks, cost: picks.reduce((sum, p) => sum + p.stake, 0n) };
}

export function selectLegs(plan: PickPlan, outcomes: { tokenId: string; name: string }[]) {
  const names = new Map<bigint, string>();
  for (const o of outcomes) {
    const token = parseTokenId(o.tokenId);
    if (token > maxUint256 || names.has(token)) throw new Error("invalid tokenId");
    names.set(token, safeText(o.name));
  }
  if (!names.size) throw new Error("no outcomes");
  let picks;
  if (plan.kind === "explicit") {
    picks = plan.picks;
  } else {
    const options = [...names.keys()];
    if (plan.count > options.length) throw new Error("random count exceeds outcomes");
    const tokens = plan.kind === "all" ? options :
      Array.from({ length: plan.count }, () => options.splice(randomInt(options.length), 1)[0]!);
    picks = tokens.map(token => ({ token, stake: plan.stake }));
  }
  const legs = picks.map(({ token, stake }) => {
    if (!names.has(token)) throw new Error(`tokenId absent: ${token}`);
    return { token, stake, name: names.get(token)! };
  });
  return { legs, cost: legs.reduce((sum, leg) => sum + leg.stake, 0n) };
}
