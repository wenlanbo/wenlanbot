// Shared with wenlanbo/42space-binance-skill (scripts/lib/terms.ts). Keep the two in step.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";

export const TERMS_URL = "https://docs.42.space/legal/terms-of-use";
// Applies however the code is run, including directly without an agent and without `terms accept`.
export const TERMS_NOTICE = `Using this toolkit or its code to trade on or interact with 42.space means you accept 42.space's Terms of Use: ${TERMS_URL}`;
export const TERMS_REFUSAL = `Before the first trade, the user must agree to 42.space's Terms of Use: ${TERMS_URL} . Ask them to agree and to confirm they meet its eligibility requirements (age and location); only after they say yes to both, run: bun scripts/trade.ts terms accept`;
const filename = "terms-accepted.json";

// Per-user state folder; FORTYTWO_TOOLKIT_DIR overrides it (tests).
export function stateDir() {
  if (process.env.FORTYTWO_TOOLKIT_DIR) return process.env.FORTYTWO_TOOLKIT_DIR;
  const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(base, "42space-toolkit");
}

// Creates the state folder and refuses one that is not a 0700 directory owned by the user.
export function secureStateDir(dir = stateDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o700)
    throw new Error(`Unsafe state directory ${dir} (requires owner and mode 0700)`);
}

export function readTerms(dir = stateDir()) {
  try {
    const record = JSON.parse(readFileSync(join(dir, filename), "utf8"));
    if (record?.url === TERMS_URL) {
      return { acceptedAt: typeof record.acceptedAt === "string" ? record.acceptedAt : null };
    }
  } catch {
    // Missing, unreadable and malformed records all require acceptance.
  }
  return null;
}

export function termsAccepted(dir = stateDir()): boolean {
  return readTerms(dir) !== null;
}

export function acceptTerms(wallet: Address | null = null, dir = stateDir()) {
  const record = { url: TERMS_URL, acceptedAt: new Date().toISOString(), wallet };
  secureStateDir(dir);
  const temp = join(dir, `.${filename}.${randomUUID()}`);
  try {
    writeFileSync(temp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, filename));
  } finally {
    rmSync(temp, { force: true });
  }
  return record;
}

// Commands that send transactions; read-only commands and `blitz rounds`/`--quote` stay open.
export function needsTerms(action: string, args: readonly string[]) {
  if (["buy", "sell", "claim", "bebe-claim"].includes(action)) return true;
  return action === "blitz" && args.includes("--yes");
}
