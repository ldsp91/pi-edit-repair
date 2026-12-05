/**
 * repair.ts — the core of pi-edit-repair.
 *
 * When an `edit` call fails with "Could not find edits[N]", the harness knows
 * two things the model does not: the exact text the model quoted (oldText) and
 * the current file on disk. This module compares them and turns the failure
 * into ground truth: the nearest region in the file, a diff of where the
 * quote drifted, and a whitespace-only flag when that is the whole problem.
 *
 * Pure functions + node:fs only, so it is testable outside pi.
 */
import { readFile } from "node:fs/promises";

export interface RepairMatch {
  /** Character offset of the matched window in the file. */
  start: number;
  end: number;
  /** 1-based line numbers. */
  startLine: number;
  endLine: number;
  /** 0..1 — similarity of the model's oldText to the file window. */
  sim: number;
  /** True when the only differences are whitespace/indentation. */
  whitespaceOnly: boolean;
  /** The file window that best matches oldText. */
  fileWindow: string;
}

export type RepairKind = "nearest" | "whitespace" | "partial" | "none" | "unavailable";

export interface RepairResult {
  kind: RepairKind;
  match: RepairMatch | null;
  note: string;
}

const MAX_FILE_CHARS = 500_000; // skip repair on huge files (logs, bundles)
const MAX_CANDIDATES = 40;
const SIM_NEAREST = 0.75;
const SIM_PARTIAL = 0.5;
const MAX_NOTE_LINES = 40;

// ---------------------------------------------------------------------------
// similarity
// ---------------------------------------------------------------------------

/** Trimmed-line LCS length, as a 0..1 ratio of the larger line count. */
function lineSim(aLines: string[], bLines: string[]): number {
  const a = aLines.map((l) => l.trim());
  const b = bLines.map((l) => l.trim());
  if (a.length === 0 && b.length === 0) return 1;
  const n = a.length;
  const m = b.length;
  // DP LCS
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp[0][0] / Math.max(n, m);
}

interface DiffLine {
  tag: " " | "-" | "+";
  text: string;
}

/** Line-based diff (LCS backtracking). "-" = oldText, "+" = file. */
function lineDiff(oldLines: string[], fileLines: string[]): DiffLine[] {
  const a = oldLines.map((l) => l.trim());
  const b = fileLines.map((l) => l.trim());
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ tag: " ", text: fileLines[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ tag: "-", text: oldLines[i] });
      i++;
    } else {
      out.push({ tag: "+", text: fileLines[j] });
      j++;
    }
  }
  while (i < n) out.push({ tag: "-", text: oldLines[i++] });
  while (j < m) out.push({ tag: "+", text: fileLines[j++] });
  return out;
}

// ---------------------------------------------------------------------------
// candidate matching
// ---------------------------------------------------------------------------

interface Candidate {
  start: number;
  sim: number;
  whitespaceOnly: boolean;
}

function trimmedLines(s: string): string[] {
  return s.split("\n").map((l) => l.trim());
}

/**
 * True when oldText and window have the same line count and every line is
 * equal after trimming — i.e. the only differences are whitespace/indentation.
 * The multiset variant tolerates extra (non-empty) lines in the file.
 */
