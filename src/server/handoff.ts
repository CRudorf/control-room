import { read } from "./runner";
import { pathKey, within } from "./paths";
// Starting an agent on a work item: a new herdr tab in the repo's workspace, Claude in a fresh
// worktree, and the user's prompt; or the same prompt in a session already open on the item, with its
// context kept or cleared first. Mirrors scripts/review-handoff.sh (herdr control surface research).
// A start can name another machine from Settings: the tab opens in that machine's herdr, in its clone.
import { agentEnv, agentEnvLine, assertInProject, repoPath, repoPathText } from "./repos";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HandoffTask, ItemNote, WorkItem } from "../shared/types";
import { notesFor, notesPrompt } from "./notes";
import { brokenFor, brokenPrompt } from "./broken";
import { recipeFor, recipePrompt } from "./recipe";
import { DEV, PRS, PYTHON, ROOT } from "./config";
import { db } from "./db";
import { note } from "./runner";
import { herdrState, onWhich, promptedByBoard, requestFor, requestOn, unprompted } from "./herdr";
import { type Machine } from "./settings";
import { isWindows, machine as machineNamed, remotePath, reposRoot, unready } from "./machines";
import { DELTA_MARK, draftsFile, openFindings, personasFor, readDrafts, reviewPrompt, reviewStart } from "./review";
import { finishLine, rememberTask, taskForStart } from "./tasks";
import { pushRule } from "./tellagents";

const short = (repo: string) => repo.split("/").pop()!;
const slug = (s: string, n = 20) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, n).replace(/-$/, "");

/** The tasks a PR offers, most pressing first, each with a prompt the user can edit before starting. */
export function tasksFor(it: WorkItem): HandoffTask[] {
  const out: HandoffTask[] = [];
  for (const p of it.prs.filter((p) => p.role === "mine")) {
    const ref = `${p.repo}#${p.number}`;
    const where = `PR ${ref} ("${p.title}"), branch \`${p.branch}\` into \`${p.base}\`. The repo is cloned at ${repoPathText(p.repo)}; work in your worktree.`;
    const branch = `Check out \`${p.branch}\` in your worktree (\`git fetch origin ${p.branch} && git switch ${p.branch}\`; if it's checked out in another worktree, work from that one instead).`;
    if (p.merge_state === "DIRTY")
      out.push({ kind: "conflicts", pr: ref, label: `Fix conflicts on #${p.number}`, prompt:
        `${where}\n\nIt conflicts with \`${p.base}\`. ${branch} Merge \`origin/${p.base}\` into it (merge, not rebase), resolve the conflicts keeping both sides' intent, and run the checks that cover the files you touched.\n\nCommit locally and don't push. Then show me each conflict and how you resolved it, and wait for my go-ahead to push.` });
    if (p.checks === "failure" || p.checks === "error")
      out.push({ kind: "ci", pr: ref, label: `Fix CI on #${p.number}`, prompt:
        `${where}\n\nCI is failing. Find the failing jobs with \`gh pr checks ${p.number} -R ${p.repo}\` and their logs, and work out whether it's the change or a flake. ${branch} If it's the change, fix it and run the failing check locally.\n\nCommit locally and don't push. Tell me what failed, why, and what you changed, and wait for my go-ahead to push. If it's a flake, say so and change nothing.` });
    const d = readDrafts(ref);
    const open = d ? openFindings(d) : [];
    const skip = d?.findings.filter((f) => f.dismissed) ?? [];
    if (d && !d.posted && open.length && (p.head.startsWith(d.sha) || d.sha.startsWith(p.head)))
      out.push({ kind: "fixreview", pr: ref, label: `Fix ${open.length} self-review finding${open.length > 1 ? "s" : ""} on #${p.number}`, prompt:
        `${where}\n\nMy self-review of this PR left findings in \`${draftsFile(ref)}\`; read it. ${branch} Fix each blocking, important and should-do finding, and the nits that are quick.${skip.length ? ` Leave these alone, I dismissed them:\n${skip.map((f) => `- ${f.title} (${f.path}): ${f.dismissed!.reason}`).join("\n")}\n` : ""} Verify each fix by running the code, then run the checks that cover what you touched.\n\nCommit your fixes. ${pushRule(p.branch, d.sha)} Then show me what you fixed, what you left and why.` });
    if (p.feedback?.length)
      out.push({ kind: "feedback", pr: ref, label: `Address feedback on #${p.number}`, prompt:
        `Run \`~/.claude/scripts/prs.py prompt ${ref}\` and follow the prompt it prints.` });
    out.push(reviewTask("selfreview", p, 2, true));
    out.push({ kind: "stack", pr: ref, label: `Stack new work on #${p.number}`, prompt:
      `Start the next piece of work on top of PR ${ref} ("${p.title}"), which is still in review. In your worktree, branch off its head: \`git fetch origin ${p.branch} && git switch -c <a branch named for the new work> origin/${p.branch}\`.\n\nThe work: \n\nWhen it's done and checked, push the branch and draft a PR against \`${p.base}\` (not against \`${p.branch}\`, so CI runs on it). Its body starts with "Includes #${p.number}, so merge that first; this PR's own changes are <where they live>." Show me the PR body before opening it.` });
  }
  for (const p of it.prs.filter((p) => p.role === "requested")) {
    const ref = `${p.repo}#${p.number}`;
    out.push(reviewTask("review", p, personasFor(p)));
    out.push({ kind: "review", pr: ref, label: `${personasFor(p) + 1} personas from scratch`, prompt: reviewPrompt(p, personasFor(p) + 1) });
  }
  const first = it.prs[0];
  out.push({ kind: "custom", pr: first ? `${first.repo}#${first.number}` : null, label: "Something else",
    prompt: first ? `PR ${first.repo}#${first.number} ("${first.title}"), branch \`${first.branch}\`.\n\n` : "" });
  return out;
}

