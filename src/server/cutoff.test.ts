import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, WorkItem } from "../shared/types";
import { cutIn, MAX_TRIES, nextStep, resumeDue, RETRY_MS, SETTLE_MS, STALE_MS, withCutOff } from "./cutoff";
import { db } from "./db";
import { decide } from "./notify";
import { qualityRecords } from "./shipped";
import { groupWorkItems } from "./workitems";

const AT = "2030-01-02T12:00:00.000Z", T = Date.parse(AT), MIN = 60_000;
const line = (o: object) => JSON.stringify(o);
const user = (text: string) => line({ type: "user", timestamp: AT, message: { content: text } });
const said = (text: string) => line({ type: "assistant", timestamp: AT, message: { content: [{ type: "text", text }] } });
const failed = (text: string, error = "server_error", over: object = {}) => line({ type: "assistant", timestamp: AT, isApiErrorMessage: true, error, message: { content: [{ type: "text", text }] }, ...over });
const OFFLINE = failed("API Error: Can't reach the API server (ENOTFOUND)");
const SLEPT = failed("API Error: Your computer went to sleep mid-response. The response above may be incomplete.");

const agent = (over: Partial<Agent> = {}): Agent => ({
  pane: "w1:p1", tab: "w1:t1", workspace: "w1", name: "cr-widgets-7", label: "agent task-x", title: "", workspaceLabel: "ws", status: "idle",
  cwd: "/tmp/cut-off", repo: "widgets", branch: "abc-1", session: "s1", focused: false, seq: 4, finishedSeq: 4, ...over,
});

describe("cutIn", () => {
  test("a transcript that ends on a connection error, whatever bookkeeping follows it", () => {
    expect(cutIn([user("go"), said("on it"), OFFLINE, line({ type: "last-prompt" }), line({ type: "cost-state" }), ""].join("\n")))
      .toEqual({ at: AT, why: "Can't reach the API server (ENOTFOUND)" });
    expect(cutIn([user("go"), SLEPT].join("\n"))?.why).toBe("Your computer went to sleep mid-response");
  });
  test("not when the session went on, or someone answered it", () => {
    expect(cutIn([OFFLINE, said("done")].join("\n"))).toBeNull();
    expect(cutIn([OFFLINE, user("continue")].join("\n"))).toBeNull();
    expect(cutIn("")).toBeNull();
  });
  test("not a login error or a usage limit: a prompt can't fix those", () => {
    expect(cutIn(failed("Login reached its time limit · Please run /login", "authentication_failed"))).toBeNull();
    expect(cutIn(failed("You've hit your 5-hour limit", "rate_limit"))).toBeNull();
  });
  test("a subagent's error isn't the session's", () => {
    expect(cutIn([said("done"), failed("API Error: Connection lost mid-response.", "server_error", { isSidechain: true })].join("\n"))).toBeNull();
  });
});

describe("nextStep", () => {
  const cut = { at: AT, why: "x" };
  test("waits a minute, then resumes; a day later it's the user's", () => {
    expect(nextStep(cut, undefined, T + SETTLE_MS - 1)).toBe("wait");
    expect(nextStep(cut, undefined, T + SETTLE_MS)).toBe("resume");
    expect(nextStep(cut, undefined, T + STALE_MS + 1)).toBe("leave");
  });
  test("tries are spaced, and the last one gets its time before the user is told", () => {
    expect(nextStep(cut, { n: 1, at: T + MIN }, T + 2 * MIN)).toBe("wait");
    expect(nextStep(cut, { n: 1, at: T + MIN }, T + MIN + RETRY_MS)).toBe("resume");
    expect(nextStep(cut, { n: MAX_TRIES, at: T + MIN }, T + 2 * MIN)).toBe("wait");
    expect(nextStep(cut, { n: MAX_TRIES, at: T + MIN }, T + MIN + RETRY_MS)).toBe("leave");
  });
});

