// Other machines that run agents (Settings: Machines). Each runs its own herdr, reached through an ssh tunnel
// from a local socket to its herdr socket. The tunnel's ssh is the control master, so git, ls and rsync on the
// machine reuse its connection. Routines start there first and fall back to this Mac (routines.ts).
import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PORT, ROOT } from "./config";
import { type Bridge, bridgeCommand, openBridge } from "./bridge";
import { listenPath, requestAt } from "./herdrsock";
import { CLAUDE_DIR, PROJECT, PROJECTS_PATH } from "./repos";
import { type Machine, onSettingsChange, SETTINGS } from "./settings";

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

/** The machines agents can run on, in the order they're tried. */
export const machines = (): Machine[] => (SETTINGS.machines ?? []).filter((m) => m.enabled !== false);
export const machine = (name: string) => machines().find((m) => m.name === name) ?? null;
export const reposRoot = (m: Machine) => m.reposRoot ?? "~/Projects";

type Link = { answered?: boolean; bridge?: Bridge | null; proc: ReturnType<typeof Bun.spawn> | null; home: string | null; up: boolean; error: string | null; tried: number; connecting: Promise<void> | null };
const links = new Map<string, Link>();
const link = (m: Machine) => links.get(m.name) ?? links.set(m.name, { proc: null, home: null, up: false, error: null, tried: 0, connecting: null }).get(m.name)!;

// Short paths in /tmp: a unix socket path has a length limit, and the port keeps the dev server's apart.
const sockPath = (m: Machine) => process.platform === "win32" ? listenPath(`cr-${PORT}-${m.name}`) : `/tmp/cr-${PORT}-${m.name}.sock`;
const ctlPath = (m: Machine) => `/tmp/cr-${PORT}-${m.name}.ctl`;
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6"];
const RETRY_MS = 60_000;

/** A word the remote shell reads as itself. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A path on the machine with its ~ spelled out, once its home is known. */
export const remotePath = (m: Machine, p: string) => {
  const h = link(m).home, full = h ? p.replace(/^~(?=\/|$)/, () => h) : p;
  return isWindows(m) && /^[A-Za-z]:/.test(full) ? full.replace(/\//g, "\\") : full;
};
export const isWindows = (m: Machine | null) => m?.os === "windows";

async function run(cmd: string[], timeoutMs: number): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error((err.trim().split("\n").pop() || `exit ${code}`).slice(0, 200));
  return out;
}

/** Runs a command on the machine, each word quoted, through the tunnel's connection when it's up. */
export const onMachine = async (m: Machine, args: string[], timeoutMs = 20_000): Promise<string> => {
  if (!isWindows(m)) return run(["ssh", ...SSH, "-S", ctlPath(m), m.ssh, args.map((a) => q(remotePath(m, a))).join(" ")], timeoutMs);
  const r = await bridgeOf(m).call<{ out: string; err: string; code: number }>("exec", { argv: args.map((a) => remotePath(m, a)), ms: timeoutMs }, timeoutMs + 5000);
  if (r.code !== 0) throw new Error((r.err.trim().split("\n").pop() || `exit ${r.code}`).slice(0, 200));
  return r.out;
};
const bridgeOf = (m: Machine): Bridge => {
  const b = link(m).bridge;
  if (!b) throw new Error(`${m.name} isn't connected`);
  return b;
};

/** The local socket for a machine's herdr while its tunnel is up, else null. */
export function machineSocket(name: string): string | null {
  const m = machine(name);
  return m && link(m).up ? sockPath(m) : null;
}

let onUp = () => {};
/** Called each time a machine connects: its sessions should show at once, not at the next read. */
export const whenConnected = (f: () => void) => { onUp = f; };
/** Whether every by-hand machine has been tried once: until then nobody knows what the user has open there. */
export const handsKnown = () => machines().every((m) => !m.byHand || link(m).answered);