/**
 * A review or self-review task: a re-check of what changed when an earlier review left drafts at another
 * commit, and a plain "again" when the drafts already match the head, so it's never restarted by accident.
 */
function reviewTask(kind: "review" | "selfreview", p: WorkItem["prs"][number], personas: number, own = false): HandoffTask {
  const ref = `${p.repo}#${p.number}`;
  const what = own ? "Self-review" : "Review";
  const next = reviewStart(p, personas, own);
  const d = readDrafts(ref);
  if (next === null) return { kind, pr: ref, label: `${what} #${p.number} again (already reviewed at ${d!.sha.slice(0, 7)})`, prompt: reviewPrompt(p, personas, own) };
  if (next.includes(DELTA_MARK)) return { kind, pr: ref, label: `Re-check #${p.number} since ${d!.sha.slice(0, 7)}`, prompt: next };
  return { kind, pr: ref, label: own ? `Self-review #${p.number}` : `Review #${p.number}, ${personas} personas`, prompt: next };
}

/**
 * The workspace for a repo. herdr only knows the repo of some workspaces, so: its repo info,
 * else a workspace labelled with the repo's name, else the one whose panes are mostly in it.
 */
export async function workspaceFor(repo: string, m: Machine | null = null): Promise<string | null> {
  const { snapshot: s } = await requestOn(m?.name ?? null, "session.snapshot");
  const root = m ? remotePath(m, `${reposRoot(m)}/${repo}`) : repoPath(repo), win = m ? isWindows(m) : undefined;
  const byInfo = s.workspaces.filter((w: any) => w.worktree?.repo_name === repo);
  const hit = byInfo.find((w: any) => pathKey(w.worktree?.repo_root ?? "", win) === pathKey(root, win)) ?? byInfo[0]
    ?? s.workspaces.find((w: any) => (w.label ?? "").toLowerCase() === repo.toLowerCase());
  if (hit) return hit.workspace_id;
  const inRepo = (p: any) => within(root, p.foreground_cwd || p.cwd || "", win);
  const scored = s.workspaces.map((w: any) => {
    const panes = s.panes.filter((p: any) => p.workspace_id === w.workspace_id);
    return { id: w.workspace_id, share: panes.length ? panes.filter(inRepo).length / panes.length : 0 };
  }).sort((a: any, b: any) => b.share - a.share);
  return scored[0]?.share > 0.5 ? scored[0].id : null;
}


export type StartRequest = {
  item: string; repo: string; pr: string | null; kind: HandoffTask["kind"]; prompt: string; edited: boolean;
  /** An open session to give the task to instead of a new tab; `fresh` clears its context first. */
  reuse?: { pane: string; fresh: boolean } | null;
  /** Not a work item on the board (a verify or weekly loop agent): no lookup line. */
  bare?: boolean;
  /** What the session is for, in place of "agent": it names the tab and the session, such as "chart". */
  verb?: string;
  /** The user chose "New tab" in the start sheet. Nothing else opens a second session on a work item. */
  newSession?: boolean;
  /** The PR's branch, when the start is about one: a session already on it is the item's working session. */
  branch?: string | null;
  /** Another machine from Settings to start on; this Mac when absent. Only that machine's sessions are reused, and a busy one on another machine refuses the start. */
  machine?: string | null;
};

