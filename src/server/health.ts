// Machine health: memory per herdr pane (everything running under its shell) and how much the
// machine has free, so a heavy tab can be closed before macOS starts killing dev stacks.
import { freemem, totalmem } from "node:os";
import { tuning } from "./settings";

const sh = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return code === 0 ? out : "";
};

// Windows has no `ps`. Each line is the pid, its parent, KB in use, and when it started in ms.
const WIN_PS = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,CreationDate | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, [long]($_.WorkingSetSize / 1KB), $(if ($_.CreationDate) { [long]($_.CreationDate.ToFileTimeUtc() / 10000) } else { 0 }) }";

/**
 * Processes and their children from lines of pid, parent, KB and an optional start time. Windows keeps a dead
 * parent's id on its children and gives that id out again, so a parent that started after its child is not its parent. Pure.
 */
export function treeFrom(out: string) {
  const procs = new Map<number, { ppid: number; kb: number; at?: number }>();
  const kids = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const [pid, ppid, kb, at] = line.trim().split(/\s+/).map(Number);
    if (pid) procs.set(pid, { ppid, kb, at });
  }
  for (const [pid, p] of procs) {
    const parentAt = procs.get(p.ppid)?.at;
    if (p.at && parentAt && parentAt > p.at) continue;
    kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), pid]);
  }
  return { procs, kids };
}

/** Every process's parent and resident memory, from one command. */
export const processTree = async () =>
  treeFrom(await sh(process.platform === "win32" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", WIN_PS] : ["ps", "-axo", "pid=,ppid=,rss="]));

/** Memory of a process and everything under it, in MB. */
export function treeMb(pid: number, t: Awaited<ReturnType<typeof processTree>>): number {
  let kb = 0;
  const stack = [pid];
  const seen = new Set<number>();
  while (stack.length) {
    const p = stack.pop()!;
    if (seen.has(p)) continue;
    seen.add(p);
    kb += t.procs.get(p)?.kb ?? 0;
    stack.push(...(t.kids.get(p) ?? []));
  }
  return Math.round(kb / 1024);
}

export type Machine = { totalGb: number; freePct: number | null; low: boolean };

// Below the Settings page's low-memory line (15% by default), macOS starts compressing and swapping hard, and dev stacks were killed before.
let machineCache: { at: number; m: Machine } | null = null;

/** Total memory and macOS's own "memory free percentage". Cached for a minute. */
export async function machine(): Promise<Machine> {
  if (machineCache && Date.now() - machineCache.at < 60_000) return machineCache.m;
  if (process.platform === "win32") {
    const freePct = Math.round((freemem() / totalmem()) * 100);
    const m = { totalGb: Math.round(totalmem() / 2 ** 30), freePct, low: freePct < tuning.lowMemoryPct() };
    machineCache = { at: Date.now(), m };
    return m;
  }
  const total = Number((await sh(["sysctl", "-n", "hw.memsize"])).trim()) || 0;
  const pct = (await sh(["memory_pressure", "-Q"])).match(/free percentage: (\d+)%/)?.[1];
  const freePct = pct ? Number(pct) : null;
  const m = { totalGb: Math.round(total / 2 ** 30), freePct, low: freePct !== null && freePct < tuning.lowMemoryPct() };
  machineCache = { at: Date.now(), m };
  return m;
}
