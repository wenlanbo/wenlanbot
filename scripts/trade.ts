#!/usr/bin/env bun
import {
  decodeFunctionResult,
  numberToHex,
  parseUnits,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  isAddress,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";
import {
  bebeAbi,
  factoryAbi,
  lensV2Abi,
  marketAbi,
  routerV2Abi,
} from "../references/abis.ts";

import { decimal, parseTokenId, safeLines, safeText } from "./lib/safe.ts";
import {
  approvalAmount, minimumOut, parseAmount, parseSlippage, planClaims, requireV2, sellAmount,
} from "./lib/trade-core.ts";
import { discoverClaims, fetchJson, markets, positions } from "./market-commands.ts";
import { positionLines } from "./lib/api.ts";
import { buyCalldata, parsePicks } from "./lib/multi-buy.ts";
import { acceptTerms, needsTerms, readTerms, termsAccepted, TERMS_NOTICE, TERMS_REFUSAL, TERMS_URL } from "./lib/terms.ts";
import {
  EXIT_COST_WARN_BPS, exitCostBps, exitCostGate, exitPercent, parseRoundTrip, roundTripRequest, sellExitCostBps,
} from "./lib/exit-cost.ts";
import { blitz, BLITZ_USAGE, type BlitzDeps, type Round } from "./blitz-commands.ts";

// === CONFIG ===
function required(name: string, value: string | undefined): string {
  if (!value || value.length === 0)
    throw new Error(`ERROR: set ${name} env var`);
  return value;
}

// === ADDRESSES (BSC Mainnet Production) ===
const ROUTER: Address = getAddress(
  "0x888888886619275d33c00D3BC62DF94D700DCD42",
);
const LENS: Address = getAddress("0x4AAd5A856941FB64df10362024e3Ece24023d4d1"); // note: lens can be redeployed but the contract itself is immutable, if preferred you can use older versions or deploy one yourself
const USDT: Address = getAddress("0x55d398326f99059fF775485246999027B3197955");
const BEBE: Address = getAddress("0x00000000BEBEDB7C30ee418158e26E31a5A8f3E2");
const BEBE_MODE_SINGLE_BATCH: Hex =
  "0x0100000000000000000000000000000000000000000000000000000000000000";

// === CLIENTS ===
function loadConfig() {
  const RPC = process.env.BSC_RPC ?? "https://bsc-dataseed.bnbchain.org";
  const PK_RAW = required("BSC_PRIVATE_KEY", process.env.BSC_PRIVATE_KEY);
  if (!/^0x[0-9a-fA-F]{64}$/.test(PK_RAW)) {
    throw new Error("BSC_PRIVATE_KEY must be 0x + 64 hex chars");
  }
  const PRIVATE_KEY: Hex = PK_RAW as Hex;
  const account = privateKeyToAccount(PRIVATE_KEY);
  const WALLET: Address = account.address;
  const publicClient = createPublicClient({ chain: bsc, transport: http(RPC) });
  const walletClient = createWalletClient({
    account,
    chain: bsc,
    transport: http(RPC),
  });

  const integratorAddress: Address = getAddress(
    process.env.INTEGRATOR_ADDRESS || zeroAddress,
  );
  const integratorBpsRaw = process.env.INTEGRATOR_FEE_BPS || "0";
  if (!/^\d+$/.test(integratorBpsRaw)) {
    throw new Error("INTEGRATOR_FEE_BPS must be a non-negative integer");
  }
  const integratorFeeBps = BigInt(integratorBpsRaw);
  if (integratorAddress === zeroAddress && integratorFeeBps > 0n) {
    throw new Error(
      "INTEGRATOR_FEE_BPS > 0 requires INTEGRATOR_ADDRESS to be set",
    );
  }

  return {
    account,
    WALLET,
    publicClient,
    walletClient,
    integratorAddress,
    integratorFeeBps,
  };
}

type GlobalConfig = ReturnType<typeof loadConfig>;
let account!: GlobalConfig["account"];
let WALLET!: GlobalConfig["WALLET"];
let publicClient!: GlobalConfig["publicClient"];
let walletClient!: GlobalConfig["walletClient"];
let integratorAddress!: GlobalConfig["integratorAddress"];
let integratorFeeBps!: GlobalConfig["integratorFeeBps"];
let acceptExitCost = false;

// === GUESS ENCODING (mirrors 42 frontend) ===
const DEFAULT_MAX_ITER = 50n;

function smartEps(collateralAmount: number): bigint {
  if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
    throw new Error("collateralAmount must be finite and positive");
  }
  if (collateralAmount < 5) return 200000000000000000n; // 20% for tiny trades
  if (collateralAmount <= 3000) return 1000000000000000n; // 0.1% normal
  return BigInt(Math.floor((1 / collateralAmount) * 1e18)); // proportional for large
}

