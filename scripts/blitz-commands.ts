// Blitz (Token Race in the 42 app): quote and enter one round with the local key, then claim.
// The CLI wiring (RPC, signing) lives in trade.ts; everything here goes through `deps` so it can be tested offline.
import { formatUnits, getAddress, isAddress, type Address, type Hex } from "viem";
import { minimumOut } from "./lib/trade-core.ts";
import { safeText } from "./lib/safe.ts";
import {
  BLITZ_SLIPPAGE_BIPS, ENTRY_LEAD_SECONDS, blitzSchedule, blitzTiming, blitzWindow, parsePicks, selectBlitzRound,
  selectLegs, type BlitzTiming, type PriceProbe,
} from "./lib/blitz.ts";

const fmt = (v: bigint) => formatUnits(v, 18);
const ROUND_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const POLL_MS = 150;
const SIGN_LEAD_SECONDS = 5;
const MAX_LEAD_SECONDS = 600;
const SLIPPAGE = `${Number(BLITZ_SLIPPAGE_BIPS) / 100}%`;

export type Round = BlitzTiming & { roundId: string | number; marketAddress: string; symbols?: unknown };
export type MintQuote = { otOut: bigint; fee: bigint; dataGuess: Hex };
export type Leg = { token: bigint; stake: bigint; name: string };

export type BlitzDeps = {
  now: () => number; // ms
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
  upcomingRounds: () => Promise<Round[]>;
  marketOutcomes: (market: Address) => Promise<{ outcomes: { tokenId: string; name: string }[] }>;
  priceSchedule: (market: Address, token: bigint, round: BlitzTiming) => Promise<PriceProbe[]>;
  readVersion: (market: Address) => Promise<number | bigint>;
  usdtAllowance: () => Promise<bigint>;
  usdtBalance: () => Promise<bigint>;
  quoteMint: (market: Address, token: bigint, stake: bigint) => Promise<MintQuote>;
  mintCalldata: (market: Address, legs: (Leg & { minOut: bigint; dataGuess: Hex })[]) => Hex;
  approve: (amount: bigint) => Promise<void>;
  // Gas used by the mint simulated at the given block time; throws if it would fail then.
  mintGasAt: (data: Hex, time: number) => Promise<bigint>;
  signMint: (data: Hex, gas: bigint) => Promise<Hex>;
  // Does the mint succeed on the latest block? false while the chain has not reached the round's open.
  mintOpen: (data: Hex) => Promise<boolean>;
  sendRaw: (raw: Hex) => Promise<Hex>;
  receipt: (hash: Hex) => Promise<"success" | "reverted">;
  holding: (market: Address, token: bigint) => Promise<bigint>;
  isFinalised: (market: Address) => Promise<boolean>;
  simulateClaim: (market: Address, tokens: bigint[], amounts: bigint[]) => Promise<bigint>;
  claim: (market: Address, tokens: bigint[], amounts: bigint[]) => Promise<Hex>;
  onInterrupt: (handler: () => void) => () => void;
};

const utc = (seconds: number) => new Date((seconds % 86400) * 1000).toISOString().slice(11, 19);

function address(raw: unknown, what: string): Address {
  if (typeof raw !== "string" || !isAddress(raw)) throw new Error(`invalid ${what} address`);
  return getAddress(raw);
}

async function priceClock(d: BlitzDeps, market: Address, tokens: bigint[], round: Round) {
  // Bound RPC work from untrusted API timestamps.
  if (round.tradingEnd - round.tradingStart > 60) throw new Error("Blitz trading interval exceeds probe limit (60 s)");
  if (round.raceEnd - round.tradingStart > 600) throw new Error("Blitz round lasts over 10 minutes; refusing untrusted timing");
  const results = await Promise.allSettled(tokens.map(token => d.priceSchedule(market, token, round)));
  if (results.some(r => r.status === "rejected"))
    throw new Error(`could not read Blitz round ${safeText(String(round.roundId), 40)}'s price clock from BSC_RPC (it must support eth_call block overrides); nothing was sent`);
  let baseEnd = round.tradingEnd;
  const schedules = tokens.map((token, i) => {
    const s = blitzSchedule(round, (results[i] as PromiseFulfilledResult<PriceProbe[]>).value);
    baseEnd = Math.min(baseEnd, s.baseEnd);
    return { token, steps: s.steps, raceEndPrice: s.raceEndPrice };
  });
  return { ...blitzWindow(round, baseEnd), schedules };
}

