import { expect, mock, test } from "bun:test";
import type { Hex } from "viem";
import { blitz, type BlitzDeps, type Round } from "./blitz-commands.ts";
import { blitzSchedule, parsePicks, selectLegs, type BlitzTiming } from "./lib/blitz.ts";
import { probes } from "./blitz-probes.fixture.ts";

const unit = 10n ** 18n;
const market = "0x2222222222222222222222222222222222222222";
const other = "0x3333333333333333333333333333333333333333";
const START = 1_000_000;
const round: Round = { roundId: 7, marketAddress: market, tradingStart: START, raceStart: START + 7, tradingEnd: START + 12, raceEnd: START + 42 };

function fakes(over: Partial<BlitzDeps> = {}, openAt = START + 1.2) {
  let time = (START - 30) * 1000;
  const lines: string[] = [];
  const holdings = new Map<bigint, bigint>();
  const d = {
    now: () => time,
    sleep: mock(async (ms: number) => { time += ms; }),
    log: (l: string) => { lines.push(l); },
    upcomingRounds: async () => [round, { ...round, roundId: 8, marketAddress: other, tradingStart: START + 47, raceStart: START + 54, tradingEnd: START + 59, raceEnd: START + 89 }],
    marketOutcomes: async () => ({ outcomes: [{ tokenId: "1", name: "BTC" }, { tokenId: "2", name: "ETH" }, { tokenId: "4", name: "SOL" }] }),
    priceSchedule: async (_m: unknown, _t: unknown, r: BlitzTiming) => probes(r, 5),
    readVersion: async () => 2n,
    usdtAllowance: async () => unit,
    usdtBalance: async () => 10n * unit,
    quoteMint: async (_m: unknown, _t: bigint, stake: bigint) => ({ otOut: stake * 10n, fee: stake / 100n, dataGuess: "0x" as Hex }),
    mintCalldata: () => "0xabcd" as Hex,
    approve: mock(async () => {}),
    mintGasAt: mock(async () => 200_000n),
    signMint: mock(async () => "0xsigned" as Hex),
    mintOpen: mock(async () => time / 1000 >= openAt),
    sendRaw: mock(async () => { for (const t of [1n, 4n]) holdings.set(t, (holdings.get(t) ?? 0n) + 3n * unit); return "0xhash" as Hex; }),
    receipt: mock(async () => "success" as const),
    holding: async (_m: unknown, t: bigint) => holdings.get(t) ?? 0n,
    isFinalised: async () => time / 1000 >= START + 50,
    simulateClaim: mock(async () => 2n * unit),
    claim: mock(async () => "0xclaim" as Hex),
    onInterrupt: () => () => {},
    ...over,
  } satisfies BlitzDeps;
  return { d, lines, output: () => lines.join("\n") };
}

test("--yes needs --round and --market, and a pinned market must match the round", async () => {
  const { d } = fakes();
  await expect(blitz(["1", "1", "--yes"], d)).rejects.toThrow("--yes requires --round and --market");
  await expect(blitz(["1", "1", "--round", "7", "--yes"], d)).rejects.toThrow("--yes requires --round and --market");
  await expect(blitz(["1", "1", "--round", "7", "--market", other, "--yes"], d)).rejects.toThrow(`is market`);
  await expect(blitz(["1", "1", "--quote", "--yes"], d)).rejects.toThrow("usage");
  await expect(blitz(["1", "1", "--quote", "--fast"], d)).rejects.toThrow("unknown argument");
  expect(d.sendRaw).not.toHaveBeenCalled();
});

test("--quote prints the clock and the exact --yes command and sends nothing", async () => {
  const { d, output } = fakes({ usdtAllowance: async () => 0n, usdtBalance: async () => 0n });
  await blitz(["1:0.5,4:0.25", "1", "--round", "7", "--quote"], d);
  expect(output()).toContain(`bun scripts/trade.ts blitz 1:0.5,4:0.25 0.75 --round 7 --market ${market} --yes`);
  expect(output()).toContain("0.1 from +0s, 0.152 from +5s");
  expect(output()).toContain("Sending stops at +4s");
  expect(output()).toContain("WARNING: USDT balance 0 is below the round cost 0.75");
  expect(output()).toContain("approves the Router for exactly 0.75 USDT");
  for (const f of [d.approve, d.signMint, d.sendRaw, d.claim]) expect(f).not.toHaveBeenCalled();
});

