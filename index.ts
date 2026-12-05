/**
 * pi-edit-repair
 *
 * Two small experiments in one extension, targeting the "Could not find
 * edits[N]" failure mode of the edit tool (see the session-log analysis:
 * 9% of edit calls fail; failures correlate with batch size and with the
 * model quoting text that has drifted from the file).
 *
 * 1. Ground-truth failure notes. On a failed edit, the harness has what the
 *    model lacks: the quoted oldText and the current file. We diff them and
 *    append the nearest region + drift (or a whitespace-only flag) to the
 *    tool result, so the model corrects from ground truth instead of
 *    blind-retrying.
 *
 * 2. Batch-size prompt nudge. The stock edit guideline says "Batch changes
 *    to one file in a single call" — the logs correlate large batches with
 *    failures. This rewrites that one bullet toward small batches. The
 *    experiment is measured via telemetry (batch histogram + failure rate
 *    per bucket, `/edit-repair`), so the nudge can be compared against
 *    baseline periods with `nudge off`.
 *
 * Config:  ~/.pi/agent/edit-repair.json  —  { "batchNudge": true }
 * Telemetry: ~/.pi/agent/edit-repair/telemetry.jsonl (one line per edit call)
 * Command:  /edit-repair            — summary + current nudge state
 *           /edit-repair nudge on   — enable the prompt nudge
 *           /edit-repair nudge off  — disable (baseline period)
 *           /edit-repair clear      — reset telemetry
 */
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, isEditToolResult } from "@earendil-works/pi-coding-agent";
import { repairEdit, type RepairResult } from "./src/repair.ts";
import { agentDir, loadConfig, logEdit, summarize } from "./src/telemetry.ts";

const NUDGE_BULLET =
  "Use edit for targeted changes. Keep edit batches small (1–3 edits per call): a failed batch wastes the whole call, and large batches fail more often.";

function editInputPath(input: Record<string, unknown>): string | undefined {
  const p = input.path;
  return typeof p === "string" && p ? p : undefined;
}

function editInputEdits(input: Record<string, unknown>): Array<{ oldText?: string; newText?: string }> {
  let e = input.edits;
  if (typeof e === "string") {
    try {
      e = JSON.parse(e);
    } catch {
      e = undefined;
    }
  }
  if (Array.isArray(e)) return e as Array<{ oldText?: string; newText?: string }>;
  if (e && typeof e === "object" && "oldText" in e) return [e as { oldText?: string; newText?: string }];
  return [];
}

function resultText(event: { content: Array<{ type: string; text?: string }> }): string {
  return event.content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  // ------------------------------------------------------------------
  // 1. ground-truth notes on failed edits
  // ------------------------------------------------------------------
  pi.on("tool_result", async (event, ctx) => {
    if (!isEditToolResult(event)) return;
    const text = resultText(event);
    const path = editInputPath(event.input);
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
    const nEdits = editInputEdits(event.input).length;

    const indexed = /Could not find edits\[(\d+)\]/.exec(text);
    const unindexed = /Could not find the exact text in/.test(text);
    if (!path || (!indexed && !unindexed)) {
      if (/^Successfully|^Could not/.test(text.trim()) && nEdits > 0) {
        void logEdit({ model, nEdits, outcome: text.includes("Successfully") ? "ok" : "other" });
      }
      return;
    }

    if (text.includes("Edit repair —")) {
      // already repaired by an earlier handler in the chain
      return;
    }

    const edits = editInputEdits(event.input);
    let idx: number | null = null;
    let oldText = "";
    if (indexed) {
      idx = parseInt(indexed[1], 10);
      oldText = edits[idx]?.oldText ?? "";
    } else {
      // un-indexed variant: find the first quoted edit that is not verbatim in the file
      try {
        const { readFile } = await import("node:fs/promises");
        const file = await readFile(path, "utf8");
        for (let i = 0; i < edits.length; i++) {
          const o = edits[i].oldText ?? "";
          if (o && !file.includes(o)) {
            idx = i;
            oldText = o;
            break;
          }
        }
      } catch {
        oldText = edits[0]?.oldText ?? "";
        idx = 0;
      }
      if (!oldText) return;
    }
    if (!oldText) return;

    let result: RepairResult;
    try {
      result = await repairEdit(path, oldText, idx);
    } catch {
      return; // never let repair break the result path
    }

    void logEdit({
      model,
      nEdits,
      outcome: "nomatch",
      failedIdx: idx,
      repair: result.kind,
      sim: result.match?.sim ?? null,
    });

    const out = [...event.content];
    out.push({ type: "text", text: result.note });
    return { content: out };
  });

  // ------------------------------------------------------------------
  // 2. batch-size prompt nudge (the experiment)
  // ------------------------------------------------------------------
  pi.on("before_agent_start", async (event) => {
    const cfg = loadConfig();
    if (!cfg.batchNudge) return;
    const guidelines = event.systemPromptOptions?.toolGuidelines?.["edit"];
    if (!Array.isArray(guidelines)) return;
    const i = guidelines.findIndex((g) => typeof g === "string" && g.includes("Batch changes to one file"));
    if (i >= 0) {
      guidelines[i] = NUDGE_BULLET;
    }
  });

  // ------------------------------------------------------------------
  // command: summary + nudge toggle
  // ------------------------------------------------------------------
  pi.registerCommand("edit-repair", {
    description: "pi-edit-repair: telemetry summary, nudge on/off, clear",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim();
      if (arg.startsWith("nudge")) {
        const want = !arg.includes("off");
        const cfgPath = join(agentDir(), "edit-repair.json");
        writeFileSync(cfgPath, JSON.stringify({ batchNudge: want }, null, 2) + "\n");
        ctx.ui.notify(`pi-edit-repair: batch nudge ${want ? "ON" : "OFF"} (${cfgPath})`, "info");
        return;
      }
      if (arg === "clear") {
        try {
          rmSync(join(agentDir(), "edit-repair", "telemetry.jsonl"), { force: true });
        } catch {
          // ignore
        }
        ctx.ui.notify("pi-edit-repair: telemetry cleared", "info");
        return;
      }
      const s = await summarize();
      const cfg = loadConfig();
      ctx.ui.notify(
        [
          `pi-edit-repair — nudge: ${cfg.batchNudge ? "ON" : "OFF"}`,
          `edit calls: ${s.total}, failures: ${s.failures} (${s.failureRate.toFixed(1)}%)`,
          `batch histogram: ${s.batchHistogram}`,
          `failure rate by batch: ${s.failureRateByBatch}`,
          `repair kinds: ${s.repairKinds}`,
          s.firstTs ? `period: ${s.firstTs} → ${s.lastTs}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        "info",
      );
    },
  });
}