export async function blitzRounds(d: BlitzDeps) {
  const nowS = Math.floor(d.now() / 1000);
  for (const r of (await d.upcomingRounds()).slice(0, 5)) {
    let timing;
    try { timing = blitzTiming(r); } catch { continue; }
    const { tradingStart, raceStart, tradingEnd, raceEnd } = timing;
    let market = "?", clock = "clock unavailable";
    try {
      const m = address(r.marketAddress, "market");
      market = m;
      const { outcomes } = await d.marketOutcomes(m);
      const { baseEnd } = await priceClock(d, m, [BigInt(outcomes[0]!.tokenId)], r);
      clock = `base ${utc(tradingStart)}-${utc(baseEnd)}`;
    } catch { /* Still show the API phases. */ }
    const symbols = Array.isArray(r.symbols) ? r.symbols.map(x => safeText(x)).join(" / ") : "?";
    const live = raceStart < tradingEnd ? `  buying closes ${utc(tradingEnd)}` : "";
    d.log(`round ${safeText(String(r.roundId), 40)}  ${market}  ${clock}  race starts ${utc(raceStart)}${live}  race ends ${utc(raceEnd)} UTC (in ${tradingStart - nowS}s)  ${symbols}`);
  }
}

export const BLITZ_USAGE = "usage: blitz rounds | blitz <picks> <usdt per pick> [--round <roundId> --market <address>] (--quote | --yes)\n" +
  "  picks: tokenIds (1,4), tokenId:stake pairs (1:0.5,4:0.2), all, random or random:<n>\n" +
  "  --quote prints the quote and the exact --yes command; sends nothing.\n" +
  "  --yes needs --round and --market as --quote printed them. It sends the mint at the base price without asking\n" +
  "  (a Blitz base-price window lasts seconds), then claims if a pick wins.";