/** Opens the tunnel if it's down, at most once a minute after a failure. Resolves either way; `up` says how it went. */
export function connect(m: Machine, force = false): Promise<void> {
  const l = link(m);
  if (l.connecting) return l.connecting;
  if (l.up && (l.bridge || l.proc?.exitCode === null)) return Promise.resolve();
  if (!force && Date.now() - l.tried < RETRY_MS) return Promise.resolve();
  l.tried = Date.now();
  const settled = () => { if (l.up) onUp(); else l.answered = true; };
  l.connecting = (async () => {
    if (isWindows(m)) { await connectWindows(m, l); l.connecting = null; settled(); return; }
    try {
      l.home ??= (await run(["ssh", ...SSH, m.ssh, `printf %s "$HOME"`], 15_000)).trim();
      for (const p of [sockPath(m), ctlPath(m)]) rmSync(p, { force: true });
      l.proc?.kill();
      const proc = Bun.spawn(["ssh", ...SSH, "-o", "ExitOnForwardFailure=yes", "-o", "StreamLocalBindUnlink=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
        "-M", "-S", ctlPath(m), "-N", "-L", `${sockPath(m)}:${l.home}/.config/herdr/herdr.sock`, m.ssh], { stdout: "ignore", stderr: "pipe" });
      l.proc = proc;
      void proc.exited.then(async () => {
        if (l.proc !== proc) return;
        l.up = false;
        l.error = (await new Response(proc.stderr as ReadableStream).text().catch(() => "")).trim().split("\n").pop() || "the tunnel closed";
        log(`machine ${m.name}: ${l.error}`);
      });
      for (let i = 0; i < 40 && !existsSync(sockPath(m)) && proc.exitCode === null; i++) await Bun.sleep(200);
      await requestAt(sockPath(m), "session.snapshot", {}, 8000);
      l.up = true;
      l.error = null;
      log(`machine ${m.name}: connected`);
    } catch (e) {
      l.up = false;
      l.error = (e as Error).message;
    } finally { l.connecting = null; settled(); }
  })();
  return l.connecting;
}