const NEEDS_SETUP = /trust this folder|Workspace trust not yet accepted|Let's get started|Press Enter to continue|Enter to confirm/;

type SessionLite = { pane: string; label: string; name: string | null; status: string; branch?: string | null; upstream?: string | null; machine?: string | null; away?: boolean };
export type StartPlan = { reuse: { pane: string; fresh: boolean } } | { refuse: string } | { open: true };
const HELPER_VERB = /^(chart|verify|selfreview|review)\b/;
const isHelper = (r: Pick<StartRequest, "kind" | "verb">) => !!r.verb || r.kind === "selfreview" || r.kind === "review";
const words = (s: string) => s.toLowerCase().replace(/^[ab]-/, "");

/**
 * One work item has one working session and at most one helper. The working session owns the branch
 * and the worktree. The helper does read-only work: charts, verification rounds and reviews. A start
 * goes to the session that has the role when it is free, and is refused when it is busy.
 */
export function planStart(req: Pick<StartRequest, "item" | "pr" | "kind" | "verb" | "newSession" | "branch" | "machine">, agents: SessionLite[]): StartPlan {
  if (req.newSession) return { open: true };
  const item = words(req.item), ref = req.pr?.split("/").pop()?.toLowerCase();
  // A session is on the item by its tab label, or, whatever its label, by having the PR's branch checked out.
  const onBranch = (a: SessionLite) => !!req.branch && (a.branch === req.branch || a.upstream === req.branch);
  const mine = agents.filter((a) => { const l = a.label.toLowerCase(); return l.split(/\s+/).includes(item) || (!!ref && l.split(/\s+/).includes(ref)) || onBranch(a); });
  const helper = isHelper(req);
  const role = mine.filter((a) => HELPER_VERB.test(a.label) === helper);
  const here = (a: SessionLite) => (a.machine ?? null) === (req.machine ?? null);
  const same = role.filter(here);
  const free = same.find((a) => !a.away && a.status !== "working" && a.status !== "blocked");
  if (free) return { reuse: { pane: free.pane, fresh: helper } };
  const lost = role.find((a) => a.away);
  if (lost) return { refuse: `${lost.name ?? lost.label} has this on ${lost.machine}, which can't be reached. Pick New tab on the work item to start a second session.` };
  if (same[0]) return { refuse: `${same[0].name ?? same[0].label} is working on this. Wait for it, or send it a message.` };
  const away = role.find((a) => !here(a) && (a.status === "working" || a.status === "blocked"));
  if (away) return { refuse: `${away.name ?? away.label} is working on this on ${away.machine ?? "the board's computer"}. Wait for it, or send it a message.` };
  return { open: true };
}

/** Ends a prompt with how to look the work item up. A slash command takes the whole prompt as its arguments, so it goes without. */
export function withLookup(prompt: string, item: string, notes: ItemNote[] = []) {
  const cmd = `bun run --cwd "${ROOT}" item`;
  const line = `\`${cmd} ${item}\` shows this work item's PRs, open feedback, failing checks, lessons, its decisions and what changed since the user last looked. Answer status questions from it rather than polling GitHub.`;
  // The user works across many sessions at once: every summary has to say what this one is on.
  const name = "When you sum up or finish a turn, name the work item (its key and what it's for) and each PR by repo, number and title, then what changed. Never a bare PR number.";
  if (prompt.startsWith("/") || prompt.includes(line)) return prompt;
  const tail = `${line}\n${name}\n\n${notesPrompt(item, notes, cmd)}`;
  return prompt.trim() ? `${prompt}\n\n${tail}` : tail;
}

const labelFor = (req: StartRequest, repo: string) => {
  const num = req.pr?.split("#")[1];
  // The tab label names the PR, so the agent joins this work item on the board.
  return num ? `${req.verb ?? (req.kind === "custom" ? "agent" : req.kind)} ${repo}#${num}` : `agent ${req.item}`;
};

