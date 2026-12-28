// Drafts (GLOSSARY: Draft): tickets written before they are in the tracker. The user edits one here, sees
// what would be sent, and creates it. The project's own ticket command does the creating (Settings.tickets,
// ADR 0007): it takes a ticket file and prints the new key. One copy of every draft, in this database, so
// each device that opens the control room sees the same one; a save from an old copy is refused.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TicketDraft, DraftFields, DraftsView } from "../shared/types";
import { STATE_DIR } from "./config";
import { db } from "./db";
import { projectRepos } from "./repos";
import { isDev, note, run, type Ctx } from "./runner";
import { SETTINGS } from "./settings";

db.exec(`CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY, rev INTEGER NOT NULL, state TEXT NOT NULL, key TEXT, problem TEXT, fields TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);

type Row = { id: string; rev: number; state: TicketDraft["state"]; key: string | null; problem: string | null; fields: string; created_at: string; updated_at: string };
export const BLANK: DraftFields = { title: "", body: "", type: "Task", labels: "", points: "", sprint: "none", assignee: "me", status: "", repo: "", rank: null, note: "" };

const toDraft = (r: Row): TicketDraft => ({ ...BLANK, ...JSON.parse(r.fields), id: r.id, rev: r.rev, state: r.state, key: r.key, problem: r.problem, updatedAt: r.updated_at });
const byRank = (a: TicketDraft, b: TicketDraft) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.title.localeCompare(b.title);
const now = () => new Date().toISOString();

export const drafts = (): TicketDraft[] => db.query<Row, []>("SELECT * FROM drafts").all().map(toDraft).sort(byRank);
export function draft(id: string): TicketDraft {
  const r = db.query<Row, [string]>("SELECT * FROM drafts WHERE id = ?").get(id);
  if (!r) throw new Error("no such draft");
  return toDraft(r);
}

export const draftsView = (): DraftsView => ({
  drafts: drafts(), repos: projectRepos(), repo: SETTINGS.tickets?.repo ?? null, canCreate: !!SETTINGS.tickets?.command?.length, dev: isDev(),
  statuses: SETTINGS.tickets?.statuses ?? [], types: SETTINGS.tickets?.types ?? ["Task", "Story", "Bug"], labels: SETTINGS.tickets?.labels ?? [],
});

/** A ticket file's headers are one line each, so a value can't carry a line break into the next header. */
export function cleanFields(f: Partial<DraftFields>, was: DraftFields = BLANK): DraftFields {
  const out = { ...was };
  const line = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  for (const k of ["title", "type", "labels", "points", "sprint", "assignee", "status", "repo"] as const) if (f[k] !== undefined) out[k] = line(f[k]);
  for (const k of ["body", "note"] as const) if (f[k] !== undefined) out[k] = String(f[k] ?? "").replace(/\r\n/g, "\n").trim();
  if (f.rank !== undefined) out.rank = f.rank === null ? null : Number(f.rank);
  if (!out.title) throw new Error("a draft needs a title");
  if (out.points && !(Number(out.points) >= 0)) throw new Error("points must be a number");
  if (out.sprint !== "none" && out.sprint !== "active" && !/^\d+$/.test(out.sprint)) throw new Error("the sprint is active, none or a sprint id");
  if (out.rank !== null && !Number.isFinite(out.rank)) throw new Error("the order must be a number");
  return out;
}

/** Adds a draft, or saves one the caller read at `rev`. A save from an older copy is refused, so two devices can't undo each other. */
export function saveDraft(f: Partial<DraftFields> & { id?: string; rev?: number; state?: "draft" | "held" }): TicketDraft {
  const at = now();
  if (!f.id || !db.query("SELECT 1 FROM drafts WHERE id = ?").get(f.id)) {
    if (f.rev !== undefined) throw new Error("no such draft");
    const id = f.id ?? crypto.randomUUID().slice(0, 8);
    if (!/^[a-z0-9-]{1,60}$/.test(id)) throw new Error("the id is lowercase letters, digits and dashes");
    db.query("INSERT INTO drafts (id, rev, state, fields, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?)")
      .run(id, f.state === "held" ? "held" : "draft", JSON.stringify(cleanFields(f)), at, at);
    return draft(id);
  }
  const was = draft(f.id);
  if (was.rev !== f.rev) throw new Error("it changed somewhere else since you opened it: reload to see the newer copy");
  if (was.state !== "draft" && was.state !== "held") throw new Error(was.key ? `it is already ${was.key}` : "it is being created");
  const { id, rev, state, key, problem, updatedAt, ...old } = was;
  const r = db.query("UPDATE drafts SET rev = rev + 1, state = ?, problem = NULL, fields = ?, updated_at = ? WHERE id = ? AND rev = ?")
    .run(f.state ?? state, JSON.stringify(cleanFields(f, old)), at, id, rev);
  if (!r.changes) throw new Error("it changed somewhere else since you opened it: reload to see the newer copy");
  return draft(id);
}

/** The ticket file the command reads: header lines, a line of dashes, then the description in Markdown. */
export function ticketFile(d: DraftFields): string {
  const head: [string, string][] = [["Title", d.title], ["Type", d.type], ["Labels", d.labels], ["Assignee", d.assignee], ["Points", d.points],
    ["Sprint", d.sprint === "none" ? "" : d.sprint], ["Status", d.status]];
  return `${head.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n${d.body}\n`;
}

/** The key the command printed for the ticket it made: the last `-> ABC-12` line. */
export const createdKey = (out: string): string | null => [...out.matchAll(/->\s+([A-Z][A-Z0-9]+-\d+)\b/g)].at(-1)?.[1] ?? null;

async function command(d: TicketDraft, dry: boolean) {
  const t = SETTINGS.tickets;
  if (!t?.command?.length) throw new Error("this project has no ticket command in its settings");
  const dir = join(STATE_DIR, "tickets");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${d.id}.txt`);
  writeFileSync(file, ticketFile(d));
  return run([...t.command, file, ...(dry ? ["--dry-run"] : [])], { cwd: t.cwd, timeoutMs: 180_000 });
}