function isWhitespaceOnly(oldText: string, win: string): boolean {
  if (oldText === win) return false;
  const a = trimmedLines(oldText);
  const b = trimmedLines(win);
  if (a.length === b.length) {
    return a.every((l, i) => l === b[i]);
  }
  const norm = (xs: string[]) => xs.filter((l) => l !== "").sort();
  const na = norm(a);
  const nb = norm(b);
  if (na.length !== nb.length) return false;
  return na.every((l, i) => l === nb[i]);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a skeleton regex from up to 4 non-empty lines of oldText. Lines are
 * joined with flexible whitespace so indentation drift in the file does not
 * break the anchor. Returns null when oldText has fewer than 2 usable lines.
 */
function skeletonRe(oldText: string): RegExp | null {
  const parts: string[] = [];
  for (const raw of oldText.split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    parts.push(escapeRe(t.slice(0, 24)));
    if (parts.length >= 4) break;
  }
  if (parts.length < 2) return null;
  return new RegExp(parts.join("\\s+"), "g");
}

/** Candidate start offsets: skeleton anchors, expanded left to line start. */
function candidates(file: string, oldText: string): number[] {
  const out: number[] = [];
  const re = skeletonRe(oldText);
  if (re) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(file)) !== null && out.length < MAX_CANDIDATES) {
      // expand left to the beginning of the line the match starts on
      let s = m.index;
      while (s > 0 && file[s - 1] !== "\n") s--;
      out.push(s);
      if (m.index === re.lastIndex) re.lastIndex++; // zero-width guard
    }
  }
  if (out.length === 0) {
    // short oldText: anchor on the first distinctive ~16-char fragment
    const firstLine = oldText.split("\n").map((l) => l.trim()).find((l) => l.length >= 8);
    if (firstLine) {
      const frag = escapeRe(firstLine.slice(0, 16));
      const re2 = new RegExp(frag, "g");
      let m2: RegExpExecArray | null;
      while ((m2 = re2.exec(file)) !== null && out.length < MAX_CANDIDATES) {
        let s = m2.index;
        while (s > 0 && file[s - 1] !== "\n") s--;
        out.push(s);
        if (m2.index === re2.lastIndex) re2.lastIndex++;
      }
    }
  }
  return out;
}