/** Gives the task to a session that's already open: same tab, same worktree, context kept or cleared. */
async function reuseAgent(req: StartRequest, reuse: { pane: string; fresh: boolean }) {
  const a = herdrState().agents.find((x) => x.pane === reuse.pane);
  if (!a) throw new Error("that session isn't open any more");
  if (a.status === "working" || a.status === "blocked") throw new Error(`${a.name ?? a.label} is ${a.status === "working" ? "working" : "waiting on a dialog"}; start a new tab or wait`);
  const label = labelFor(req, short(req.repo));
  const name = a.name ?? a.label;
  const detail = { label, name, pane: a.pane, fresh: reuse.fresh, prompt: req.prompt, edited: req.edited };
  if (DEV) {
    note({ item: req.item, trigger: req.kind }, "start-agent", label, "dry run", { detail: detail });
    return { name, label, pane: a.pane, reused: true, fresh: reuse.fresh, dryRun: true };
  }
  if (reuse.fresh) {
    await requestFor(a.pane, "agent.prompt", (id) => ({ target: id, text: "/clear" }));
    // /clear is quick, but the prompt has to land after it, on an empty context.
    await Bun.sleep(1500);
    for (let i = 0; i < 20; i++) {
      const g = await requestFor(a.pane, "agent.get", (id) => ({ target: id })).catch(() => null);
      if (g?.agent?.interactive_ready && g.agent.agent_status !== "working") break;
      await Bun.sleep(500);
    }
  }
  promptedByBoard(a.pane);
  await requestFor(a.pane, "agent.prompt", (id) => ({ target: id, text: req.prompt })).catch((e) => { unprompted(a.pane); throw e; });
  await requestFor(a.tab, "tab.rename", (id) => ({ tab_id: id, label })).catch(() => {});
  rememberTask(reuse.pane, taskForStart(req));
  note({ item: req.item, trigger: req.kind }, "start-agent", label, reuse.fresh ? "started in a cleared session" : "started in the same session", { detail: detail });
  return { name, label, pane: a.pane, reused: true, fresh: reuse.fresh };
}

/**
 * A start as another machine can follow it: nothing in it may live on the board's own disk. Throws for a
 * review, whose drafts the board reads from here. `feedback` runs prs.py; `drafts` reads a self-review.
 */
