/**
 * telemetry.ts — JSONL telemetry + config for the batch-size experiment.
 *
 * Every edit call is logged (outcome, batch size, repair kind). The summary
 * powers `/edit-repair` and answers the experiment question:
 * did the prompt nudge shift the batch-size distribution and failure rate?
 *
 * Config: <agentDir>/edit-repair.json  —  { "batchNudge": true }
 * (agentDir is $PI_CODING_AGENT_DIR or ~/.pi/agent, same as pi-ganglion)
 */
import { readFileSync } from "node:fs";
import { appendFile as appendAsync, mkdir as mkdirAsync } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(os.homedir(), ".pi", "agent");
}

const telemetryFile = () => join(agentDir(), "edit-repair", "telemetry.jsonl");

export async function logEdit(rec: Record<string, unknown>): Promise<void> {
  try {
    const dir = join(agentDir(), "edit-repair");
    await mkdirAsync(dir, { recursive: true });
    await appendAsync(telemetryFile(), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n");
  } catch {
    // telemetry must never break a tool call
  }
}

export interface EditRepairConfig {
  batchNudge: boolean;
}

export function loadConfig(): EditRepairConfig {
  try {
    const raw = readFileSync(join(agentDir(), "edit-repair.json"), "utf8");
    const j = JSON.parse(raw) as Partial<EditRepairConfig>;
    return { batchNudge: j.batchNudge !== false };
  } catch {
    return { batchNudge: true };
  }
}

export interface TelemetrySummary {
  total: number;
  failures: number;
  failureRate: number;
  batchHistogram: string;
  failureRateByBatch: string;
  repairKinds: string;
  firstTs: string | null;
  lastTs: string | null;
}

export async function summarize(): Promise<TelemetrySummary> {
  const empty: TelemetrySummary = {
    total: 0,
    failures: 0,
    failureRate: 0,
    batchHistogram: "(no data yet)",
    failureRateByBatch: "(no data yet)",
    repairKinds: "(no data yet)",
    firstTs: null,
    lastTs: null,
  };
  let raw: string;
  try {
    raw = readFileSync(telemetryFile(), "utf8");
  } catch {
    return empty;
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // skip torn line
    }
  }
  if (rows.length === 0) return empty;

  const total = rows.length;
  const failures = rows.filter((r) => r.outcome !== "ok").length;

  const buckets: Array<[string, number, number]> = [
    ["1", 0, 0],
    ["2", 0, 0],
    ["3", 0, 0],
    ["4-5", 0, 0],
    ["6-10", 0, 0],
    ["11+", 0, 0],
  ];
  const bucketFor = (n: number) =>
    n <= 1 ? 0 : n === 2 ? 1 : n === 3 ? 2 : n <= 5 ? 3 : n <= 10 ? 4 : 5;
  for (const r of rows) {
    const i = bucketFor(Number(r.nEdits ?? 1));
    buckets[i][1]++;
    if (r.outcome !== "ok") buckets[i][2]++;
  }
  const batchHistogram = buckets
    .map(([label, n, f]) => `${label}: ${n} (${(100 * n / total).toFixed(0)}%)`)
    .join("  ");
  const failureRateByBatch = buckets
    .filter(([, n]) => n > 0)
    .map(([label, n, f]) => `${label}: ${((100 * f) / n).toFixed(0)}%`)
    .join("  ");

  const kinds: Record<string, number> = {};
  for (const r of rows) {
    if (r.outcome === "ok") continue;
    const k = String(r.repair ?? "n/a");
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  const repairKinds = Object.entries(kinds)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k}: ${n}`)
    .join("  ") || "(none)";

  return {
    total,
    failures,
    failureRate: 100 * (failures / total),
    batchHistogram,
    failureRateByBatch,
    repairKinds,
    firstTs: String(rows[0].ts ?? ""),
    lastTs: String(rows[rows.length - 1].ts ?? ""),
  };
}