function lineStarts(file: string): number[] {
  const starts = [0];
  for (let i = 0; i < file.length; i++) {
    if (file[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineNoAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function findBestMatch(file: string, oldText: string): RepairMatch | null {
  const starts = lineStarts(file);
  let best: Candidate | null = null;
  const consider = (start: number) => {
    const win = file.slice(start, start + oldText.length);
    if (win.length < oldText.length * 0.5) return; // ran off the end
    const sim = lineSim(trimmedLines(oldText), trimmedLines(win));
    if (!best || sim > best.sim) best = { start, sim, whitespaceOnly: isWhitespaceOnly(oldText, win) };
  };
  for (const start of candidates(file, oldText)) consider(start);
  // skeleton anchors can miss when the region between their lines changed;
  // if nothing scored, fall back to a sliding-window scan of the whole file
  if (best && best.sim < SIM_PARTIAL) {
    const w = Math.max(200, Math.ceil(oldText.length * 2), Math.ceil(oldText.length * 1.5));
    for (let i = 0; i + w <= file.length; i += 50) consider(i);
  } else if (!best) {
    const w = Math.max(200, Math.ceil(oldText.length * 2));
    for (let i = 0; i + w <= file.length; i += 50) consider(i);
  }
  if (!best) return null;
  const end = Math.min(file.length, best.start + oldText.length);
  return {
    start: best.start,
    end,
    startLine: lineNoAt(starts, best.start),
    endLine: lineNoAt(starts, Math.max(best.start, end - 1)),
    sim: best.sim,
    whitespaceOnly: best.whitespaceOnly,
    fileWindow: file.slice(best.start, end),
  };
}

// ---------------------------------------------------------------------------
// note building
// ---------------------------------------------------------------------------

function clip(lines: string[], max: number): string {
  if (lines.length <= max) return lines.join("\n");
  return lines.slice(0, max).join("\n") + `\n… (${lines.length - max} more lines)`;
}

function formatDiff(oldText: string, fileWindow: string, maxLines: number): string {
  const diff = lineDiff(oldText.split("\n"), fileWindow.split("\n"));
  // keep only changed lines plus 2 context lines, capped
  const kept: DiffLine[] = [];
  diff.forEach((d, i) => {
    if (d.tag === " ") {
      const nearChange =
        diff.slice(Math.max(0, i - 2), i).some((x) => x.tag !== " ") ||
        diff.slice(i + 1, i + 3).some((x) => x.tag !== " ");
      if (nearChange) kept.push(d);
    } else {
      kept.push(d);
    }
  });
  const out = kept.map((d) => `${d.tag === "-" ? "- " : d.tag === "+" ? "+ " : "  "}${d.text.trim()}`);
  if (out.length > maxLines) {
    return out.slice(0, maxLines).join("\n") + `\n… (${out.length - maxLines} more changed lines)`;
  }
  return out.join("\n");
}

function buildNote(editIndex: number | null, path: string, file: string, match: RepairMatch | null, oldTextArg: string = ""): RepairResult {
  const idx = editIndex === null ? "" : `[${editIndex}]`;
  if (!match) {
    return {
      kind: "none",
      match: null,
      note:
        `💡 Edit repair — no close match for edits${idx} in the current file ` +
        `(file: ${path}). The region is not there as you quoted it — it changed since your last read, ` +
        `or the text was never in this file. Do not retry the same oldText; read the file first.`,
    };
  }
  const loc = `lines ${match.startLine}–${match.endLine}`;
  if (match.whitespaceOnly) {
    return {
      kind: "whitespace",
      match,
      note:
        `💡 Edit repair — edits${idx} matches ${loc} in the current file with whitespace-only differences: ` +
        `your indentation does not match the file's.\n` +
        `Copy the file's exact whitespace. The file at that location:\n` +
        clip(match.fileWindow.split("\n").map((l) => "  " + l), MAX_NOTE_LINES),
    };
  }
  if (match.sim >= SIM_NEAREST) {
    const diff = formatDiff(
      oldTextArg,
      match.fileWindow,
      12,
    );
    return {
      kind: "nearest",
      match,
      note:
        `💡 Edit repair — closest match for edits${idx} is at ${loc} (similarity ${match.sim.toFixed(2)}). ` +
        `Your quote drifted from the file:\n` +
        `  - lines = your oldText   + lines = the file now\n` +
        (diff.trim() ? clip(diff.split("\n"), 14) : "  (no line-level differences found)") +
        `\nFor the next attempt, copy the file's text verbatim, whitespace included.`,
    };
  }
  if (match.sim < SIM_PARTIAL) {
    return {
      kind: "none",
      match,
      note:
        `💡 Edit repair — no close match for edits${idx} in the current file (file: ${path}). ` +
        `The region is not there as you quoted it — it changed since your last read, ` +
        `or the text was never in this file. Do not retry the same oldText; read the file first.`,
    };
  }
  return {
    kind: "partial",
    match,
    note:
      `💡 Edit repair — only a partial match for edits${idx} at ${loc} (similarity ${match.sim.toFixed(2)}). ` +
      `The region has changed substantially.\n` +
      clip(match.fileWindow.split("\n").map((l) => "  " + l), MAX_NOTE_LINES) +
      `\nRead the file before retrying.`,
  };
}

/**
 * Main entry: read the file at `path` and repair the failed oldText.
 * `editIndex` is the failed edits[N] index, or null for un-indexed failures.
 */
export async function repairEdit(path: string, oldText: string, editIndex: number | null): Promise<RepairResult> {
  let file: string;
  try {
    file = await readFile(path, "utf8");
  } catch {
    return {
      kind: "unavailable",
      match: null,
      note: `💡 Edit repair — could not read ${path} (missing or unreadable). Verify the path before retrying.`,
    };
  }
  if (file.length > MAX_FILE_CHARS) {
    return {
      kind: "unavailable",
      match: null,
      note: `💡 Edit repair — file too large to diff (${(file.length / 1000).toFixed(0)}k chars). Re-read the relevant region before retrying.`,
    };
  }
  // an exact match means the file changed between the tool's check and our read
  if (oldText && file.includes(oldText)) {
    return {
      kind: "unavailable",
      match: null,
      note: "💡 Edit repair — the quoted text is in the file now; the file changed after the failed attempt. Retry the edit.",
    };
  }
  const match = findBestMatch(file, oldText);
  return buildNote(editIndex, path, file, match, oldText);
}