export async function forMachine(req: StartRequest, on: string, deps: { feedback: (ref: string) => Promise<string>; drafts: (ref: string) => string | null }): Promise<StartRequest> {
  if (req.kind === "review" || req.kind === "selfreview") throw new Error(`a review's drafts have to be written on the board's computer, so it can't run on ${on}`);
  let prompt = req.prompt;
  for (const [line, ref] of [...prompt.matchAll(/Run `~\/\.claude\/scripts\/prs\.py prompt (\S+)` and follow the prompt it prints\./g)].map((x) => [x[0], x[1]]))
    prompt = prompt.replace(line, ((t) => () => t)((await deps.feedback(ref)).trim()));
  const file = req.pr ? draftsFile(req.pr) : null;
  if (file && prompt.includes(file)) {
    const text = deps.drafts(file);
    if (!text) throw new Error("the self-review's findings can't be read");
    prompt = `${prompt.replaceAll(`in \`${file}\`; read it`, "that are at the end of this message")}\n\nThe findings, as JSON:\n\n${text.trim()}`;
  }
  return { ...req, prompt };
}

/** Opens the tab, starts Claude and sends the prompt, or hands it to an open session. Returns the agent's name. */
export async function startAgent(req: StartRequest) {
  // An open session picks the machine.
  if (req.reuse) req = { ...req, machine: onWhich(req.reuse.pane).machine };
  if (req.machine) req = await forMachine(req, req.machine, {
    feedback: async (ref) => (DEV ? `(prs.py prompt ${ref})` : await read([...PYTHON, PRS, "prompt", ref])),
    drafts: (f) => (existsSync(f) ? readFileSync(f, "utf8") : null),
  });
  // Every session on a work item gets its decisions, any known CI break in its repo, and how to run the repo.
  // The lookup runs this Mac's control room, so a session on another machine goes without.
  if (!req.bare && !req.machine) req = { ...req, prompt: withLookup(req.prompt, req.item, notesFor([req.item])) + (req.prompt.startsWith("/") ? "" : brokenPrompt(brokenFor(req.repo)) + recipePrompt(req.repo, recipeFor(req.repo), `bun run --cwd "${ROOT}" item ${req.item} --recipe`)) };
  // Every session knows when it's done and says so, so the control room can close it then.
  if (req.prompt.trim() && !req.prompt.startsWith("/")) req = { ...req, prompt: `${req.prompt.trim()}\n\n${finishLine(taskForStart(req))}` };
  assertInProject(req.repo);
  if (req.reuse) return reuseAgent(req, req.reuse);
  const plan = planStart(req, herdrState().agents);
  if ("refuse" in plan) throw new Error(plan.refuse);
  // A re-review continues where the last one was: its session keeps what it learned.
  if ("reuse" in plan) return reuseAgent(req, { ...plan.reuse, fresh: plan.reuse.fresh && !req.prompt.includes(DELTA_MARK) });
  const repo = short(req.repo);
  const m = req.machine ? machineNamed(req.machine) : null;
  if (req.machine && !m) throw new Error(`${req.machine} isn't a machine in Settings`);
  const on = m?.name ?? null;
  // A routine has checked its machine already.
  if (m?.byHand && !DEV) { const no = await unready(m, short(req.repo)); if (no) throw new Error(no); }
  const cwd = m ? remotePath(m, `${reposRoot(m)}/${repo}`) : repoPath(repo);
  if (!m && !existsSync(join(cwd, ".git"))) throw new Error(`no clone at ${repoPathText(repo)}`);
  const num = req.pr?.split("#")[1];
  const label = labelFor(req, repo);
  const { agents } = (await requestOn(on, "agent.list")) as { agents: { name?: string }[] };
  // Names stay unique across machines: the board and History know a session by its name.
  const taken = new Set([...agents.map((a) => a.name), ...herdrState().agents.map((a) => a.name)].filter(Boolean));
  const base = `cr-${req.verb ? `${req.verb}-` : ""}${slug(repo, 14)}-${num ?? slug(req.item, 8)}`;
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;

  const detail = { repo, label, name, prompt: req.prompt, edited: req.edited, ...(on ? { machine: on } : {}) };
  if (DEV) {
    note({ item: req.item, trigger: req.kind }, "start-agent", label, "dry run", { detail: detail });
    return { name, label, dryRun: true };
  }

  const workspace = (await workspaceFor(repo, m)) ?? (await requestOn(on, "workspace.create", { cwd, label: repo, focus: false })).workspace?.workspace_id;
  const tab = await requestOn(on, "tab.create", { workspace_id: workspace, cwd, label, focus: false });
  const id = tab.root_pane?.pane_id ?? tab.pane?.pane_id;
  if (!id) throw new Error("herdr didn't return the new tab's pane");
  const pane = on ? `${on}/${id}` : id;
  rememberTask(pane, taskForStart(req));
  // The shell has to be at its prompt before agent.start.
  await requestOn(on, "pane.wait_for_output", { pane_id: id, source: "recent", match: { type: "regex", value: "(?m)[%$#❯>] ?$" }, timeout_ms: 15_000 }, 20_000).catch(() => {});
  if (m && isWindows(m)) { /* its shells have Claude on PATH */ } else if (m) {
    // herdr's shells there aren't login shells: Claude's own bin folder has to be put on PATH. This Mac's logins don't apply.
    await requestOn(on, "pane.send_text", { pane_id: id, text: `export PATH="$HOME/.local/bin:$PATH"` });
    await requestOn(on, "pane.send_keys", { pane_id: id, keys: ["enter"] });
  } else {
    const envLine = agentEnvLine(agentEnv());
    if (envLine) await read(["herdr", "pane", "run", id, envLine]);
  }
  await requestOn(on, "agent.start", { name, kind: "claude", pane_id: id, args: ["--worktree", name, "--name", label], timeout_ms: 90_000 }, 100_000);
  // agent.start can return while Claude's startup hooks still run and before the agent is
  // registered; wait for it to be ready, and address it by pane.
  for (let i = 0; i < 60; i++) {
    const a = await requestOn(on, "agent.get", { target: id }).catch(() => null);
    if (a?.agent?.interactive_ready) break;
    await Bun.sleep(1000);
  }
  // A config folder's first run, or a repo it has not seen, waits on a person. The answer is the user's, so the prompt does not go.
  const screen = await requestOn(on, "pane.read", { pane_id: id, source: "recent" }).then((r) => r.read?.text ?? r.text ?? "", () => "");
  if (NEEDS_SETUP.test(screen)) {
    note({ item: req.item, trigger: req.kind }, "start-agent", label, "needs setup", { detail: { ...detail, pane } });
    throw new Error(`${label} needs setup${on ? ` on ${on}` : ""}: open its tab in herdr${m ? ` (herdr --remote ${m.ssh})` : ""}, answer Claude's first-run or folder trust question, then start again.`);
  }
  await requestOn(on, "agent.prompt", { target: id, text: req.prompt });
  note({ item: req.item, trigger: req.kind }, "start-agent", label, "started", { detail: { ...detail, pane } });
  return { name, label, pane, machine: on };
}