/** The ssh that runs the bridge there. Tests put another command in its place. */
let bridgeCmd = (m: Machine) => ["ssh", ...SSH, "-T", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", m.ssh, bridgeCommand()];
export const setBridgeCommand = (f: typeof bridgeCmd) => { bridgeCmd = f; };

async function connectWindows(m: Machine, l: Link) {
  l.bridge?.close();
  l.proc?.kill(); // it was a Mac in Settings until now
  l.proc = null;
  const b = openBridge(bridgeCmd(m));
  l.bridge = b;
  void b.exited.then((why) => {
    if (l.bridge !== b) return;
    Object.assign(l, { bridge: null, up: false, error: why });
    log(`machine ${m.name}: ${why}`);
  });
  try {
    l.home = (await b.call<{ home: string }>("info", {}, 20_000)).home;
    if (process.platform !== "win32") rmSync(sockPath(m), { force: true });
    await b.listen(sockPath(m));
    await requestAt(sockPath(m), "session.snapshot", {}, 8000);
    l.up = true;
    l.error = null;
    log(`machine ${m.name}: connected`);
  } catch (e) {
    l.up = false;
    b.close();
    // What ssh said (a refused key, no route) tells more than a call that got no answer.
    const said = await Promise.race([b.exited, Bun.sleep(1000).then(() => "")]);
    l.error = said && said !== "the connection closed" ? said : (e as Error).message;
  }
}

// Each session's transcript end as last read, so an open panel fetches it only when it grew.
const tails = new Map<string, { size: number; text: string }>();
/** The end of a session's transcript on a Windows machine; "" when it can't be read. */
export async function transcriptOn(name: string, session: string | null): Promise<string> {
  const m = machine(name);
  if (!m || !isWindows(m) || !session) return "";
  const key = `${name}/${session}`, hit = tails.get(key);
  const t = await bridgeOf(m).call<{ size: number; text: string } | null>("tail", { session, have: hit?.size ?? -1, bytes: 512 * 1024 });
  if (t) { tails.delete(key); tails.set(key, t); }
  if (tails.size > 20) tails.delete(tails.keys().next().value!);
  return (t ?? hit)?.text ?? "";
}

/** Why an agent can't start on this machine in this repo now, or null when it can. */
export async function unready(m: Machine, repo: string): Promise<string | null> {
  await connect(m, true);
  const l = link(m);
  if (!l.up) return `${m.name} isn't reachable (${l.error ?? "no tunnel"})`;
  const dir = `${reposRoot(m)}/${repo}`;
  const win = isWindows(m);
  try { if (!win) await onMachine(m, ["test", "-d", `${dir}/.git`], 10_000); else if (!(await reposOn(m)).includes(repo)) throw new Error("no clone"); }
  catch { return `${m.name} has no clone of ${repo} in ${reposRoot(m)}`; }
  // Claude refuses a worktree in a folder whose trust prompt nobody has answered; that answer is the user's to give.
  const trusted = win ? await bridgeOf(m).call<boolean>("trusted", { dir: remotePath(m, dir) }).catch(() => false)
    : await onMachine(m, ["python3", "-c", TRUSTED, remotePath(m, dir)], 10_000).then((o) => o.trim() === "yes", () => false);
  if (!trusted) return win ? `Claude on ${m.name} doesn't trust ${repo} yet: open Claude in ${remotePath(m, dir)} there once and accept its trust prompt` : `Claude on ${m.name} doesn't trust ${repo} yet: run \`ssh -t ${m.ssh} 'cd ${dir} && claude'\` once and accept its trust prompt`;
  return null;
}

// Whether Claude's config there has accepted the folder's trust prompt, for it or a folder above it.
const TRUSTED = `import json, os, sys
d = json.load(open(os.path.expanduser("~/.claude.json"))).get("projects", {})
p = sys.argv[1]
while True:
    if d.get(p, {}).get("hasTrustDialogAccepted"): print("yes"); break
    if p in ("/", ""): print("no"); break
    p = os.path.dirname(p)`;

/** The repos cloned on a machine, read at most every five minutes. */
const reposSeen = new Map<string, { at: number; repos: string[] }>();
async function reposOn(m: Machine): Promise<string[]> {
  const hit = reposSeen.get(m.name);
  if (hit && Date.now() - hit.at < 300_000) return hit.repos;
  const repos = isWindows(m) ? await bridgeOf(m).call<string[]>("repos", { root: remotePath(m, reposRoot(m)) }) : (await onMachine(m, ["ls", "-1", reposRoot(m)], 10_000)).split("\n").map((x) => x.trim()).filter(Boolean);
  reposSeen.set(m.name, { at: Date.now(), repos });
  return repos;
}

/** Each machine in Settings, enabled or not, with whether its tunnel is up and what it has cloned. */
export async function machineStatus() {
  return Promise.all((SETTINGS.machines ?? []).map(async (m) => {
    if (m.enabled === false) return { name: m.name, up: false, error: "off", repos: [] as string[] };
    await connect(m);
    const l = link(m);
    return { name: m.name, up: l.up, error: l.error, repos: l.up ? await reposOn(m).catch(() => []) : [] };
  }));
}

/**
 * Copies what an agent there needs from this Mac: the control room's skills, its scripts, and this project's
 * settings and tuning. Never a credential: a login or token the machine needs is set up there by the user.
 */
export async function syncTo(m: Machine) {
  if (isWindows(m)) throw new Error(`the control room can't copy its skills and settings to ${m.name}, a Windows machine`);
  const skills = existsSync(join(ROOT, "skills")) ? readdirSync(join(ROOT, "skills")).filter((n) => existsSync(join(CLAUDE_DIR, "skills", n))) : [];
  const conf = join(homedir(), ".config", "control-room");
  const copies: [string, string][] = [
    ...skills.map((n): [string, string] => [join(CLAUDE_DIR, "skills", n) + "/", `.claude/skills/${n}/`]),
    [join(CLAUDE_DIR, "scripts") + "/", ".claude/scripts/"],
    [PROJECTS_PATH, ".config/control-room/projects.json"],
  ];
  if (PROJECT) copies.push([join(conf, "projects", `${PROJECT}.json`), `.config/control-room/projects/${PROJECT}.json`], [join(conf, "projects", PROJECT) + "/", `.config/control-room/projects/${PROJECT}/`]);
  await onMachine(m, ["mkdir", "-p", "~/.claude/skills", "~/.claude/scripts", "~/.config/control-room/projects"], 10_000);
  for (const [from, to] of copies.filter(([from]) => existsSync(from.replace(/\/$/, ""))))
    await run(["rsync", "-az", "--exclude", "__pycache__", "-e", `ssh ${SSH.join(" ")} -S ${ctlPath(m)}`, from, `${m.ssh}:${to}`], 60_000);
}

/** Its sessions were read. */
export const answered = (m: Machine) => { link(m).answered = true; };

/** Each machine that is on, and whether it can be reached. Connects nothing. */
export const machineLinks = () => machines().map((m) => ({ name: m.name, up: link(m).up, error: link(m).error }));

/** Opens each machine's tunnel now, and again when Settings changes them. */
export function startMachines() {
  for (const m of machines()) void connect(m, true);
}

const drop = (l: Link) => { l.proc?.kill(); const b = l.bridge; l.bridge = null; b?.close(); };

onSettingsChange(() => {
  const names = new Set(machines().map((m) => m.name));
  for (const [name, l] of links) if (!names.has(name)) { drop(l); links.delete(name); }
  for (const m of machines()) void connect(m, true);
});
process.on("exit", () => { for (const l of links.values()) drop(l); });