function encodeDataGuess(guess: bigint, maxIter: bigint, eps: bigint): Hex {
  if (eps <= 0n) throw new Error("eps must be > 0");
  return encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [guess, maxIter, eps],
  );
}

// === HELPERS ===
function checkMarket(market: Address) {
  return requireV2(market, address => publicClient.readContract({
    address: ROUTER,
    abi: routerV2Abi,
    functionName: "isMarketVersion",
    args: [address],
  }));
}

async function readUserStates(markets: readonly Address[], user: Address) {
  if (markets.length === 0) throw new Error("markets must be non-empty");
  const contracts = markets.map(
    (m) =>
      ({
        address: LENS,
        abi: lensV2Abi,
        functionName: "getUserState",
        args: [m, user],
      }) as const,
  );
  return publicClient.multicall({ contracts, allowFailure: false });
}

async function ensureERC20Approval(
  spender: Address,
  amount: bigint,
): Promise<void> {
  const current = await publicClient.readContract({
    address: USDT,
    abi: erc20Abi,
    functionName: "allowance",
    args: [WALLET, spender],
  });
  const approval = approvalAmount(current, amount);
  if (approval) {
    console.log(`  Approving ${formatUnits(approval, 18)} USDT for ${spender.slice(0, 10)}...`);
    const hash = await walletClient.writeContract({
      address: USDT,
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, approval],
      account,
      chain: bsc,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
    console.log("  Approved!");
  }
}

async function ensureERC6909Approval(
  market: Address,
  tokenId: bigint,
  amount: bigint,
): Promise<void> {
  const current = await publicClient.readContract({
    address: market,
    abi: marketAbi,
    functionName: "allowance",
    args: [WALLET, ROUTER, tokenId],
  });
  const approval = approvalAmount(current, amount);
  if (approval) {
    console.log(`  Approving ${formatUnits(approval, 18)} OT for tokenId ${tokenId} for Router...`);
    const hash = await walletClient.writeContract({
      address: market,
      abi: marketAbi,
      functionName: "approve",
      args: [ROUTER, tokenId, approval],
      account,
      chain: bsc,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
    console.log("  Approved!");
  }
}

// === SIMULATION via Lens ===
async function simulateBuy(
  market: Address,
  tokenId: bigint,
  amountWei: bigint,
) {
  const notional = decimal(formatUnits(amountWei, 18));
  const dataGuess = encodeDataGuess(0n, 100n, smartEps(notional));

  const { result } = await publicClient.simulateContract({
    address: LENS,
    abi: lensV2Abi,
    functionName: "simulateMint",
    args: [
      market,
      tokenId,
      amountWei,
      true,
      "0x",
      dataGuess,
      integratorFeeBps,
    ],
  });
  const [pre, post, quote] = result;
  return {
    priceBefore: pre.price,
    priceAfter: post.price,
    otToUser: quote.otToUser,
    costFromUser: quote.collateralFromUser,
    feeToTreasury: quote.collateralToTreasury,
  };
}

async function simulateSell(
  market: Address,
  tokenId: bigint,
  otAmountWei: bigint,
) {
  if (otAmountWei <= 0n) throw new Error("otAmountWei must be > 0");

  const { result } = await publicClient.simulateContract({
    address: LENS,
    abi: lensV2Abi,
    functionName: "simulateRedeem",
    args: [
      market,
      tokenId,
      otAmountWei,
      true,
      "0x",
      "0x",
      integratorFeeBps,
    ],
  });
  const [pre, post, quote] = result;
  return {
    priceBefore: pre.price,
    priceAfter: post.price,
    collateralToUser: quote.collateralToUser,
    feeToTreasury: quote.collateralToTreasury,
  };
}

// === ACTION: BUY ===
// What the buy returns if sold straight back, from one eth_simulateV1 of approve + buy + sell from this wallet.
async function roundTripExitCost(market: Address, cost: bigint, data: Hex, quotes: { tokenId: bigint; otOut: bigint }[]) {
  try {
    const request = roundTripRequest(market, WALLET, cost, data, quotes, integratorAddress, integratorFeeBps);
    const result = await publicClient.request(request as never);
    const trip = parseRoundTrip(result as never, WALLET);
    return trip ? { bps: exitCostBps(trip.cost, trip.back), back: trip.back } : null;
  } catch {
    return null;
  }
}

// === ACTION: SELL ===
async function sellOutcome(
  marketRaw: string,
  tokenId: bigint,
  otAmount: bigint | "all",
  slippageBips: bigint,
): Promise<void> {
  if (!isAddress(marketRaw)) throw new Error("invalid market");
  const market = getAddress(marketRaw);
  await checkMarket(market);
  const [state] = await readUserStates([market], WALLET);
  const holding = state!.ots.find(ot => ot.tokenId === tokenId)?.otHolding ?? 0n;
  const otAmountWei = sellAmount(otAmount, holding);

  // Step 1: Simulate
  console.log("\n  Simulating sell...");
  const sim = await simulateSell(market, tokenId, otAmountWei);
  console.log("  Expected USDT back:", formatUnits(sim.collateralToUser, 18));
  console.log("  Price before:", formatUnits(sim.priceBefore, 18));
  console.log("  Price after:", formatUnits(sim.priceAfter, 18));
  console.log("  Fee:", formatUnits(sim.feeToTreasury, 18), "USDT");
  const bps = sellExitCostBps(otAmountWei, sim.priceBefore, sim.collateralToUser);
  console.log(`  Exit cost: ${bps === null ? "unknown" : exitPercent(bps)} of the position's value at the current price (fees, redeem tax and price impact)`);
  const refusal = exitCostGate(bps, acceptExitCost, "sell");
  if (refusal) throw new Error(refusal);

  // Step 2: Slippage
  const minCollateral = minimumOut(sim.collateralToUser, slippageBips);

  // Approve only after validating the minimum output.
  await ensureERC6909Approval(market, tokenId, otAmountWei);

  console.log(
    "  Slippage:",
    formatUnits(slippageBips, 2) + "%",
    "| Min USDT:",
    formatUnits(minCollateral, 18),
  );
  console.log("  Executing...");
  const hash = await walletClient.writeContract({
    address: ROUTER,
    abi: routerV2Abi,
    functionName: "swap",
    args: [
      market,
      WALLET,
      tokenId,
      {
        isMint: false,
        amount: otAmountWei,
        isExactIn: true,
        minOutOrMaxIn: minCollateral,
      },
      "0x",
      "0x",
      integratorAddress,
      integratorFeeBps,
    ],
    account,
    chain: bsc,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
  console.log(
    `  TX: ${safeText(hash)} | block ${receipt.blockNumber} | gas ${receipt.gasUsed}`,
  );
}

// === ACTION: CLAIM ===
async function prepareClaims(marketAddrs: readonly string[]) {
  if (marketAddrs.length === 0) throw new Error("provide at least one market");
  if (marketAddrs.length > 32)
    throw new Error("too many markets in one run (max 32)");
  for (const raw of marketAddrs) {
    if (!isAddress(raw)) throw new Error(`invalid market address: ${raw}`);
  }
  const markets = marketAddrs.map((a) => getAddress(a));

  await Promise.all(markets.map(checkMarket));
  const states = await readUserStates(markets, WALLET);
  const plan = planClaims(markets.map((market, i) => ({
    market,
    isFinalised: states[i]!.state.isFinalised,
    ots: states[i]!.ots,
  })));
  for (const market of plan.skipped)
    console.log(`${market}: not finalised yet, skipped`);
  return plan;
}

function printSummary(plan: ReturnType<typeof planClaims>) {
  console.log(`claimed ${plan.claims.length}, skipped ${plan.skipped.length}, nothing to claim ${plan.empty}`);
}

async function claimMarkets(marketAddrs: readonly string[]): Promise<void> {
  const plan = await prepareClaims(marketAddrs);
  for (const { market, tokenIds, amounts } of plan.claims) {
    console.log(
      `\n  Market ${market.slice(0, 10)} claiming ${tokenIds.length} tokenId(s)...`,
    );
    const hash = await walletClient.writeContract({
      address: market,
      abi: marketAbi,
      functionName: "claim",
      args: [WALLET, tokenIds, amounts],
      account,
      chain: bsc,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
    console.log(
      `    TX: ${safeText(hash)} | block ${receipt.blockNumber} | gas ${receipt.gasUsed}`,
    );
  }
  printSummary(plan);
}

// === ACTION: CLAIM (VIA BEBE) ===
async function bebeClaimMarkets(marketAddrs: readonly string[]): Promise<void> {
  const plan = await prepareClaims(marketAddrs);
  type BebeCall = { to: Address; value: bigint; data: Hex };
  const calls: BebeCall[] = [];
  let totalTokens = 0;

  for (const { market, tokenIds, amounts } of plan.claims) {
    calls.push({
      to: market,
      value: 0n,
      data: encodeFunctionData({
        abi: marketAbi,
        functionName: "claim",
        args: [WALLET, tokenIds, amounts],
      }),
    });
    totalTokens += tokenIds.length;
    console.log(
      `    ${market.slice(0, 10)}... ${tokenIds.length} tokenId(s) queued`,
    );
  }

  if (calls.length === 0) {
    printSummary(plan);
    return;
  }

  console.log(
    `\n  Batching ${calls.length} market claim(s) via BEBE (${totalTokens} tokenId(s) total)...`,
  );

  // ERC-7821 executionData: abi.encode(Call[]) where Call = (to, value, data).
  const executionData = encodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
    ],
    [calls],
  );
  const bebeCalldata = encodeFunctionData({
    abi: bebeAbi,
    functionName: "execute",
    args: [BEBE_MODE_SINGLE_BATCH, executionData],
  });

  console.log("  Signing 7702 authorization to BEBE and sending...");
  const authorization = await walletClient.signAuthorization({
    contractAddress: BEBE,
    executor: "self",
  });
  const hash = await walletClient.sendTransaction({
    authorizationList: [authorization],
    to: WALLET,
    data: bebeCalldata,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
  console.log(
    `  TX: ${safeText(hash)} | block ${receipt.blockNumber} | gas ${receipt.gasUsed}`,
  );
  printSummary(plan);
  console.log("  EOA remains delegated to BEBE. Run `undelegate` when done.");
}

// === ACTION: UNDELEGATE ===
// Clears any EIP-7702 delegation on the EOA by signing an authorization with
// contractAddress = zeroAddress and sending it to self. No-op if already clean.
async function undelegateSelf(): Promise<void> {
  const code = await publicClient.getCode({ address: WALLET });
  if (!code || code === "0x") {
    console.log("  No delegation to clear; wallet has no code.");
    return;
  }
  if (code.toLowerCase().startsWith("0xef0100")) {
    const delegate = getAddress(`0x${code.slice(8, 48)}`);
    console.log(`  Current delegate: ${safeText(delegate)}`);
  } else {
    console.log(
      "  Warning: wallet has non-7702 code; proceeding with undelegate anyway.",
    );
  }
  console.log("  Signing zero-address authorization and sending...");
  const authorization = await walletClient.signAuthorization({
    contractAddress: zeroAddress,
    executor: "self",
  });
  const hash = await walletClient.sendTransaction({
    authorizationList: [authorization],
    to: WALLET,
    data: "0x",
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
  console.log(
    `  TX: ${safeText(hash)} | block ${receipt.blockNumber} | gas ${receipt.gasUsed}`,
  );
  console.log("  Delegation cleared.");
}

// === ACTION: INFO ===
async function showInfo(marketRaw: string): Promise<void> {
  if (!isAddress(marketRaw)) throw new Error("invalid market");
  const market = getAddress(marketRaw);
  await checkMarket(market);

  const registryRaw = await publicClient.readContract({
    address: market,
    abi: marketAbi,
    functionName: "registry",
  });
  if (!isAddress(registryRaw)) {
    throw new Error("market.registry() returned non-address");
  }
  const controller = getAddress(registryRaw);

  const [snap, config] = await publicClient.multicall({
    contracts: [
      {
        address: LENS,
        abi: lensV2Abi,
        functionName: "snapshotMarket",
        args: [market],
      },
      {
        address: controller,
        abi: factoryAbi,
        functionName: "getConfig",
        args: [market],
      },
    ],
    allowFailure: false,
  });
  const numOutcomes = Number(snap.state.numOutcomes);
  if (numOutcomes < 2) throw new Error("numOutcomes must be >= 2");

  const [, feeRate, , timestampEnd, , isFinalised] = config;

  let names: readonly string[] = [];
  try {
    names = await publicClient.readContract({
      address: controller,
      abi: factoryAbi,
      functionName: "getOutcomeNames",
      args: [snap.deploy.questionId],
    });
  } catch {
    /* names unavailable */
  }

  console.log("Market:", market);
  console.log("  Outcomes:", numOutcomes);
  console.log("  Fee rate:", ((Number(feeRate) / 1e18) * 100).toFixed(2) + "%");
  console.log("  End:", new Date(Number(timestampEnd) * 1000).toISOString());
  console.log("  Finalised:", isFinalised);
  console.log(
    "  Total market cap:",
    formatUnits(snap.state.totalMarketCap, 18),
    "USDT\n",
  );
  for (let i = 0; i < numOutcomes; i++) {
    const ot = snap.ots[i];
    if (ot === undefined) continue;
    const name = safeText(names[i]) || `Token ${ot.tokenId}`;
    console.log(`  [tokenId=${ot.tokenId}] ${name}`);
    console.log(
      `      Price: ${formatUnits(ot.price, 18)} USDT | Supply: ${formatUnits(ot.supply, 18)} OT | Payout/OT: ${formatUnits(ot.payoutPerOt, 18)}`,
    );
  }
}

// === ACTION: QUOTE ===
async function showQuote(
  marketRaw: string,
  tokenId: bigint,
  amountWei: bigint | undefined,
): Promise<void> {
  if (!isAddress(marketRaw)) throw new Error("invalid market");
  const market = getAddress(marketRaw);
  await checkMarket(market);

  if (amountWei !== undefined) {
    const sim = await simulateBuy(market, tokenId, amountWei);
    console.log("Current price:", formatUnits(sim.priceBefore, 18), "USDT");
    console.log(`\nBuy quote for ${formatUnits(amountWei, 18)} USDT:`);
    console.log("  OT you'd get:", formatUnits(sim.otToUser, 18));
    console.log("  Actual cost:", formatUnits(sim.costFromUser, 18), "USDT");
    console.log("  Fee:", formatUnits(sim.feeToTreasury, 18), "USDT");
    console.log(
      "  Price impact:",
      formatUnits(sim.priceBefore, 18),
      "->",
      formatUnits(sim.priceAfter, 18),
    );
    return;
  }

  // No USDT amount, just return price
  const ot = await publicClient.readContract({
    address: LENS,
    abi: lensV2Abi,
    functionName: "snapshotOt",
    args: [market, tokenId],
  });
  console.log("Current price:", formatUnits(ot.price, 18), "USDT");
}

// === ACTION: PORTFOLIO ===
async function showPortfolio(marketRaw: string): Promise<void> {
  if (!isAddress(marketRaw)) throw new Error("invalid market");
  const market = getAddress(marketRaw);
  await checkMarket(market);
  const states = await readUserStates([market], WALLET);
  const snap = states[0]!;

  console.log(
    `Portfolio for ${WALLET.slice(0, 6)}...${WALLET.slice(-4)} on ${market.slice(0, 10)}...`,
  );
  let totalValue = 0;
  for (const ot of snap.ots) {
    if (ot.otHolding > 0n) {
      const balFmt = decimal(formatUnits(ot.otHolding, 18));
      const priceFmt = decimal(formatUnits(ot.price, 18));
      const value = balFmt * priceFmt;
      totalValue += value;
      console.log(
        `  tokenId=${ot.tokenId}: ${balFmt} OT x ${priceFmt.toFixed(6)} = ${value.toFixed(4)} USDT`,
      );
    }
  }
  if (totalValue === 0) console.log("  No positions");
  else console.log(`  Total value: ~${totalValue.toFixed(4)} USDT`);
  if (snap.state.isFinalised && snap.collateralClaimable > 0n) {
    console.log(
      `  Claimable: ${formatUnits(snap.collateralClaimable, 18)} USDT (run \`claim\` or \`bebe-claim\`)`,
    );
  }
}

// === ACTION: STATUS ===
async function showStatus(): Promise<void> {
  const [bnb, usdtMulti, code] = await Promise.all([
    publicClient.getBalance({ address: WALLET }),
    publicClient.multicall({
      contracts: [
        {
          address: USDT,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [WALLET],
        },
        {
          address: USDT,
          abi: erc20Abi,
          functionName: "allowance",
          args: [WALLET, ROUTER],
        },
      ],
      allowFailure: false,
    }),
    publicClient.getCode({ address: WALLET }),
  ]);
  const [usdt, allowance] = usdtMulti;
  console.log("Wallet:", WALLET);
  console.log("  BNB:", formatUnits(bnb, 18));
  console.log("  USDT:", formatUnits(usdt, 18));
  console.log(
    "  USDT allowance for Router:",
    formatUnits(allowance, 18), "USDT",
  );
  // EIP-7702 delegation marker: 0xef0100 || 20-byte delegate address.
  if (code && code !== "0x" && code.toLowerCase().startsWith("0xef0100")) {
    const delegate = getAddress(`0x${code.slice(8, 48)}`);
    console.log(
      `  EIP-7702 delegation: ${safeText(delegate)}${
        delegate.toLowerCase() === BEBE.toLowerCase() ? " (BEBE)" : ""
      } — run \`undelegate\` to clear`,
    );
  }
}

// === CLI ===
async function listMarkets(argv: readonly string[]) {
  for (const line of await markets(argv.slice(3))) console.log(safeText(line, 700));
}

async function listPositions() {
  const key = process.env.BSC_PRIVATE_KEY;
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error("BSC_PRIVATE_KEY must be 0x + 64 hex chars");
  const user = key
    ? privateKeyToAccount(key as Hex).address
    : getAddress(required("BSC_WALLET_ADDRESS", process.env.BSC_WALLET_ADDRESS));
  for (const line of positionLines(await positions(user))) console.log(safeText(line, 350));
}

async function claimCommand(argv: readonly string[]) {
  if (argv[3] !== "all") return claimMarkets(argv.slice(3));
  if (argv.length !== 4) throw new Error("claim all takes no additional arguments");
  const snapshot = await positions(WALLET);
  if (snapshot.skipped) console.warn(`Skipped ${snapshot.skipped} malformed positions.`);
  const targets = await discoverClaims(snapshot, async (markets) => {
    const states = await readUserStates(markets, WALLET);
    return states.map(s => s.state.isFinalised);
  });
  console.log(`Found ${targets.length} claimable markets.`);
  if (!targets.length) return console.log("Nothing to claim.");
  // claimMarkets accepts at most 32 markets per invocation.
  for (let i = 0; i < targets.length; i += 32) await claimMarkets(targets.slice(i, i + 32));
}

// Legs are quoted independently. In 42 markets each outcome token has its own bonding curve, so earlier legs
// of the multicall do not move a later leg's price: a read-only eth_call of a 3-leg multicall at 200 USDT per
// leg with floors 0.01% under independent quotes filled (BSC, 2026-12-20), and Lens simulateMints returns the
// same per-leg quotes. A market type that shared one curve across outcomes would need sequential quotes.
async function buyCommand(argv: readonly string[]) {
  const raw = req(argv, 3, "market");
  if (!isAddress(raw)) throw new Error("invalid market");
  const market = getAddress(raw);
  const { total, picks } = parsePicks(req(argv, 4, "tokenId"), req(argv, 5, "usdt"));
  const slippageBips = parseSlippage(argv[6]);
  await checkMarket(market);

  console.log("\n  Simulating buy...");
  const legs = [];
  for (const pick of picks) {
    const sim = await simulateBuy(market, pick.tokenId, pick.amount);
    if (sim.otToUser <= 0n) throw new Error(`quote returned zero outcome tokens for tokenId ${pick.tokenId}`);
    const minOut = minimumOut(sim.otToUser, slippageBips);
    const dataGuess = encodeDataGuess(sim.otToUser, DEFAULT_MAX_ITER, smartEps(decimal(formatUnits(pick.amount, 18))));
    legs.push({ ...pick, minOut, dataGuess, otOut: sim.otToUser });
    console.log(`  tokenId ${pick.tokenId}: ${formatUnits(pick.amount, 18)} USDT -> ${formatUnits(sim.otToUser, 18)} OT (min ${formatUnits(minOut, 18)})`);
    console.log(`    price ${formatUnits(sim.priceBefore, 18)} -> ${formatUnits(sim.priceAfter, 18)} | fee ${formatUnits(sim.feeToTreasury, 18)} USDT (taken out of the stake)`);
  }
  console.log(`  Total: ${formatUnits(total, 18)} USDT | Slippage: ${formatUnits(slippageBips, 2)}%`);
  const single = legs.length === 1 ? legs[0]! : undefined;
  const data = single
    ? encodeFunctionData({ abi: routerV2Abi, functionName: "swap", args: [market, WALLET, single.tokenId,
        { isMint: true, amount: single.amount, isExactIn: true, minOutOrMaxIn: single.minOut }, "0x", single.dataGuess,
        integratorAddress, integratorFeeBps] })
    : buyCalldata(market, WALLET, legs, integratorAddress, integratorFeeBps);

  const trip = await roundTripExitCost(market, total, data, legs.map(l => ({ tokenId: l.tokenId, otOut: l.otOut })));
  console.log(`  Sell straight back: ${trip ? `${formatUnits(trip.back, 18)} USDT (${exitPercent(trip.bps!)} exit cost; both fees and the redeem tax)` : "unknown"}`);
  if (trip && trip.bps! >= EXIT_COST_WARN_BPS)
    console.log(`  WARNING: selling this before the market resolves would lose ${exitPercent(trip.bps!)}. Late in a market the redeem tax rises steeply.`);
  const refusal = exitCostGate(trip?.bps ?? null, acceptExitCost, "buy");
  if (refusal) throw new Error(refusal);

  // Approve only after validating the minimum output and the exit cost.
  await ensureERC20Approval(ROUTER, total);
  console.log(single ? "  Executing..." : "  Executing one Router multicall...");
  const hash = await walletClient.sendTransaction({ account, chain: bsc, to: ROUTER, data });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx reverted: ${safeText(hash)}`);
  console.log(`  TX: ${safeText(hash)} | block ${receipt.blockNumber} | gas ${receipt.gasUsed}`);
}

// === ACTION: BLITZ ===
function blitzDeps(): BlitzDeps {
  const routerCall = (data: Hex) => ({ from: WALLET, to: ROUTER, data });
  return {
    now: () => Date.now(),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    log: line => console.log(safeLines(line)),
    async upcomingRounds() {
      const res = await fetchJson("/token-races?limit=100") as { data?: unknown };
      if (!Array.isArray(res?.data)) throw new Error("42 API returned no rounds");
      const now = Date.now() / 1000;
      return (res.data as Round[]).filter(r => r.tradingStart > now).sort((a, b) => a.tradingStart - b.tradingStart);
    },
    async marketOutcomes(market) {
      const m = await fetchJson(`/markets/${market}`) as { outcomes?: { tokenId: unknown; name: unknown }[] };
      return { outcomes: (m?.outcomes ?? []).map(o => ({ tokenId: String(o.tokenId), name: String(o.name) })) };
    },
    async priceSchedule(market, token, round) {
      const data = encodeFunctionData({ abi: lensV2Abi, functionName: "simulateMint",
        args: [market, token, parseUnits("1", 18), true, "0x", "0x", 0n] });
      const probe = async (t: number) => {
        const result = await publicClient.request({ method: "eth_call",
          params: [{ to: LENS, data }, "latest", {}, { time: numberToHex(t) }] } as never) as Hex;
        const [pre] = decodeFunctionResult({ abi: lensV2Abi, functionName: "simulateMint", data: result });
        return { t, price: pre.price };
      };
      const probes = [await probe(round.tradingStart - 1)];
      for (let t = round.tradingStart; t <= round.tradingEnd; t += 4) {
        const batch = Array.from({ length: Math.min(4, round.tradingEnd - t + 1) }, (_, i) =>
          probe(t + i === round.tradingEnd ? round.raceEnd - 1 : t + i));
        for (const result of await Promise.allSettled(batch)) {
          if (result.status === "rejected") throw result.reason;
          probes.push(result.value);
        }
      }
      return probes;
    },
    readVersion: market => publicClient.readContract({ address: ROUTER, abi: routerV2Abi, functionName: "isMarketVersion", args: [market] }),
    usdtAllowance: () => publicClient.readContract({ address: USDT, abi: erc20Abi, functionName: "allowance", args: [WALLET, ROUTER] }),
    usdtBalance: () => publicClient.readContract({ address: USDT, abi: erc20Abi, functionName: "balanceOf", args: [WALLET] }),
    async quoteMint(market, token, stake) {
      const sim = await simulateBuy(market, token, stake);
      const dataGuess = encodeDataGuess(sim.otToUser, DEFAULT_MAX_ITER, smartEps(decimal(formatUnits(stake, 18))));
      return { otOut: sim.otToUser, fee: sim.feeToTreasury, dataGuess };
    },
    mintCalldata: (market, legs) => buyCalldata(market, WALLET,
      legs.map(l => ({ tokenId: l.token, amount: l.stake, minOut: l.minOut, dataGuess: l.dataGuess })), integratorAddress, integratorFeeBps),
    approve: amount => ensureERC20Approval(ROUTER, amount),
    async mintGasAt(data, time) {
      const result = await publicClient.request({ method: "eth_simulateV1", params: [{ validation: false,
        blockStateCalls: [{ blockOverrides: { time: numberToHex(time) }, calls: [routerCall(data)] }] }, "latest"] } as never) as
        { calls: { status: string; gasUsed: Hex; error?: { message?: string } }[] }[];
      const call = result?.[0]?.calls?.[0];
      if (!call || call.status !== "0x1") throw new Error(call?.error?.message ?? "simulation failed");
      return BigInt(call.gasUsed);
    },
    async signMint(data, gas) {
      const [nonce, gasPrice] = await Promise.all([
        publicClient.getTransactionCount({ address: WALLET, blockTag: "pending" }), publicClient.getGasPrice()]);
      return walletClient.signTransaction({ account, chain: bsc, to: ROUTER, data, gas, gasPrice, nonce, value: 0n, type: "legacy" });
    },
    mintOpen: data => publicClient.call({ account: WALLET, to: ROUTER, data }).then(() => true, () => false),
    sendRaw: raw => publicClient.sendRawTransaction({ serializedTransaction: raw }),
    receipt: hash => publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 }).then(r => r.status),
    holding: (market, token) => publicClient.readContract({ address: market, abi: marketAbi, functionName: "balanceOf", args: [WALLET, token] }),
    isFinalised: market => publicClient.readContract({ address: market, abi: marketAbi, functionName: "readState" }).then(s => s.isFinalised),
    simulateClaim: (market, tokens, amounts) => publicClient.simulateContract({ account, address: market, abi: marketAbi,
      functionName: "claim", args: [WALLET, tokens, amounts] }).then(r => r.result),
    claim: (market, tokens, amounts) => walletClient.writeContract({ account, chain: bsc, address: market, abi: marketAbi,
      functionName: "claim", args: [WALLET, tokens, amounts] }),
    onInterrupt(handler) {
      process.on("SIGINT", handler);
      return () => { process.off("SIGINT", handler); };
    },
  };
}

// === ACTION: TERMS ===
async function termsCommand(argv: readonly string[]) {
  const args = argv.slice(3);
  if (args.length === 1 && args[0] === "accept") {
    const key = process.env.BSC_PRIVATE_KEY;
    const wallet = key && /^0x[0-9a-fA-F]{64}$/.test(key) ? privateKeyToAccount(key as Hex).address : null;
    const record = acceptTerms(wallet);
    console.log(`Accepted 42.space's Terms of Use at ${record.acceptedAt} (${TERMS_URL})`);
    return;
  }
  if (args.length) throw new Error("usage: terms [accept]");
  const record = readTerms();
  console.log(`42.space's Terms of Use: ${TERMS_URL}`);
  console.log(record ? `Accepted at ${record.acceptedAt ?? "unknown time"}` : "Not accepted");
  console.log(TERMS_NOTICE);
}

function usage(): void {
  console.log("42.space Trading CLI v3.2 (bun + viem + ts)");
  console.log(TERMS_NOTICE + "\n");
  console.log("Amounts are positive decimals (up to 18 places). Slippage defaults to 1% (0–99.99%, step 0.01%).");
  console.log("Claims skip unfinished markets. New approvals cover only the trade amount.");
  console.log("Buys and sells refuse when selling early would lose 10% or more (or the cost is unknown) unless --accept-exit-cost is given.");
  console.log("Usage:");
  console.log("  bun trade.ts terms [accept]                        show or record the user's agreement to 42.space's Terms of Use");
  console.log("  bun trade.ts markets [--status live|ended|finalised] [--category <slug>] [--search <words>] [--limit 1..50]");
  console.log("  bun trade.ts positions                             open and claimable positions");
  console.log("  bun trade.ts claim all                             claim discovered markets sequentially");
  console.log(
    "  bun trade.ts                                       wallet status",
  );
  console.log(
    "  bun trade.ts info <market>                         market details + outcomes",
  );
  console.log(
    "  bun trade.ts quote <market> <tokenId> [usdt]       price quote + simulation",
  );
  console.log(
    "  bun trade.ts buy <market> <tokenId[:usdt],...> <usdt> [slip%] e.g. 1,4 or 1:7,4:3",
  );
  console.log(
    "  bun trade.ts sell <market> <tokenId> <amt|all> [slip%] sell OT rounded down to 0.01",
  );
  console.log(
    "  bun trade.ts claim <market> [market2 ...]          claim (direct market.claim, N sequential txs)",
  );
  console.log(
    "  bun trade.ts bebe-claim <market> [market2 ...]     batch claim via BEBE/EIP-7702 (1 tx)",
  );
  console.log(
    "  bun trade.ts undelegate                            clear EIP-7702 delegation on this wallet",
  );
  console.log(
    "  bun trade.ts portfolio <market>                    show positions",
  );
  console.log("  bun trade.ts " + BLITZ_USAGE.replace(/\n/g, "\n               ").replace("usage: ", ""));
  console.log(
    "\nEnvironment: BSC_PRIVATE_KEY (optional for markets and help, positions can use BSC_WALLET_ADDRESS), BSC_RPC (optional), INTEGRATOR_ADDRESS (optional), INTEGRATOR_FEE_BPS (optional; > 0 requires INTEGRATOR_ADDRESS)",
  );
}

type Action = (argv: readonly string[]) => Promise<void>;

function req(argv: readonly string[], i: number, label: string): string {
  const v = argv[i];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`missing argument: ${label}`);
  }
  return v;
}

const DISPATCH: Record<string, Action> = {
  status: async () => showStatus(),
  info: async (argv) => showInfo(req(argv, 3, "market")),
  quote: async (argv) =>
    showQuote(
      req(argv, 3, "market"),
      parseTokenId(argv[4]),
      argv[5] === undefined ? undefined : parseAmount(argv[5]),
    ),
  markets: listMarkets,
  positions: listPositions,
  buy: buyCommand,
  sell: async (argv) =>
    sellOutcome(
      req(argv, 3, "market"),
      parseTokenId(argv[4]),
      argv[5] === "all" ? "all" : parseAmount(req(argv, 5, "amount")),
      parseSlippage(argv[6]),
    ),
  claim: claimCommand,
  "bebe-claim": async (argv) => bebeClaimMarkets(argv.slice(3)),
  undelegate: async () => undelegateSelf(),
  portfolio: async (argv) => showPortfolio(req(argv, 3, "market")),
  terms: termsCommand,
  blitz: async (argv) => blitz(argv.slice(3), blitzDeps()),
};

async function main(): Promise<void> {
  const action = process.argv[2] ?? "status";
  if (action === "help" || action === "--help" || action === "-h") {
    usage();
    return;
  }
  const fn = DISPATCH[action];
  if (!fn) {
    usage();
    process.exit(1);
  }
  // Flags shared by buy and sell; stripped so positional arguments keep their places.
  const argv = process.argv.filter(a => a !== "--accept-exit-cost");
  acceptExitCost = argv.length !== process.argv.length;
  if (acceptExitCost && action !== "buy" && action !== "sell") throw new Error("--accept-exit-cost applies only to buy and sell");
  if (needsTerms(action, argv.slice(3)) && !termsAccepted()) throw new Error(TERMS_REFUSAL);
  if (fn === listMarkets || fn === listPositions || fn === termsCommand) return fn(argv);
  if (action === "blitz" && argv[3] === "rounds") {
    // Listing rounds needs only the public RPC, not a key.
    publicClient = createPublicClient({ chain: bsc, transport: http(process.env.BSC_RPC ?? "https://bsc-dataseed.bnbchain.org") });
    return blitz(argv.slice(3), blitzDeps());
  }
  ({
    account,
    WALLET,
    publicClient,
    walletClient,
    integratorAddress,
    integratorFeeBps,
  } = loadConfig());
  await fn(argv);
}

main().catch((e: unknown) => {
  const err = e as {
    shortMessage?: string;
    message?: string;
    cause?: { message?: string };
  };
  console.error("ERROR:", safeLines(err.shortMessage ?? err.message ?? String(e)));
  if (err.cause?.message) console.error("Cause:", safeLines(err.cause.message));
  process.exit(1);
});
