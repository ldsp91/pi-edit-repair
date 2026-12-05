/**
 * repair.test.mjs — replay the 11 real chunk-blocks.test.ts failures from
 * session 2026-10-30T11-16-53 through the repair core, using the git file
 * state at each failure time (repo: /Users/levent/agents/pi/extensions/pi-ganglion).
 *
 * Run: node test/repair.test.mjs  (from the extension dir)
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const piRoot = "/Users/levent/.nvm/versions/node/v25.9.0/lib/node_modules/@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
const require = createRequire(piRoot + "/package.json");
const { createJiti } = require("jiti");
const jiti = createJiti(fileURLToPath(import.meta.url), { moduleCache: false });
const mod = await jiti.import(fileURLToPath(new URL("../src/repair.ts", import.meta.url)));
const { repairEdit } = mod;

const REPO = "/Users/levent/agents/pi/extensions/pi-ganglion";

function gitFileAt(tsMs) {
  const d = new Date(tsMs);
  const ts = d.toISOString().replace("T", " ").slice(0, 19);
  const rev = execFileSync("git", ["rev-list", "-1", `--before=${ts}`, "HEAD", "--", "test/chunk-blocks.test.ts"], { cwd: REPO }).toString().trim();
  if (!rev) return null;
  return execFileSync("git", ["show", `${rev}:test/chunk-blocks.test.ts`], { cwd: REPO }).toString();
}

const cases = readdirSync("/tmp").filter((f) => /^fail_\d+_\d{13}\.txt$/.test(f));
let pass = 0;
const fails = [];
for (const c of cases) {
  const m = c.match(/^fail_(\d+)_(\d{13})\.txt$/);
  const idx = parseInt(m[1], 10);
  const ts = parseInt(m[2], 10);
  const old = readFileSync(`/tmp/${c}`, "utf8");
  const file = gitFileAt(ts);
  if (file === null) {
    fails.push(`${c}: no git version`);
    continue;
  }
  // write the git state at failure time to a temp file (repairEdit reads by path)
  const tmp = `/tmp/replay_${ts}`;
  writeFileSync(tmp, file);
  const res = await repairEdit(tmp, old, idx);
  const sim = res.match ? res.match.sim.toFixed(2) : "-";
  const loc = res.match ? `L${res.match.startLine}–${res.match.endLine}` : "-";
  console.log(`\n=== ${c}  edits[${idx}]  kind=${res.kind}  sim=${sim}  ${loc}`);
  console.log(res.note.split("\n").slice(0, 6).join("\n"));
  // expectations from the log analysis:
  const wsExpected = ts >= 1793363455488 && ts <= 1793363513370; // the two 13:30/13:31 whitespace-only cases
  const staleExpected = ts === 1793488334748; // 00:12, sim 0.50, region gone
  const ok = wsExpected ? res.kind === "whitespace" : staleExpected ? res.kind === "none" || res.kind === "partial" : res.kind !== "unavailable";
  if (ok) pass++;
  else fails.push(`${c}: expected ${wsExpected ? "whitespace" : staleExpected ? "none/partial" : "match"}, got ${res.kind}`);
}
console.log(`\n${pass}/${cases.length} as expected`);
if (fails.length) {
  console.log("unexpected:");
  for (const f of fails) console.log("  -", f);
  process.exit(1);
}