test("--yes signs ahead, sends once the chain opens the round, and claims only what it minted", async () => {
  const { d, output } = fakes({ usdtAllowance: async () => 0n });
  await blitz(["1:1,4:2", "1", "--round", "7", "--market", market, "--yes"], d);
  expect(d.approve).toHaveBeenCalledWith(3n * unit);
  expect(d.mintGasAt).toHaveBeenCalledWith("0xabcd", START + 1);
  expect(d.signMint).toHaveBeenCalledWith("0xabcd", 200_000n * 13n / 10n + 50_000n);
  expect(d.sendRaw).toHaveBeenCalledTimes(1);
  expect(output()).toMatch(/Broadcast at \+1\.[2-4]s/);
  expect(d.claim).toHaveBeenCalledWith(market, [1n, 4n], [3n * unit, 3n * unit]);
  expect(output()).toContain("Claimed 2 USDT. Round net -1 USDT");
});

test("a round the chain never opens in time sends nothing", async () => {
  const { d, output } = fakes({}, START + 10);
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d);
  expect(d.sendRaw).not.toHaveBeenCalled();
  expect(output()).toContain("Missed the base-price window");
});

test("a losing round is not claimed, and a reverted mint stops", async () => {
  const lost = fakes({ simulateClaim: mock(async () => 0n) });
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], lost.d);
  expect(lost.d.claim).not.toHaveBeenCalled();
  expect(lost.output()).toContain("No winning pick. Round net -1 USDT");
  const reverted = fakes({ receipt: mock(async () => "reverted" as const) });
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], reverted.d);
  expect(reverted.output()).toContain("Only gas was spent");
  expect(reverted.d.claim).not.toHaveBeenCalled();
});

test("Ctrl-C after the mint stops before claiming and prints the claim command", async () => {
  let interrupt = () => {};
  const { d, output } = fakes({ onInterrupt: h => { interrupt = h; return () => {}; } });
  d.isFinalised = async () => { interrupt(); return false; };
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d);
  expect(d.claim).not.toHaveBeenCalled();
  expect(output()).toContain(`claim with: bun scripts/trade.ts claim ${market}`);
});

test("a mint that fails at the open is never signed", async () => {
  const { d } = fakes({ mintGasAt: mock(async () => { throw new Error("MarketNotStarted"); }) });
  await expect(blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d)).rejects.toThrow("fails in a simulation at the round's open");
  expect(d.signMint).not.toHaveBeenCalled();
});

test("picks and the price clock", () => {
  const outcomes = [{ tokenId: "1", name: "A" }, { tokenId: "2", name: "B" }];
  expect(selectLegs(parsePicks("all", "0.5", "<usdt>"), outcomes).cost).toBe(unit);
  expect(() => parsePicks("1,1", "1", "<usdt>")).toThrow("duplicate");
  expect(() => selectLegs(parsePicks("9", "1", "<usdt>"), outcomes)).toThrow("tokenId absent");
  expect(blitzSchedule(round, probes(round, 5)).baseEnd).toBe(START + 5);
  expect(() => blitzSchedule(round, probes(round, 0))).toThrow();
});

test("Ctrl-C before the round opens sends no mint", async () => {
  let interrupt = () => {};
  const { d, output } = fakes({ onInterrupt: h => { interrupt = h; return () => {}; } });
  const sleep = d.sleep;
  d.sleep = mock(async (ms: number) => { interrupt(); await sleep(ms); });
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d);
  expect(d.sendRaw).not.toHaveBeenCalled();
  expect(d.signMint).not.toHaveBeenCalled();
  expect(output()).toContain("No mint was sent");
});

test("an error after the broadcast still prints the hash and the claim command", async () => {
  const { d, output } = fakes({ receipt: mock(async () => { throw new Error("RPC timeout"); }) });
  await expect(blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d)).rejects.toThrow("RPC timeout");
  expect(output()).toContain("Error after the mint was broadcast (0xhash)");
  expect(output()).toContain(`claim with: bun scripts/trade.ts claim ${market}`);
});

test("--yes refuses a round more than 10 minutes away, and signs only shortly before the open", async () => {
  const far = fakes();
  far.d.now = () => (START - 700) * 1000;
  await expect(blitz(["1", "1", "--round", "7", "--market", market, "--yes"], far.d)).rejects.toThrow("more than 10 minutes");
  const { d } = fakes();
  let signedAt = 0;
  d.signMint = mock(async () => { signedAt = d.now() / 1000; return "0xsigned" as Hex; });
  await blitz(["1", "1", "--round", "7", "--market", market, "--yes"], d);
  expect(signedAt).toBeGreaterThanOrEqual(START - 5);
  expect(signedAt).toBeLessThan(START);
});
