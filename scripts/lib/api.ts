import { getAddress, isAddress, type Address } from "viem";
import { decimal, safeText } from "./safe.ts";

type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function address(value: unknown) {
  if (typeof value === "string" && isAddress(value, { strict: false }))
    return getAddress(value.toLowerCase());
}
function outcome(value: unknown) {
  const { tokenId, name } = object(value);
  if ((typeof tokenId === "string" && /^\d+$/.test(tokenId)) ||
      (typeof tokenId === "number" && Number.isSafeInteger(tokenId) && tokenId >= 0)) {
    if (safeText(name)) return { id: String(tokenId), name: safeText(name, Infinity) };
  }
}

export function page(value: unknown, limit: number) {
  const { data, pagination } = object(value);
  const { hasMore } = object(pagination);
  if (!Array.isArray(data) || data.length > limit || typeof hasMore !== "boolean")
    throw new Error("Invalid API page or pagination.hasMore");
  if (!data.length && hasMore) throw new Error("Empty page with hasMore");
  return { data: data as unknown[], hasMore };
}

const statuses = ["live", "ended", "finalised"];
export function marketOptions(args: readonly string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i+1];
    if (!["--status","--category","--search","--limit"].includes(flag) ||
        !value?.trim() || value.startsWith("--") || options.has(flag))
      throw new Error("Invalid markets options. See help.");
    options.set(flag, value);
  }
  const status = options.get("--status") ?? "live";
  const limit = options.get("--limit") ?? "20";
  if (!statuses.includes(status) || !/^\d+$/.test(limit) || +limit < 1 || +limit > 50)
    throw new Error("Expected live, ended or finalised and limit 1..50");
  const words = options.get("--search")?.trim().toLowerCase().split(/\s+/) ?? [];
  return { status, words, limit: +limit, category: options.get("--category")?.trim() };
}

export function marketLine(value: unknown, options: ReturnType<typeof marketOptions>) {
  const row = object(value);
  const market = address(row.address), question = safeText(row.question, Infinity);
  const end = safeText(row.endDate);
  if (!market || !question || !end || typeof row.status !== "string" ||
      !statuses.includes(row.status) || !Array.isArray(row.outcomes)) return;
  const names = row.outcomes.map(outcome);
  if (!names.length || names.some(x => !x)) return;
  const text = [question, ...names.map(x => x!.name)].join(" ").toLowerCase();
  if (row.status !== options.status || !options.words.every(word => text.includes(word))) return null;
  const volume = decimal(row.volume);
  return safeText(`${market} ${row.isFlagged ? "[FLAGGED] " : ""}${safeText(question, 300)} | ${row.status} | ends ${end} | volume ${Number.isFinite(volume) ? volume.toFixed(2) : "?"} | ${names.length} outcomes`, 700);
}

export function position(value: unknown, closed: boolean) {
  const row = object(value), nested = object(row.market);
  const market = address(row.market) ?? address(row.marketAddress) ?? address(nested.address);
  if (!market) return;
  const pick = outcome(row.outcome);
  const size = row.size ?? row.balance;
  const validSize = Number.isFinite(decimal(size)) && decimal(size) >= 0;
  const validPnl = Number.isFinite(decimal(row.pnl));
  if (!closed && (!pick || !validSize || !validPnl)) return;
  const status = row.marketStatus ?? nested.status;
  const finalised = closed || row.isFinalised === true || nested.isFinalised === true ||
    status === "finalised" || row.status === "finalised";
  const unknownStatus = !finalised && typeof row.isFinalised !== "boolean" &&
    typeof nested.isFinalised !== "boolean" && status !== "live" && row.status !== "live";
  const detail = [
    pick && `${safeText(pick.name)} (tokenId ${pick.id})`,
    validSize && `size ${size}`, validPnl && `PnL ${row.pnl}`,
  ].filter(Boolean).join(" | ");
  return { market, finalised, unknownStatus, detail: safeText(detail, 350) };
}

export type Positions = {
  open: NonNullable<ReturnType<typeof position>>[];
  closed: NonNullable<ReturnType<typeof position>>[];
  skipped: number;
};

export function claimTargets({ open, closed }: Positions) {
  return [...new Set([...closed, ...open.filter(p => p.finalised)].map(p => p.market))];
}

export function positionLines({ open, closed, skipped }: Positions) {
  const lines: string[] = [];
  if (!open.length && !closed.length) lines.push("No open positions.");
  for (const rows of [open, closed]) {
    if (!rows.length) continue;
    lines.push(rows === open ? "Open positions:" : "Finalised, not yet claimed (claim all clears these, including losing tokens):");
    const groups = new Map<Address, string[]>();
    for (const {market, detail} of rows) {
      if (!groups.has(market)) groups.set(market, []);
      if (detail) groups.get(market)!.push(detail);
    }
    for (const [market, details] of groups) lines.push(safeText(market), ...details);
  }
  if (skipped) lines.push(`Skipped ${skipped} malformed positions.`);
  return lines;
}
