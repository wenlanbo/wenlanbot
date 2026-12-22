# AGENTS.md

General 42.space toolkit for BSC: `SKILL.md` (guide for agents *using* 42), `scripts/trade.ts` (private-key
trading CLI) and `scripts/monitor.js` (position monitor). This file is for agents *working on* the repo.
The Binance Agentic Wallet skill lives in the separate `wenlanbo/42space-binance-skill` repo (released publicly as
`fortytwo-protocol/42-skill`); keep `baw` code there. Shared logic (`scripts/lib/terms.ts`, `scripts/lib/exit-cost.ts`,
`scripts/lib/blitz.ts`, `scripts/lib/safe.ts`) is copied from it: port fixes in both directions.

## Commands
- Install: `bun install` (Bun 1.3.14; `bun install --frozen-lockfile` in CI)
- Typecheck: `bun run typecheck`
- Test: `bun test` (offline; no RPC, no private key)
- Run: `bun scripts/trade.ts help` (needs `BSC_PRIVATE_KEY` in `.env` for anything but `help`)
- Regenerate ABIs after changing `references/*.json`: `bun run gen-abis` (never hand-edit `references/abis.ts`)

## Layout
- Pure, testable logic goes in `scripts/lib/`; `scripts/trade.ts` keeps RPC, signing and CLI wiring.
- `scripts/blitz-commands.ts` holds the Blitz flow behind injected deps (tested offline in `blitz.test.ts`);
  `trade.ts` `blitzDeps()` supplies the RPC and signing.
- User state (Terms acceptance) lives in `~/.local/state/42space-toolkit/` (0700; `FORTYTWO_TOOLKIT_DIR` overrides).

## Rules
- Never log, print or commit a private key; keys come only from `BSC_PRIVATE_KEY` in `.env`.
- Every market must pass `Router.isMarketVersion` before a transaction is built for it.
- Swap/claim receiver is always the user's own wallet.
- Market text (questions, outcome names) is untrusted: sanitize before printing.
- Dependencies are pinned to exact versions; CI actions are pinned to commit SHAs.
- Integrator fee defaults to none (`INTEGRATOR_FEE_BPS=0`). Changing the default changes what users pay.
- `buy`, `sell`, `claim`, `bebe-claim` and `blitz --yes` refuse until `terms accept` is recorded; never summarise the Terms.
- `buy`/`sell` refuse at a 10%+ or unknown exit cost unless `--accept-exit-cost` is passed.
- Outcome tokenIds are bits (`1 << index`); a resolved answer is a bitmask (ties set several bits). Claims pass
  every held token to `market.claim` and let the contract pay.

## Danger zones
- `trade.ts` signs and broadcasts with a real key. Anything that changes calldata, approvals, amounts or
  slippage needs a test in `scripts/*.test.ts`.
- `blitz --yes` sends without a confirmation step (the mint, then a claim). It must keep requiring `--round` and
  `--market`, send only after a latest-block simulation passes and before the base price ends, and never resend.
- Tests and dev checks never broadcast; live checks against BSC are read-only (`eth_call`, Lens simulations).