describe("resumeDue", () => {
  const cutOff = { at: AT, why: "the network", resumes: true };
  const item = (agents: Agent[], lane: WorkItem["lane"] = "waiting") => ({ id: "i1", lane, agents }) as WorkItem;
  let sent: string[] = [];
  const io = (now: number, over: object = {}) => ({ now, all: [] as Agent[], reachable: async () => true, send: async (pane: string, text: string) => void sent.push(`${pane} ${text}`), ...over });
  // An agent that ends a turn clears its tries.
  afterEach(async () => { sent = []; await resumeDue([item([agent()])], io(T)); });

  test("prompts a cut-off session once, then again only after the gap, and stops at the limit", async () => {
    const it = [item([agent({ cutOff })])];
    await resumeDue(it, io(T + MIN));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("continue where you left off");
    expect(sent[0]).toContain("the network");
    await resumeDue(it, io(T + 2 * MIN));
    expect(sent).toHaveLength(1);
    for (let k = 1; k < 6; k++) await resumeDue(it, io(T + MIN + k * RETRY_MS));
    expect(sent).toHaveLength(MAX_TRIES);
  });
  test("a turn that ends well gives the session its tries back", async () => {
    const it = [item([agent({ cutOff })])];
    for (let k = 0; k < 4; k++) await resumeDue(it, io(T + MIN + k * RETRY_MS));
    await resumeDue([item([agent()])], io(T + 30 * MIN));
    await resumeDue(it, io(T + 31 * MIN));
    expect(sent).toHaveLength(MAX_TRIES + 1);
  });
  test("offline: nothing is sent, and no try is used up", async () => {
    const it = [item([agent({ cutOff })])];
    for (let k = 0; k < 5; k++) await resumeDue(it, io(T + MIN + k * RETRY_MS, { reachable: async () => false }));
    expect(sent).toHaveLength(0);
    await resumeDue(it, io(T + 60 * MIN));
    expect(sent).toHaveLength(1);
  });
  test("never a parked item, a working session, or a folder another session took over", async () => {
    await resumeDue([item([agent({ cutOff })], "parked")], io(T + MIN));
    await resumeDue([item([agent({ cutOff, status: "working" })])], io(T + MIN));
    await resumeDue([item([agent({ cutOff })])], io(T + MIN, { all: [agent({ pane: "w1:p2", status: "working" })] }));
    expect(sent).toHaveLength(0);
  });
});

describe("on the board", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cr-cutoff-")), "s.jsonl"), a = agent();
  const write = (...l: string[]) => writeFileSync(path, l.join("\n") + "\n");
  const on = (x: Agent, now: number) => withCutOff(x, now, () => path).cutOff;

  test("the agent carries its cut-off, and drops it once the transcript goes on", () => {
    write(user("go"), OFFLINE);
    expect(on(a, T + MIN)).toMatchObject({ at: AT, resumes: true });
    expect(on(a, T + STALE_MS + 1)?.resumes).toBe(false);
    expect(on({ ...a, status: "working" }, T)).toBeUndefined();
    expect(on({ ...a, machine: "box" }, T)).toBeUndefined();
    write(user("go"), OFFLINE, user("continue"), said("all done"));
    expect(on(a, T + MIN)).toBeUndefined();
  });

  const note = (x: Agent) => decide(groupWorkItems([], [x]), new Set(), "http://x/").notes.map((n) => [n.body, n.loud]);
  test("while it will resume, it's not the user's turn and not news", () => {
    const x = { ...a, cutOff: { at: AT, why: "the network", resumes: true } };
    const [it] = groupWorkItems([], [x]);
    expect(it.lane).toBe("waiting");
    expect(it.why).toContain("cut off, will resume");
    expect(note(x)).toEqual([]);
    // Still there after a restart, which forgets which finishes were seen.
    expect(groupWorkItems([], [{ ...x, finishedSeq: null }])).toHaveLength(1);
  });
  test("once it won't, it's in My turn with the error, never as finished", () => {
    const x = { ...a, cutOff: { at: AT, why: "the network", resumes: false } };
    const [it] = groupWorkItems([], [x]);
    expect(it.lane).toBe("mine");
    expect(it.why).toBe("agent cr-widgets-7 was cut off: the network");
    expect(note(x)).toEqual([["agent cr-widgets-7 was cut off: the network", true]]);
  });

  test("a resume isn't the user stepping in", () => {
    const add = (trigger: string) => db.query("INSERT INTO action_records (at, action, trigger, result) VALUES ('2031-01-01T00:00:00Z', 'message-agent', ?, 'sent')").run(trigger);
    add("cut off");
    add("agent pane");
    expect(qualityRecords("2031-01-01")).toHaveLength(1);
  });
});
