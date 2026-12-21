import { expect, test } from "bun:test";
import { getAddress } from "viem";
import { claimTargets, marketOptions, positionLines } from "./lib/api.ts";
import { discoverClaims, markets, positions } from "./market-commands.ts";

const a = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
const b = getAddress("0x1111111111111111111111111111111111111111");
const outcome = { tokenId: "4", name: "ReD\nteam" };
const market = {
  address: a, question: "Who\u202ewins?", status: "live", endDate: "2027-01-01",
  volume: "123.456", isFlagged: true, outcomes: [outcome],
};
const row = { market: a, outcome, size: "20", pnl: "-1" };
const response = (data: unknown[], hasMore: unknown = false) => ({data, pagination: {hasMore}});

test("market filters, sanitisation, malformed rows and volumes", async () => {
  expect(marketOptions(["--category","  sports "]).category).toBe("sports");
  const lines = await markets(["--search","WINS red","--category","sports"], async path => {
    expect(path).toBe("/markets?status=live&order=volume&limit=100&category=sports&offset=0");
    return response([market, {...market, status:"ended"}, null, {...market, outcomes:[{}]},
      {...market, question:"unrelated"}, {...market, volume:null}]);
  });
  expect(lines).toEqual([
    `${a} [FLAGGED] Who wins? | live | ends 2027-01-01 | volume 123.46 | 1 outcomes`,
    `${a} [FLAGGED] Who wins? | live | ends 2027-01-01 | volume ? | 1 outcomes`,
    "Skipped 2 malformed markets.",
  ]);
  for (const limit of ["0","51","1.5"]) expect(() => marketOptions(["--limit",limit])).toThrow();
});

test("market cap counts actual rows and only warns on shortfall", async () => {
  for (const limit of [5,6]) {
    let n = 0;
    const lines = await markets(["--limit",String(limit)], async path => {
      expect(path.endsWith("offset=" + 2*n++)).toBe(true);
      return response([market, {...market, status:"ended"}], true);
    });
    expect(n).toBe(5);
    expect(lines.includes("Only the first 10 markets were checked.")).toBe(limit === 6);
  }
});

test("both position endpoints require boolean hasMore and progress", async () => {
  for (const closed of [false,true]) {
    for (const bad of [response([row],1), response([row],"false"), {data:[]}, response([],true)]) {
      await expect(positions(a, async path =>
        path.includes("closed-positions") === closed ? bad : response([])
      )).rejects.toThrow();
    }
  }
});

test("position offsets stop at API boundaries", async () => {
  for (const closed of [false,true]) {
    const limit = closed ? 500 : 1000;
    let last = -1;
    await expect(positions(a, async path => {
      if (path.includes("closed-positions") !== closed) return response([]);
      const query = new URLSearchParams(path.split("?")[1]);
      expect(query.get("limit")).toBe(String(limit));
      last = Number(query.get("offset"));
      return response(Array(limit).fill(null), true);
    })).rejects.toThrow("offset limit");
    expect(last).toBe(closed ? 100000 : 10000);
  }
});

test("claim all combines Blitz snapshot and finalised open rows once", async () => {
  const snapshot = await positions(a, async path => {
    if (path.includes("closed-positions")) {
      expect(path).toContain("claimed=false");
      return response([{marketAddress:a.toLowerCase()}, {market:a}]);
    }
    if (path.endsWith("offset=0")) return response([row, {...row, size:"bad"}], true);
    expect(path).toContain("offset=2");
    return response([{...row, market:b, marketStatus:"finalised"}, {...row, market:a, isFinalised:true}]);
  });
  expect(snapshot.skipped).toBe(1);
  expect(claimTargets(snapshot)).toEqual([a,b]);
  expect(claimTargets({...snapshot, open:[snapshot.open[0]!], closed:[]})).toEqual([]);
  expect(positionLines(snapshot)).toContain("ReD team (tokenId 4) | size 20 | PnL -1");
});

test("claimable-only snapshot suppresses empty message", async () => {
  const snapshot = await positions(a, async path => response(path.includes("closed-") ? [{market:b}] : []));
  expect(positionLines(snapshot)).toEqual(["Finalised, not yet claimed (claim all clears these, including losing tokens):",b]);
  expect(positionLines({...snapshot, closed:[]})).toEqual(["No open positions."]);
});

test("missing status uses a single Lens lookup per unresolved market", async () => {
  const snapshot = await positions(a, async path =>
    response(path.includes("closed-") ? [{market:b}] : [row, row, {...row, market:b}]));
  const targets = await discoverClaims(snapshot, async markets => {
    expect(markets).toEqual([a]);
    return [true];
  });
  expect(targets).toEqual([b,a]);
});
