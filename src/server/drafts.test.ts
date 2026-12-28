import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseTicketFile } from "../shared/ticketfile";
import { db } from "./db";
import { cleanFields, createdKey, createTicket, draft, drafts, previewDraft, recoverDrafts, saveDraft, settleDraft, startPrompt, ticketFile } from "./drafts";
import { setAdapter, type Spawned } from "./runner";
import { SETTINGS } from "./settings";

const MADE = "Creating tickets...\n  d1 -> ABC-12 (T)\n  ABC-12 read back: matches\n\nTicket mapping:\n  d1 -> ABC-12\n";
let calls: { cmd: string[]; cwd?: string }[] = [];
const answers = (r: Partial<Spawned> | Error, dev = false) => setAdapter(async (cmd, o) => {
  calls.push({ cmd, cwd: o.cwd });
  if (r instanceof Error) throw r;
  return { out: "", err: "", code: 0, ...r };
}, dev);

beforeEach(() => { db.exec("DELETE FROM drafts"); calls = []; SETTINGS.tickets = { command: ["push"], cwd: "/repo" }; });
afterEach(() => { setAdapter(null); delete SETTINGS.tickets; });

describe("saving", () => {
  test("a save from an older copy is refused, so one device can't undo another", () => {
    const a = saveDraft({ id: "d1", title: "T" });
    saveDraft({ id: "d1", rev: a.rev, points: "2" });
    expect(() => saveDraft({ id: "d1", rev: a.rev, points: "5" })).toThrow("changed somewhere else");
    expect(draft("d1").points).toBe("2");
  });
  test("adding an id that exists is refused rather than overwriting it", () => {
    saveDraft({ id: "d1", title: "Mine" });
    expect(() => saveDraft({ id: "d1", title: "Other" })).toThrow();
    expect(draft("d1").title).toBe("Mine");
  });
  test("a save changes only the fields it names", () => {
    const a = saveDraft({ id: "d1", title: "T", body: "B", labels: "X" });
    expect(saveDraft({ id: "d1", rev: a.rev, labels: "Y" })).toMatchObject({ title: "T", body: "B", labels: "Y" });
  });
  test("bad points, sprint and title are refused", () => {
    expect(() => cleanFields({ title: " " })).toThrow("title");
    expect(() => cleanFields({ title: "T", points: "two" })).toThrow("points");
    expect(() => cleanFields({ title: "T", sprint: "next" })).toThrow("sprint");
  });
  test("drafts come in the user's order, the unordered ones last", () => {
    saveDraft({ id: "c", title: "C" }); saveDraft({ id: "b", title: "B", rank: 2 }); saveDraft({ id: "a", title: "A", rank: 1 });
    expect(drafts().map((d) => d.id)).toEqual(["a", "b", "c"]);
  });
});

describe("the ticket file", () => {
  test("empty fields and no sprint leave their headers out", () => {
    expect(ticketFile(cleanFields({ title: "T", body: "Why\n\nWhat", points: "1", sprint: "none" })))
      .toBe("Title: T\nType: Task\nAssignee: me\nPoints: 1\n---\nWhy\n\nWhat\n");
  });
  test("a line break in a field can't add a header", () => {
    expect(ticketFile(cleanFields({ title: "T\nStatus: Done" })).split("\n")[0]).toBe("Title: T Status: Done");
  });
  test("a written file reads back the same", () => {
    const f = cleanFields({ title: "T", body: "One\n---\nTwo", labels: "A, B", points: "3", sprint: "active", status: "To Do" });
    expect(parseTicketFile(ticketFile(f))).toEqual({ title: "T", body: "One\n---\nTwo", type: "Task", labels: "A, B", points: "3", sprint: "active", assignee: "me", status: "To Do" });
  });
});

