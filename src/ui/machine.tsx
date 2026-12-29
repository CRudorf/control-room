// Which computer a new session starts on. Shown only when Settings has another machine; each browser keeps its own last choice.
import { useEffect, useState } from "react";

type M = { name: string; up: boolean; error: string | null };
const KEY = "cr-start-on";
const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

export function useMachine() {
  const [list, setList] = useState<M[]>([]);
  const [name, setName] = useState<string | null>(stored);
  useEffect(() => { void fetch("/api/machines").then((r) => r.json()).then((r) => setList(r.machines ?? [])).catch(() => {}); }, []);
  const set = (n: string | null) => { setName(n); try { if (n) localStorage.setItem(KEY, n); else localStorage.removeItem(KEY); } catch {} };
  const on = list.find((m) => m.name === name) ?? null;
  return { list, on: on?.name ?? null, set, down: on && !on.up ? `${on.name} isn't connected${on.error ? `: ${on.error}` : ""}` : null };
}

export function MachinePick({ m }: { m: ReturnType<typeof useMachine> }) {
  if (!m.list.length) return null;
  return (
    <div className="where">
      <span className="st dim">On</span>
      <button type="button" className={`chip ${m.on === null ? "on" : ""}`} onClick={() => m.set(null)}>The board's computer</button>
      {m.list.map((x) => <button type="button" key={x.name} className={`chip ${m.on === x.name ? "on" : ""}`} title={x.up ? undefined : x.error ?? "not connected"} onClick={() => m.set(x.name)}>{x.name}{x.up ? "" : " (away)"}</button>)}
      {m.down && <span className="st warn">{m.down}</span>}
    </div>
  );
}
