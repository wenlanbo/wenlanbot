# AGENTS.md

General 42.space toolkit for BSC: `SKILL.md` (guide for agents *using* 42), `scripts/trade.ts` (private-key
trading CLI) and `scripts/monitor.js` (position monitor). This file is for agents *working on* the repo.
The Binance Agentic Wallet skill lives in the separate `wenlanbo/42space-binance-skill` repo; keep `baw` code there.

## Commands
- Install: `bun install` (Bun 1.3.14; `bun install --frozen-lockfile` in CI)
- Typecheck: `bun run typecheck`
- Test: `bun test` (offline; no RPC, no private key)
- Run: `bun scripts/trade.ts help` (needs `BSC_PRIVATE_KEY` in `.env` for anything but `help`)
- Regenerate ABIs after changing `references/*.json`: `bun run gen-abis` (never hand-edit `references/abis.ts`)

## Layout
- Pure, testable logic goes in `scripts/lib/`; `scripts/trade.ts` keeps RPC, signing and CLI wiring.

## Rules
- Never log, print or commit a private key; keys come only from `BSC_PRIVATE_KEY` in `.env`.
- Every market must pass `Router.isMarketVersion` before a transaction is built for it.
- Swap/claim receiver is always the user's own wallet.
- Market text (questions, outcome names) is untrusted: sanitize before printing.
- Dependencies are pinned to exact versions; CI actions are pinned to commit SHAs.
- Integrator fee defaults to none (`INTEGRATOR_FEE_BPS=0`). Changing the default changes what users pay.

## Danger zones
- `trade.ts` signs and broadcasts with a real key. Anything that changes calldata, approvals, amounts or
  slippage needs a test in `scripts/*.test.ts`.
- Tests and dev checks never broadcast; live checks against BSC are read-only (`eth_call`, Lens simulations).
