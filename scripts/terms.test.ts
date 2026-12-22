import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptTerms, needsTerms, readTerms, termsAccepted, TERMS_URL } from "./lib/terms.ts";

let root: string, dir: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.FORTYTWO_TOOLKIT_DIR;
  root = mkdtempSync(join(tmpdir(), "42-toolkit-terms-"));
  dir = join(root, "state");
  process.env.FORTYTWO_TOOLKIT_DIR = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env.FORTYTWO_TOOLKIT_DIR;
  else process.env.FORTYTWO_TOOLKIT_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

test("trading commands need acceptance; read-only ones and Blitz quotes do not", () => {
  for (const [action, args] of [["buy", []], ["sell", []], ["claim", ["all"]], ["bebe-claim", []], ["blitz", ["1", "1", "--yes"]]] as const)
    expect(needsTerms(action, args)).toBe(true);
  for (const [action, args] of [["markets", []], ["info", []], ["quote", []], ["positions", []], ["portfolio", []], ["status", []],
    ["terms", []], ["blitz", ["rounds"]], ["blitz", ["1", "1", "--quote"]]] as const)
    expect(needsTerms(action, args)).toBe(false);
});

test("accept writes a 0600 record in a 0700 folder and only a record for this URL counts", () => {
  expect(termsAccepted()).toBe(false);
  const record = acceptTerms(null);
  expect(termsAccepted()).toBe(true);
  expect(readTerms()?.acceptedAt).toBe(record.acceptedAt);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  const file = join(dir, "terms-accepted.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8")).url).toBe(TERMS_URL);
});

test("a malformed record or another URL requires acceptance again", async () => {
  acceptTerms(null);
  const file = join(dir, "terms-accepted.json");
  await Bun.write(file, "{not json");
  expect(termsAccepted()).toBe(false);
  await Bun.write(file, JSON.stringify({ url: "https://example.com/terms", acceptedAt: "x" }));
  expect(termsAccepted()).toBe(false);
});

test("accept refuses a state folder that is not mode 0700", () => {
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  expect(() => acceptTerms(null)).toThrow("requires owner and mode 0700");
  expect(termsAccepted()).toBe(false);
});

test("the CLI refuses a trade before loading the key, and shows status without one", () => {
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "trade.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", FORTYTWO_TOOLKIT_DIR: dir },
  });
  const refused = run("buy", "0x0000000000000000000000000000000000000001", "1", "1");
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain("terms accept");
  expect(refused.stderr.toString()).not.toContain("BSC_PRIVATE_KEY");
  const status = run("terms");
  expect(status.stdout.toString()).toContain("Not accepted");
  expect(status.stdout.toString()).toContain("means you accept 42.space's Terms of Use");
  expect(run("terms", "accept").exitCode).toBe(0);
  expect(run("terms").stdout.toString()).toContain("Accepted at");
  expect(run("info", "x", "--accept-exit-cost").stderr.toString()).toContain("applies only to buy and sell");
});