const tailOf = (r: { out: string; err: string }) => `${r.out}\n${r.err}`.trim().split("\n").slice(-6).join("\n").slice(0, 800);

/** What the command would send, resolved by the tracker. Creates nothing. */
export async function previewDraft(id: string): Promise<{ text: string }> {
  const r = await command(draft(id), true);
  if (r.code !== 0) throw new Error(tailOf(r));
  return { text: r.out.trim() };
}

/**
 * Creates the ticket, once. The draft is `creating` while the command runs, so a second press is refused. When the
 * command ends with no key and without saying that nothing was made, the draft is `unsure`: the user looks in the
 * tracker and says which it was. Dev runs the preview and changes nothing.
 */
export async function createTicket(id: string, rev: number): Promise<{ key: string | null; problem: string | null; dryRun?: boolean }> {
  const d = draft(id);
  const ctx: Ctx = { item: d.key ?? id, trigger: "drafts" };
  if (isDev()) {
    await previewDraft(id);
    note(ctx, "ticket-create", d.title, "dry run", { detail: { file: ticketFile(d) } });
    return { key: null, problem: null, dryRun: true };
  }
  if (!SETTINGS.tickets?.command?.length) throw new Error("this project has no ticket command in its settings");
  const claim = db.query("UPDATE drafts SET state = 'creating', rev = rev + 1, problem = NULL, updated_at = ? WHERE id = ? AND rev = ? AND state = 'draft'").run(now(), id, rev);
  if (!claim.changes) throw new Error(d.key ? `it is already ${d.key}` : d.state !== "draft" ? `it is ${d.state}` : "it changed somewhere else since you opened it: reload to see the newer copy");
  const end = (state: TicketDraft["state"], key: string | null, problem: string | null) => {
    db.query("UPDATE drafts SET state = ?, key = ?, problem = ?, rev = rev + 1, updated_at = ? WHERE id = ?").run(state, key, problem, now(), id);
    note({ ...ctx, item: key ?? ctx.item }, "ticket-create", d.title, key ? (problem ? `${key}, with a problem` : key) : `failed: ${problem}`, { detail: { problem, file: ticketFile(d) } });
    return { key, problem };
  };
  let r: Awaited<ReturnType<typeof command>>;
  try { r = await command(d, false); }
  catch (e) {
    return end("unsure", null, `The ticket command didn't finish (${(e as Error).message}), so the ticket may exist.`);
  }
  const key = createdKey(r.out);
  if (key) return end("created", key, r.code === 0 ? null : tailOf(r));
  // It never reached the step that creates, or the tracker refused it.
  if (r.code !== 0 && (!/creating tickets/i.test(r.out) || /no tickets were created/i.test(r.out))) return end("draft", null, tailOf(r));
  return end("unsure", null, `The ticket command printed no key, so the ticket may exist. ${tailOf(r)}`);
}

/** The user looked in the tracker: the ticket is `key`, or it was never made. */
export function settleDraft(id: string, key: string | null): TicketDraft {
  const d = draft(id);
  if (d.state !== "unsure") throw new Error("only a draft that may have been created needs this");
  if (key !== null && !/^[A-Z][A-Z0-9]+-\d+$/.test(key)) throw new Error("that isn't a ticket key");
  db.query("UPDATE drafts SET state = ?, key = ?, problem = NULL, rev = rev + 1, updated_at = ? WHERE id = ?").run(key ? "created" : "draft", key, now(), id);
  note({ item: key ?? id, trigger: "drafts" }, "ticket-settle", d.title, key ?? "was not created");
  return draft(id);
}

/** A restart in the middle of a create leaves nobody to finish it. */
export function recoverDrafts() {
  db.query("UPDATE drafts SET state = 'unsure', rev = rev + 1, problem = 'The control room stopped while the ticket was being created, so it may exist.' WHERE state = 'creating'").run();
}

/** What a session started from a draft is told. The ticket and the repo's own rules say the rest. */
export function startPrompt(key: string, title: string, hint = SETTINGS.tickets?.startHint): string {
  return `Implement ${key}: ${title}

Before you change anything:
1. Read this repo's CLAUDE.md or AGENTS.md and the rules it points to, and your saved memory for this repo. Follow both for the whole task.
2. Read ${key} itself, with the repo's own ticket tool or skill if it has one. Check what it says about the code against the code as it is now, and tell me where it is wrong.

You are in your own worktree. Cut a branch named ${key} off the latest default branch and do the work there. Write the tests the ticket asks for, and see them fail without the change.

Commit locally and don't push. Then show me what changed, how you checked it and what you did not check, and wait for my go-ahead to push and open a pull request.${hint ? `\n\n${hint}` : ""}`;
}
