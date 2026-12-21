// Shared with wenlanbo/42space-binance-skill (scripts/lib/baw42-core.ts). Keep the two in step.

// One line of untrusted text (market questions, outcome names, API fields): control, format and
// whitespace runs become one space; capped at `max` code points.
export function safeText(s: unknown, max = 120): string {
  if (typeof s !== "string" || max <= 0) return "";
  const clean = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const chars = Array.from(clean); // code points, so astral characters count once
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : clean;
}

// Multi-line terminal output built from RPC or server text: keeps line breaks and indentation, but
// replaces every other control or format character and caps each line.
export function safeLines(s: unknown, max = 2000): string {
  return String(s).split(/\r?\n/).map(line => {
    const chars = Array.from(line.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trimEnd());
    return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
  }).join("\n");
}

// Strict decimal parse for API figures: "", null, "0x10" and other junk give NaN, not a number.
export function decimal(x: unknown): number {
  if (typeof x === "number") return Number.isFinite(x) ? x : NaN;
  const n = typeof x === "string" && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(x) ? Number(x) : NaN;
  return Number.isFinite(n) ? n : NaN; // "1e400" overflows to Infinity
}

// A CLI tokenId: digits only, so "3.9", "3abc" or "-1" never become a different outcome.
export function parseTokenId(raw: string | undefined): bigint {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`tokenId must be a non-negative integer (got ${safeText(raw, 40) || "nothing"}); list them with: info <market>`);
  return BigInt(raw);
}
