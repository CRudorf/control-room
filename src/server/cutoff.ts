// A turn that a lost connection cut off: the network dropped or the Mac slept while Claude was answering.
// Claude Code ends the turn and waits, and herdr reports that like any finish. This reads the error off the
// end of the transcript, and tells the session to continue once Claude's API answers again.
// Login errors and usage limits are left alone: another prompt can't fix those.
import { existsSync, statSync } from "node:fs";
import type { Agent, WorkItem } from "../shared/types";
import { load, save } from "./db";
import { herdrState, sendToAgent } from "./herdr";
import { transcriptPath } from "./tasks";
import { tail } from "./turns";

/** Prompts one cut-off task gets before the user is told instead. */
export const MAX_TRIES = 3;
/** Quiet time after the error: the session can go on by itself, and the user can be there typing. */
export const SETTLE_MS = 60_000;
/** Between two tries. */
export const RETRY_MS = 5 * 60_000;
/** An older cut-off is the user's call: the work may have moved on without this session. */
export const STALE_MS = 24 * 3600_000;
const EVERY_MS = 60_000;

export type Cut = { at: string; why: string };
/** What a session has been sent since it was last cut off. */
export type Tries = { n: number; at: number };

/** The connection error a transcript ends on, or null when anything came after it. */
export function cutIn(jsonl: string): Cut | null {
  for (const l of jsonl.split("\n").reverse()) {
    if (!l.trim()) continue;
    let e: any;
    try { e = JSON.parse(l); } catch { continue; }
    if ((e.type !== "assistant" && e.type !== "user") || e.isSidechain) continue;
    if (e.type !== "assistant" || !e.isApiErrorMessage || e.error !== "server_error") return null;
    const said = (Array.isArray(e.message?.content) ? e.message.content : []).map((b: any) => b?.text ?? "").join(" ");
    return { at: e.timestamp ?? "", why: said.replace(/^API Error:\s*/, "").split(/\.\s/)[0].trim().replace(/\.$/, "") || "the connection dropped" };
  }
  return null;
}

/** What to do about a cut-off now: send a prompt, wait, or leave it to the user. */
export function nextStep(cut: Cut, tries: Tries | undefined, now: number): "resume" | "wait" | "leave" {
  const at = Date.parse(cut.at);
  if (Number.isNaN(at) || now - at > STALE_MS) return "leave";
  // The last try gets the same time as the others before the user hears it failed.
  if (tries && now - tries.at < RETRY_MS) return "wait";
  if ((tries?.n ?? 0) >= MAX_TRIES) return "leave";
  return now - at < SETTLE_MS ? "wait" : "resume";
}

export const resumePrompt = (cut: Cut) =>
  `The connection to Claude dropped before you finished your last turn (${cut.why}). Check what is already done, then continue where you left off. If you were waiting for my go-ahead, keep waiting for it.`;

// ---------- the sessions on the board ----------
// session → its tries, kept across restarts.
const tried = new Map<string, Tries>(Object.entries(load<Record<string, Tries>>("cutoff_tries") ?? {}));
const keep = () => save("cutoff_tries", Object.fromEntries(tried));

// Each transcript's end is read again only when the file grew.
const seen = new Map<string, { size: number; cut: Cut | null }>();
function cutOf(a: Agent, pathOf: (a: Agent) => string | null): Cut | null {
  // Another machine's transcripts aren't on this Mac.
  if (a.machine || !a.session || a.status === "working" || a.status === "blocked") return null;
  const path = pathOf(a);
  if (!path || !existsSync(path)) return null;
  const size = statSync(path).size, was = seen.get(path);
  if (was?.size === size) return was.cut;
  const cut = cutIn(tail(path, 256 * 1024));
  seen.set(path, { size, cut });
  return cut;
}

/** The agent, with its cut-off and whether the control room still means to resume it. */
export function withCutOff(a: Agent, now = Date.now(), pathOf: (a: Agent) => string | null = transcriptPath): Agent {
  const cut = cutOf(a, pathOf);
  return cut ? { ...a, cutOff: { ...cut, resumes: nextStep(cut, tried.get(a.session!), now) !== "leave" } } : a;
}

/** Whether Claude's API answers at all; the status doesn't matter. */
async function reachable(): Promise<boolean> {
  try {
    await fetch(process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com", { method: "HEAD", signal: AbortSignal.timeout(5000) });
    return true;
  } catch { return false; }
}

type Io = { now: number; all: Agent[]; reachable: () => Promise<boolean>; send: (pane: string, text: string, item: string) => Promise<void> };
let lastAt = 0, running = false;

/** Resumes the cut-off sessions that are due. Runs at most once a minute from publish(). */
export function resumeCutOff(items: WorkItem[]) {
  const now = Date.now();
  if (running || now - lastAt < EVERY_MS) return;
  lastAt = now;
  running = true;
  void resumeDue(items, { now, all: herdrState().agents, reachable, send: (pane, text, item) => sendToAgent(pane, text, item, "cut off") })
    .catch((e) => console.log("resuming cut-off sessions failed:", (e as Error).message))
    .finally(() => { running = false; });
}

export async function resumeDue(items: WorkItem[], io: Io): Promise<void> {
  const due: { a: Agent; cut: Cut; item: string }[] = [];
  for (const it of items) for (const a of it.agents) {
    if (!a.session || a.status === "working" || a.status === "blocked") continue;
    if (!a.cutOff) { if (tried.delete(a.session)) keep(); continue; } // it got to the end of a turn
    if (it.lane === "parked" || nextStep(a.cutOff, tried.get(a.session), io.now) !== "resume") continue;
    // Someone else took over in the same folder: two sessions would write over each other.
    if (io.all.some((b) => b.pane !== a.pane && b.cwd === a.cwd && b.status === "working")) continue;
    due.push({ a, cut: a.cutOff, item: it.id });
  }
  // Offline, no try is used up.
  if (!due.length || !(await io.reachable())) return;
  for (const { a, cut, item } of due) {
    tried.set(a.session!, { n: (tried.get(a.session!)?.n ?? 0) + 1, at: io.now });
    keep();
    await io.send(a.pane, resumePrompt(cut), item).catch((e) => console.log(`resuming ${a.pane} failed:`, (e as Error).message));
  }
}