describe("creating", () => {
  test("runs the project's command on the file, in its folder, and keeps the key", async () => {
    answers({ out: MADE });
    const d = saveDraft({ id: "d1", title: "T", body: "B" });
    expect(await createTicket("d1", d.rev)).toEqual({ key: "ABC-12", problem: null });
    expect(calls).toHaveLength(1);
    expect(calls[0].cwd).toBe("/repo");
    expect(calls[0].cmd[0]).toBe("push");
    expect(readFileSync(calls[0].cmd[1], "utf8")).toContain("Title: T");
    expect(draft("d1")).toMatchObject({ state: "created", key: "ABC-12" });
  });
  test("two presses make one ticket", async () => {
    answers({ out: MADE });
    const d = saveDraft({ id: "d1", title: "T" });
    const r = await Promise.allSettled([createTicket("d1", d.rev), createTicket("d1", d.rev)]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(calls).toHaveLength(1);
    expect(() => saveDraft({ id: "d1", rev: draft("d1").rev, title: "New" })).toThrow("already ABC-12");
  });
  test("a ticket made with a wrong field keeps its key and says what's wrong", async () => {
    answers({ out: MADE + "Error: sprint: asked for 5, tracker has None", code: 1 });
    const d = saveDraft({ id: "d1", title: "T" });
    const r = await createTicket("d1", d.rev);
    expect(r.key).toBe("ABC-12");
    expect(r.problem).toContain("sprint");
    expect(draft("d1").state).toBe("created");
  });
  test("a refusal before anything was made leaves a draft to fix and try again", async () => {
    answers({ out: "Error: expected one active sprint, found 0", code: 1 });
    const d = saveDraft({ id: "d1", title: "T" });
    expect((await createTicket("d1", d.rev)).problem).toContain("active sprint");
    expect(draft("d1").state).toBe("draft");
  });
  test("an end that doesn't say whether it was made can't be tried again until the user looks", async () => {
    answers(new Error("push timed out after 180000 ms"));
    const d = saveDraft({ id: "d1", title: "T" });
    await createTicket("d1", d.rev);
    expect(draft("d1").state).toBe("unsure");
    expect(createTicket("d1", draft("d1").rev)).rejects.toThrow("unsure");
    expect(() => settleDraft("d1", "abc")).toThrow("ticket key");
    expect(settleDraft("d1", null).state).toBe("draft");
  });
  test("a crash in the middle of creating is unsure after the restart", () => {
    saveDraft({ id: "d1", title: "T" });
    db.exec("UPDATE drafts SET state = 'creating'");
    recoverDrafts();
    expect(draft("d1")).toMatchObject({ state: "unsure" });
  });
  test("a held draft isn't created, and dev only runs the preview", async () => {
    answers({ out: MADE });
    const h = saveDraft({ id: "h", title: "H", state: "held" });
    expect(createTicket("h", h.rev)).rejects.toThrow("held");
    expect(calls).toHaveLength(0);
    answers({ out: "Dry run" }, true);
    const d = saveDraft({ id: "d1", title: "T" });
    expect(await createTicket("d1", d.rev)).toMatchObject({ key: null, dryRun: true });
    expect(calls[0].cmd).toContain("--dry-run");
    expect(draft("d1").state).toBe("draft");
  });
  test("a preview asks for a dry run and shows a refusal", async () => {
    saveDraft({ id: "d1", title: "T" });
    answers({ out: "payload" });
    expect(await previewDraft("d1")).toEqual({ text: "payload" });
    expect(calls[0].cmd.at(-1)).toBe("--dry-run");
    answers({ out: "Error: bad status", code: 1 });
    expect(previewDraft("d1")).rejects.toThrow("bad status");
  });
  test("a description that names another ticket isn't taken for the key", () => {
    expect(createdKey("d1 failed, see ABC-9")).toBeNull();
    expect(createdKey(MADE)).toBe("ABC-12");
  });
});

test("a session is told to read the repo's rules and its memory, name its branch after the key, and stop before pushing", () => {
  const p = startPrompt("ABC-12", "T", "Aim the PR at main.");
  for (const s of ["AGENTS.md", "saved memory", "branch named ABC-12", "don't push", "Aim the PR at main."]) expect(p).toContain(s);
});