export async function blitz(argv: readonly string[], d: BlitzDeps): Promise<void> {
  if (argv[0] === "rounds" && argv.length === 1) return blitzRounds(d);
  const [pickRaw, usdtStr] = argv;
  const yes = argv.includes("--yes"), quote = argv.includes("--quote");
  if (!pickRaw || !usdtStr || pickRaw.startsWith("--") || usdtStr.startsWith("--") || yes === quote) throw new Error(BLITZ_USAGE);
  const known = new Set(["--yes", "--quote", "--round", "--market"]);
  for (const [i, a] of argv.entries()) {
    if (i < 2 || ["--round", "--market"].includes(argv[i - 1]!)) continue;
    if (!known.has(a)) throw new Error(`unknown argument ${safeText(a, 40)}\n${BLITZ_USAGE}`);
  }
  const flagValue = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    if (i !== argv.lastIndexOf(flag) || !argv[i + 1] || argv[i + 1]!.startsWith("--")) throw new Error(`specify ${flag} once, with a value`);
    return argv[i + 1]!;
  };
  const id = flagValue("--round"), marketRaw = flagValue("--market");
  if (id !== undefined && !ROUND_ID.test(id)) throw new Error("invalid round ID");
  // Round IDs restart daily, so --yes must also pin the market the user was quoted.
  if (yes && (!id || !marketRaw)) throw new Error("--yes requires --round and --market; run the command exactly as --quote printed it");
  if (marketRaw && !id) throw new Error("--market goes with --round");
  const pinned = marketRaw === undefined ? undefined : address(marketRaw, "market");
  const plan = parsePicks(pickRaw, usdtStr, "<usdt>");

  const nowS = () => Math.floor(d.now() / 1000);
  const round = selectBlitzRound(await d.upcomingRounds(), id, quote, nowS());
  if (!round) throw new Error(id === undefined ? "no upcoming Blitz round" : `Blitz round ${id} not found or already started`);
  const market = address(round.marketAddress, "market");
  if (pinned && market !== pinned)
    throw new Error(`Blitz round ${id} is market ${market}, not the given ${pinned}; nothing was sent. Quote again`);
  const { tradingStart, tradingEnd, raceEnd } = blitzTiming(round);
  if (!(tradingStart > nowS() + ENTRY_LEAD_SECONDS)) throw new Error(`Blitz round needs more than ${ENTRY_LEAD_SECONDS} seconds before trading starts`);
  const roundId = String(round.roundId);
  if (!ROUND_ID.test(roundId)) throw new Error("invalid Blitz round ID");
  const version = await d.readVersion(market);
  if (version !== 2 && version !== 2n) throw new Error(`${market} has unsupported market version ${version} (only V2 is supported)`);

  const { outcomes } = await d.marketOutcomes(market);
  const { legs, cost } = selectLegs(plan, outcomes);
  const quoted = await Promise.all(legs.map(async leg => {
    const q = await d.quoteMint(market, leg.token, leg.stake);
    const minOut = minimumOut(q.otOut, BLITZ_SLIPPAGE_BIPS);
    if (q.otOut <= 0n || minOut <= 0n) throw new Error(`quote too small for tokenId ${leg.token}`);
    return { ...leg, ...q, minOut };
  }));
  const data = d.mintCalldata(market, quoted);
  const clock = await priceClock(d, market, legs.map(l => l.token), round);
  if (!clock.usable) throw new Error("no base-price window");
  for (const q of quoted)
    d.log(`Round ${safeText(roundId, 40)} (${market}): ${q.token}=${q.name}, ${fmt(q.stake)} USDT -> ~${fmt(q.otOut)} OT (min ${fmt(q.minOut)}, ${SLIPPAGE} slippage), fee ${fmt(q.fee)} USDT`);
  if (legs.length > 1 && legs.length === outcomes.length)
    d.log("Picks cover every outcome: this seeds the round. One pick must win, but fees and later buyers decide whether the payout beats the cost.");
  for (const s of clock.schedules) {
    const steps = s.steps.map(p => `${fmt(p.price)} from +${p.t - tradingStart}s`).join(", ");
    d.log(`  Price clock (on-chain) token ${s.token} (USDT/token): ${steps}. At race end: ${fmt(s.raceEndPrice)}.`);
  }
  d.log(`  Round cost ${fmt(cost)} USDT, locked until settlement. Base price for ${clock.baseEnd - tradingStart}s from ${utc(tradingStart)} UTC (in ${tradingStart - nowS()}s). Buying closes +${tradingEnd - tradingStart}s. Sending stops at +${clock.entryEnd - tradingStart}s.`);

  const [allowance, balance] = await Promise.all([d.usdtAllowance(), d.usdtBalance()]);
  if (quote) {
    const picks = legs.map(l => `${l.token}:${fmt(l.stake)}`).join(",");
    d.log(`bun scripts/trade.ts blitz ${picks} ${fmt(cost)} --round ${roundId} --market ${market} --yes`);
    d.log(`Run it before trading starts in ${tradingStart - nowS()}s (${ENTRY_LEAD_SECONDS}s cutoff). Nothing was sent.`);
    if (balance < cost) d.log(`  WARNING: USDT balance ${fmt(balance)} is below the round cost ${fmt(cost)}. --yes will refuse.`);
    if (allowance < cost) d.log(`  Note: --yes first approves the Router for exactly ${fmt(cost)} USDT (current allowance ${fmt(allowance)}).`);
    return;
  }

  if (balance < cost) throw new Error(`USDT balance ${fmt(balance)} below round cost ${fmt(cost)}; nothing was sent`);
  if (tradingStart > nowS() + MAX_LEAD_SECONDS)
    throw new Error(`Blitz round ${roundId} opens more than ${MAX_LEAD_SECONDS / 60} minutes from now; quote a closer round. Nothing was sent`);

  const recovery = `When the round is finalised, claim with: bun scripts/trade.ts claim ${market}`;
  let stopped = false, hash: Hex | undefined;
  // Registered before anything is sent, so Ctrl-C at any point says what was and wasn't sent.
  const release = d.onInterrupt(() => { stopped = true; });
  try {
    if (allowance < cost) await d.approve(cost);
    // Sign close to the open, so the nonce and gas price are fresh.
    await d.sleep(Math.max(0, (tradingStart - SIGN_LEAD_SECONDS) * 1000 - d.now()));
    if (stopped) { d.log("Stopped before the round opened. No mint was sent."); return; }
    // Check the mint against the round's open and size its gas, then sign it ahead of time.
    const gas = await d.mintGasAt(data, tradingStart + 1).catch(error => {
      throw new Error(`the mint fails in a simulation at the round's open (${safeText(String(error), 200)}); no mint was sent`);
    });
    const raw = await d.signMint(data, gas * 13n / 10n + 50_000n);
    const before = await Promise.all(legs.map(l => d.holding(market, l.token)));
    if (nowS() >= clock.entryStart) throw new Error("setup ran past the round's open; no mint was sent");

    const startMs = tradingStart * 1000;
    await d.sleep(Math.max(0, startMs - d.now()));
    let broadcastMs = 0, checks = 0;
    while (!stopped && d.now() < clock.entryEnd * 1000) {
      checks++;
      if (await d.mintOpen(data).catch(() => false)) {
        // Never resend: once broadcast, the transaction may still land.
        hash = await d.sendRaw(raw);
        broadcastMs = d.now() - startMs;
        break;
      }
      await d.sleep(POLL_MS);
    }
    if (!hash) {
      d.log(stopped ? "Stopped. No mint was sent."
        : `  Missed the base-price window (${checks} checks, the chain had not opened the round in time). No mint was sent.`);
      return;
    }
    d.log(`  Broadcast at +${(broadcastMs / 1000).toFixed(1)}s after ${checks} check(s): ${hash}`);
    const status = await d.receipt(hash);
    if (status !== "success") {
      d.log(`  mint: reverted (late, or the price moved past the ${SLIPPAGE} floor). Only gas was spent. https://bscscan.com/tx/${hash}`);
      return;
    }
    d.log(`  mint: success https://bscscan.com/tx/${hash}`);
    // Claim only what this mint added, so tokens the wallet already held are left alone.
    const after = await Promise.all(legs.map(l => d.holding(market, l.token)));
    const minted = legs.map((l, i) => ({ token: l.token, amount: after[i]! - before[i]! })).filter(m => m.amount > 0n);

    const deadline = raceEnd + 300;
    d.log(`  Waiting for the race to end at ${utc(raceEnd)} UTC and settle...`);
    while (!stopped && nowS() < deadline) {
      if (nowS() >= raceEnd && await d.isFinalised(market).catch(() => false)) break;
      await d.sleep(4000);
    }
    if (stopped) { d.log(`Stopped before claiming; your stake stays in the round.\n${recovery}`); return; }
    if (!(await d.isFinalised(market).catch(() => false))) { d.log(`  Round not finalised after 5 minutes.\n  ${recovery}`); return; }
    // market.claim pays whatever these tokens won under 42's rules, including a split on a tie; losers pay 0.
    const tokens = minted.map(m => m.token), amounts = minted.map(m => m.amount);
    if (!tokens.length) { d.log(`  Could not measure the minted tokens.\n  ${recovery}`); return; }
    const payout = await d.simulateClaim(market, tokens, amounts).catch(() => null);
    if (payout === null) { d.log(`  Could not simulate the claim.\n  ${recovery}`); return; }
    if (payout === 0n) { d.log(`  No winning pick. Round net -${fmt(cost)} USDT.`); return; }
    const claimHash = await d.claim(market, tokens, amounts);
    if (await d.receipt(claimHash) !== "success") { d.log(`  claim: reverted https://bscscan.com/tx/${claimHash}\n  ${recovery}`); return; }
    const net = payout - cost;
    d.log(`  claim: success https://bscscan.com/tx/${claimHash}`);
    d.log(`  Claimed ${fmt(payout)} USDT. Round net ${net < 0n ? "-" + fmt(-net) : fmt(net)} USDT (excludes gas).`);
  } catch (error) {
    // After a broadcast, never leave the user without the hash and the way to claim.
    if (hash) d.log(`  Error after the mint was broadcast (${hash}): ${safeText(String(error), 300)}\n  ${recovery}`);
    throw error;
  } finally {
    release();
  }
}
