# 42.space Trading Skill

A complete, agent-agnostic guide for AI agents to trade prediction markets on [42.space](https://42.space) (BNB Smart Chain).

## What's Included

- **SKILL.md** — Full trading guide: market mechanics, REST API, on-chain trading, optional 0x and Privy integrations
- **references/** — Complete smart contract ABIs (Router, Factory, Curve)
- **scripts/trade.ts** — CLI trading tool for a raw private-key wallet (TypeScript/Bun)

## Using a Binance Agentic Wallet?

The keyless Binance Agentic Wallet (`baw` CLI) has its own skill, reviewed for Binance's skills hub:
[wenlanbo/42space-binance-skill](https://github.com/wenlanbo/42space-binance-skill). It previews every
transaction through Binance before it executes. This repo is the general toolkit for a wallet you hold the
key to (`scripts/trade.ts`), plus `scripts/monitor.js`.

### Before your first trade: price curve and slippage

- **Prices move with every trade.** Each outcome is priced by a bonding curve: buying pushes its price up, selling pushes it down. Price is **not** probability.
- **Slippage is your safety floor.** Every trade carries a minimum amount out (default 5%, 10% for Blitz). If the price moves further before your tx is mined, it reverts instead of filling at a worse price.
- **Selling early costs more than the fee.** Sells before resolution pay a dynamic *redeem tax*. In our test, buying for 1 USDT and selling straight back returned 0.76 USDT (−24%). Buy what you're willing to hold until resolution.

## Prerequisites

- **[Bun](https://bun.sh)** — primary runtime. `curl -fsSL https://bun.sh/install | bash`
- **B-USDT (BEP-20, 18 decimals)** for trade collateral and a little **BNB** for gas, on BSC.
- Optional: a private BSC RPC (`BSC_RPC`). The default (`https://bsc-dataseed.bnbchain.org`) works for light use but is rate-limited.

## Install

```bash
git clone https://github.com/wenlanbo/wenlanbot.git
cd wenlanbot
bun install
```

## Private key (`scripts/trade.ts`)

Copy the example env and fill in your key:

```bash
cp .env.example .env
# edit .env — set BSC_PRIVATE_KEY for trading
```

> For running `scripts/trade.ts` / `scripts/monitor.js` under Node, pass the flag: `node --env-file=.env scripts/trade.ts status`.

### Env vars

| Variable | Required | Notes |
|---|---|---|
| `BSC_PRIVATE_KEY` | except help, markets and address-only positions | `0x` + 64 hex. Wallet address is derived automatically. |
| `BSC_RPC` | no | Defaults to `https://bsc-dataseed.bnbchain.org`. |
| `INTEGRATOR_ADDRESS` | no | Integrator wallet to receive trade fees. Optional. |
| `INTEGRATOR_FEE_BPS` | no | Integrator fee in basis points (100 bps = 1%). Defaults to `0`. Any value > 0 requires `INTEGRATOR_ADDRESS` to be set. |
| `BSC_WALLET_ADDRESS` | monitor or keyless positions | `positions` prefers the key-derived address. |
| `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `MONITOR_*` | optional | See `SKILL.md` §7 for the full list. |

### Usage

```bash
# Help
bun scripts/trade.ts help

# Check wallet status
bun scripts/trade.ts

# Get market info
bun scripts/trade.ts info 0xMARKET_ADDRESS

# Trade
bun scripts/trade.ts markets [--status live|ended|finalised] [--category <slug>] [--search <words>] [--limit 1..50]
bun scripts/trade.ts positions                            # open positions and finalised, unclaimed ones
bun scripts/trade.ts claim all                            # sequential claims, including Blitz
bun scripts/trade.ts claim <market> [market2 ...]         # claim selected markets
bun scripts/trade.ts buy <market> <tokenId[:usdt],...> <usdt> [slip%]
bun scripts/trade.ts buy 0xMARKET_ADDRESS 1 10            # one outcome
bun scripts/trade.ts buy 0xMARKET_ADDRESS 1,4 10          # 5 USDT each
bun scripts/trade.ts buy 0xMARKET_ADDRESS 1:7,4:3 10      # 7 and 3 USDT
bun scripts/trade.ts sell 0xMARKET_ADDRESS 1 100 [slippage%] # tokenId=1, 100 OT
bun scripts/trade.ts sell 0xMARKET_ADDRESS 1 all # sell the largest whole-tick amount held
```

Use integer token IDs and positive decimal amounts with up to 18 decimal places.
Sales round down to 0.01 OT. With `all`, any smaller remainder stays in the wallet.
Slippage defaults to 1% and accepts 0–99.99 in 0.01 percentage point steps.
The CLI checks for V2 markets and approves only the trade amount when allowance is insufficient.
Both claim commands skip unfinished markets and report the totals.

`markets` needs no key. It defaults to 20 live markets ordered by volume.
Quote multi-word searches like `--search "red team"`. All words must appear across
the question and outcome names within the first five pages (up to 500 markets).
`positions` uses the key-derived address or, without a key, `BSC_WALLET_ADDRESS`.

Multi-outcome buys use one atomic Router multicall. An exact-total USDT approval
is a separate transaction if the current allowance is lower. Explicit stakes must
sum to the total. Equal splits assign leftover wei in input order.

`bun run trade <cmd>` shortcuts the same thing via `package.json`.

### Faster cold start (optional)

Build and run a tree-shaken bundle to avoid traversing module graph.

```bash
bun run build
bun dist/trade.js help
```

For a zero-dependency distributable (no Bun required on the target machine):

```bash
bun build --compile --minify --target=bun --outfile bin/trade scripts/trade.ts
./bin/trade help
```

## For AI Agents

Read `SKILL.md` — it contains everything needed to:
1. Discover and analyze markets via REST API
2. Execute trades on-chain (buy, sell, claim)
3. Optionally use 0x for token swaps and Privy for managed wallets

If the user's wallet is a Binance Agentic Wallet, use [wenlanbo/42space-binance-skill](https://github.com/wenlanbo/42space-binance-skill) instead.

## Disclaimer

Not investment, financial, legal or tax advice. Prediction markets carry a substantial risk of loss, and
on-chain transactions are final. 42.space's [Terms of Use](https://docs.42.space/legal/terms-of-use) apply to
every trade, including its list of restricted countries. This software is provided as is, without warranty
(see `LICENSE`). Only trade what you can afford to lose.

## License

MIT
