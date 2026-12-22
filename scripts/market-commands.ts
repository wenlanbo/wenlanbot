import type { Address } from "viem";
import { claimTargets, marketLine, marketOptions, page, position, type Positions } from "./lib/api.ts";

export async function fetchJson(path: string): Promise<unknown> {
  const response = await fetch("https://rest.ft.42.space/api/v1" + path, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`42 API HTTP ${response.status}`);
  return response.json();
}

export async function markets(args: readonly string[], read = fetchJson) {
  const options = marketOptions(args);
  const params = new URLSearchParams({ status: options.status, order: "volume", limit: "100" });
  if (options.category) params.set("category", options.category);
  const lines: string[] = [];
  let offset = 0, skipped = 0;
  for (let i = 0; i < 5; i++) {
    params.set("offset", String(offset));
    const {data, hasMore} = page(await read(`/markets?${params}`), 100);
    offset += data.length;
    for (const row of data) {
      const line = marketLine(row, options);
      if (line === undefined) skipped++;
      else if (line && lines.length < options.limit) lines.push(line);
    }
    if (!hasMore || lines.length >= options.limit) break;
    if (i === 4) lines.push(`Only the first ${offset} markets were checked.`);
  }
  if (skipped) lines.push(`Skipped ${skipped} malformed markets.`);
  return lines;
}

export async function positions(user: Address, read = fetchJson) {
  const result: Positions = {open: [], closed: [], skipped: 0};
  for (const closed of [false, true]) {
    const limit = closed ? 500 : 1000;
    const maxOffset = closed ? 100000 : 10000;
    const path = closed ? "closed-positions" : "positions";
    let offset = 0;
    while (true) {
      if (offset > maxOffset) throw new Error(`${path} exceeds API offset limit`);
      const query = `user=${user}&limit=${limit}&offset=${offset}${closed ? "&claimed=false" : ""}`;
      const {data, hasMore} = page(await read(`/market-data/${path}?${query}`), limit);
      for (const row of data) {
        const parsed = position(row, closed);
        if (parsed) (closed ? result.closed : result.open).push(parsed);
        else result.skipped++;
      }
      if (!hasMore) break;
      offset += data.length;
    }
  }
  return result;
}

// Some open-position rows omit the market status. Only query missing markets once.
export async function discoverClaims(snapshot: Positions, check: (markets: Address[]) => Promise<boolean[]>) {
  const found = new Set(claimTargets(snapshot));
  const missing = [...new Set(snapshot.open
    .filter(p => p.unknownStatus && !found.has(p.market))
    .map(p => p.market))];
  for (let i = 0; i < missing.length; i += 32) {
    const batch = missing.slice(i, i + 32);
    const finalised = await check(batch);
    batch.forEach((market, index) => {
      if (finalised[index]) found.add(market);
    });
  }
  return [...found];
}
