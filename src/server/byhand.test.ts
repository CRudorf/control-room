// A machine where only the user starts work: nothing automatic touches its sessions or their work items.
import { describe, expect, test } from "bun:test";
import type { Agent, Feedback, PrRow } from "../shared/types";
import { handOn, lastKnown } from "../shared/hands";
import { conflictsDue } from "./broken";
import { decide, views, type Loops } from "./cycle";
import { forMachine, planStart } from "./handoff";
import { draftsFile } from "./review";
import { tellsFor } from "./tellagents";
import { applyIdleAgents, groupWorkItems, quietAgentsByKey } from "./workitems";

const fb: Feedback = { kind: "thread", who: "pat", bot: false, url: "https://github.com/acme/widgets/pull/7#r1", at: "2030-01-02T00:00:00Z", body: "rename this", where: "src/a.ts:3", thread_id: "T1" } as Feedback;
const pr = (over: Partial<PrRow> = {}): PrRow => ({
  repo: "acme/widgets", number: 7, title: "ABC-1: a change", url: "https://github.com/acme/widgets/pull/7", author: "me", draft: false,
  updated: "2030-01-01T00:00:00Z", checks: "success", pending_reviewers: [], branch: "abc-1-change", base: "main", head: "h1", id: "PR_7",
  merge_state: "BLOCKED", can_merge: "needs approval", review_decision: null, last_activity: "2030-01-01T00:00:00Z", role: "mine",
  state: "address", feedback: [fb], rerequest: [], mark: null, superseded: null, ...over,
});
const agent = (over: Partial<Agent> = {}): Agent => ({
  pane: "pc/w1:p1", tab: "pc/w1:t1", workspace: "pc/w1", machine: "pc", name: "cr-widgets-7", label: "agent widgets#7", title: "", workspaceLabel: "ws", status: "idle",
  cwd: "C:\\x", repo: "widgets", branch: "abc-1-change", session: null, focused: false, seq: 1, finishedSeq: null, ...over,
});
const loop = (a: Agent[]) => decide(groupWorkItems([pr()], a), {} as Loops, { now: Date.parse("2030-01-03T00:00:00Z"), reports: new Map(), risk: () => [], first: false, lowMemory: false });

describe("a by-hand machine's session", () => {
  test("keeps the review loop off its work item, even idle or out of reach; any other machine's idle session gets the round", () => {
    expect(loop([agent()]).steps).toHaveLength(1);
    expect(loop([agent({ byHand: true })]).steps).toEqual([]);
    expect(loop(lastKnown([agent({ byHand: true, status: "working" })])).steps).toEqual([]);
    const items = groupWorkItems([pr()], [agent({ byHand: true })]);
    expect(views(items, loop([agent({ byHand: true })]).loops).get("acme/widgets#7")?.why).toBe("loop waiting: you have it on pc");
  });
  test("is never told about feedback, and its conflict starts no agent", () => {
    const tells = (a: Agent) => tellsFor(groupWorkItems([pr()], [a]), new Set()).tells.length;
    expect([tells(agent()), tells(agent({ byHand: true }))]).toEqual([1, 0]);
    const due = (a: Agent) => conflictsDue(groupWorkItems([pr({ merge_state: "DIRTY" })], [a]), {}).length;
    expect([due(agent()), due(agent({ byHand: true }))]).toEqual([1, 0]);
  });
  test("out of reach, one that only names an issue still holds that issue's row", () => {
    const gone = lastKnown([agent({ label: "agent ABC-9", name: "cr-abc-9", branch: "main", byHand: true, status: "working" })]);
    const items = applyIdleAgents(groupWorkItems([pr()], gone), new Map([["ABC-9", gone]]), new Map(), new Set(["ABC"]));
    expect(items.find((i) => i.key === "ABC-9")?.agents[0]).toMatchObject({ away: true, byHand: true, machine: "pc" });
  });
  test("out of reach counts as quiet, whatever it was doing", () => {
    const quiet = (a: Agent[]) => quietAgentsByKey(a, { keyOfRef: () => "ABC-9" }).size;
    const busy = agent({ status: "working" });
    expect([quiet([busy]), quiet(lastKnown([busy]))]).toEqual([0, 1]);
  });
  test("handOn finds it among the item's sessions", () => {
    expect(handOn({ agents: [agent({ machine: null })] })).toBeNull();
    expect(handOn({ agents: [agent({ machine: null }), agent({ byHand: true })] })?.machine).toBe("pc");
  });
});

describe("one session per work item over both computers", () => {
  const req = { item: "abc-1", pr: "acme/widgets#7", kind: "custom" as const };
  test("a busy session on the other computer refuses the start and says where it is", () => {
    expect(planStart(req, [agent({ status: "working" })])).toEqual({ refuse: "cr-widgets-7 is working on this on pc. Wait for it, or send it a message." });
    expect(planStart({ ...req, machine: "pc" }, [agent({ status: "working", machine: null })])).toEqual({ refuse: "cr-widgets-7 is working on this on the board's computer. Wait for it, or send it a message." });
  });
  test("an idle one there isn't taken over from here, and is reused when that computer is picked", () => {
    expect(planStart(req, [agent()])).toEqual({ open: true });
    expect(planStart({ ...req, machine: "pc" }, [agent()])).toEqual({ reuse: { pane: "pc/w1:p1", fresh: false } });
  });
  test("one that can't be reached refuses from either computer, and New tab still opens", () => {
    const gone = lastKnown([agent()]);
    expect("refuse" in planStart(req, gone)).toBe(true);
    expect("refuse" in planStart({ ...req, machine: "pc" }, gone)).toBe(true);
    expect(planStart({ ...req, newSession: true }, gone)).toEqual({ open: true });
  });
});

describe("a start on another machine carries what it needs", () => {
  const deps = { feedback: async (ref: string) => `feedback on ${ref}, costs $& more`, drafts: () => '{"findings":[]}' };
  const req = { item: "abc-1", repo: "widgets", pr: "acme/widgets#7", kind: "feedback" as const, prompt: "", edited: false };
  test("the feedback prompt is written here, since its script isn't there", async () => {
    const r = await forMachine({ ...req, prompt: "First:\nRun `~/.claude/scripts/prs.py prompt acme/widgets#7` and follow the prompt it prints." }, "pc", deps);
    expect(r.prompt).toBe("First:\nfeedback on acme/widgets#7, costs $& more");
  });
  test("self-review findings travel in the prompt, not as a path", async () => {
    const r = await forMachine({ ...req, kind: "fixreview" as never, prompt: `Findings in \`${draftsFile(req.pr)}\`; read it.` }, "pc", deps);
    expect(r.prompt).toContain('{"findings":[]}');
    expect(r.prompt).not.toContain(draftsFile(req.pr));
  });
  test("a review is refused", async () => {
    await expect(forMachine({ ...req, kind: "review" }, "pc", deps)).rejects.toThrow("can't run on pc");
  });
});
