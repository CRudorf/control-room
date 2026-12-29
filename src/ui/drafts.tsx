// Drafts (GLOSSARY: Draft): tickets written before they are in the tracker. Pick one, edit its text and
// fields, see what would be sent, create it, and start a session on it. A save from an old copy is
// refused by the server, so an edit made on another device is never written over.
import { MachinePick, useMachine } from "./machine";
import { useCallback, useEffect, useState } from "react";
import type { DraftFields, DraftsView, TicketDraft } from "../shared/types";
import { Confirm, post, toast } from "./actions";

const KEYS: (keyof DraftFields)[] = ["title", "body", "type", "labels", "points", "sprint", "assignee", "status", "repo", "rank", "note"];
const fieldsOf = (d: TicketDraft) => Object.fromEntries(KEYS.map((k) => [k, d[k]])) as DraftFields;
const same = (a: DraftFields, b: DraftFields) => KEYS.every((k) => a[k] === b[k]);
const STATE: Record<TicketDraft["state"], string> = { draft: "", held: "on hold", creating: "creating", unsure: "check the tracker", created: "" };
const NEW: DraftFields = { title: "", body: "", type: "Task", labels: "", points: "", sprint: "none", assignee: "me", status: "", repo: "", rank: null, note: "" };

export function Drafts({ onClose }: { onClose: () => void }) {
  const [v, setV] = useState<DraftsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // null on a phone shows the list; on a wide screen the first draft opens.
  const [sel, setSel] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [dirty, setDirty] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/drafts");
      if (!r.ok) throw new Error(await r.text());
      setV(await r.json()); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => {
    void load();
    // Coming back to the tab or picking the device up again shows what changed elsewhere.
    const again = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [load]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".scrim") || (e.target as HTMLElement).closest("input, textarea, select")) return;
      e.stopPropagation();
      if (dirty) toast("Save or undo your changes first"); else onClose();
    };
    document.addEventListener("keydown", k, true);
    return () => document.removeEventListener("keydown", k, true);
  }, [onClose, dirty]);
  const pick = (id: string | null, add = false) => {
    if (dirty) return toast("Save or undo your changes first");
    setSel(id); setAdding(add);
  };
  const open = v?.drafts.filter((d) => d.state !== "created") ?? [];
  const made = v?.drafts.filter((d) => d.state === "created") ?? [];
  const cur = v?.drafts.find((d) => d.id === sel) ?? null;
  const row = (d: TicketDraft) => (
    <button key={d.id} className={`draft-row ${d.id === sel ? "on" : ""} ${d.state}`} aria-current={d.id === sel || undefined} onClick={() => pick(d.id)}>
      <span className="n">{d.key ? "" : d.rank ?? ""}</span>
      <span className="t">{d.key && <b>{d.key} </b>}{d.title}
        {STATE[d.state] && <em className={d.state === "unsure" ? "pen" : ""}> {STATE[d.state]}</em>}</span>
      {d.points && <span className="p">{d.points} pt</span>}
    </button>
  );
  return (
    <div className="drafts">
      <div className="vv-head"><b className="vt">Drafts</b><span className="st dim">{v ? `${open.length} not in the tracker yet` : "Reading drafts…"}{v?.dev ? ". Test mode: nothing is created or started" : ""}</span>
        <div className="row-acts">
          <button className="btn" onClick={() => pick(null, true)}>New draft</button>
          <button className="btn" onClick={() => (dirty ? toast("Save or undo your changes first") : onClose())}>Close <kbd>esc</kbd></button>
        </div></div>
      {error && <p className="tidy-err" role="alert">Couldn't read the drafts: {error}</p>}
      {v && (
        <div className={`drafts-body ${cur || adding ? "picked" : ""}`}>
          <nav className="draft-list" aria-label="Drafts">
            {open.map(row)}
            {!open.length && <div className="empty">No drafts. Add one here, or have a session run <code>bun run draft</code>.</div>}
            {made.length > 0 && <><div className="st dim draft-made">In the tracker</div>{made.map(row)}</>}
          </nav>
          {cur || adding
            ? <Editor key={cur ? cur.id : "new"} d={adding ? null : cur} v={v} setDirty={setDirty} reload={load} onBack={() => pick(null)} onAdded={(id) => { setAdding(false); setSel(id); }} />
            : <div className="empty draft-none">Pick a draft to read and edit it.</div>}
        </div>
      )}
    </div>
  );
}

function Editor({ d, v, setDirty, reload, onBack, onAdded }: { d: TicketDraft | null; v: DraftsView; setDirty: (x: boolean) => void; reload: () => Promise<void>; onBack: () => void; onAdded: (id: string) => void }) {
  const [base, setBase] = useState<DraftFields>(d ? fieldsOf(d) : { ...NEW, repo: v.repo ?? "" });
  const [rev, setRev] = useState(d?.rev);
  const [f, setF] = useState(base);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ start: boolean; text: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const m = useMachine();
  const [key, setKey] = useState("");
  const dirty = !same(f, base);
  const [stale, setStale] = useState(false);
  useEffect(() => { setDirty(dirty); return () => setDirty(false); }, [dirty, setDirty]);
  const take = (n: TicketDraft) => { setBase(fieldsOf(n)); setF(fieldsOf(n)); setRev(n.rev); setStale(false); };
  // A newer copy from the server replaces this one, unless there are edits here to keep.
  useEffect(() => {
    if (!d || d.rev === rev) return;
    if (dirty) setStale(true); else take(d);
  }, [d]); // eslint-disable-line
  const set = <K extends keyof DraftFields>(k: K, x: DraftFields[K]) => setF((o) => ({ ...o, [k]: x }));
  const inp = (k: "title" | "labels" | "points" | "status") => ({ className: "field", value: f[k], onChange: (e: { target: { value: string } }) => set(k, e.target.value) });
  const locked = !!d && d.state !== "draft" && d.state !== "held";

  const save = async (extra: object = {}): Promise<TicketDraft | null> => {
    setBusy(true);
    const r = await post("/api/drafts/save", { ...f, ...(d ? { id: d.id, rev } : {}), ...extra });
    setBusy(false);
    if (r.error) { toast(`Not saved: ${r.error}`); void reload(); return null; }
    take(r.draft);
    await reload();
    if (!d) { setDirty(false); onAdded(r.draft.id); }
    return r.draft;
  };
  const askCreate = async (start: boolean) => {
    if (start && !f.repo) return toast("Pick the repo to work in first");
    const n = dirty ? await save() : null;
    if (dirty && !n) return;
    setBusy(true);
    const r = await post("/api/drafts/preview", { id: d!.id });
    setBusy(false);
    if (r.error) return toast(`The tracker would refuse it: ${r.error}`);
    setPreview({ start, text: r.text });
  };
  const start = async () => {
    const r = await post("/api/drafts/start", { id: d!.id, machine: m.on });
    toast(r.error ? `Couldn't start Claude: ${r.error}` : r.dryRun ? "Test mode: recorded, nothing started" : `Started ${r.name} in herdr`);
  };
  const create = async (thenStart: boolean) => {
    const r = await post("/api/drafts/create", { id: d!.id, rev });
    await reload();
    if (r.error) return toast(`Not created: ${r.error}`);
    if (r.dryRun) return toast("Test mode: checked with the tracker, nothing created");
    if (!r.key) return toast(`Not created: ${r.problem}`);
    // A ticket with a wrong field is worth a look before anyone works from it.
    if (r.problem) return toast(`Created ${r.key}, but check it: ${r.problem}`);
    toast(`Created ${r.key}`);
    if (thenStart) await start();
  };
  const settle = async (k: string | null) => {
    const r = await post("/api/drafts/settle", { id: d!.id, key: k });
    toast(r.error ? `Couldn't: ${r.error}` : k ? `Linked to ${r.draft.key}` : "Back to a draft");
    await reload();
  };
  const sprint = f.sprint === "active" ? "Current sprint" : f.sprint === "none" ? "No sprint" : `Sprint ${f.sprint}`;
  return (
    <form className="draft-edit" onSubmit={(e) => { e.preventDefault(); if (!locked && dirty && !busy) void save(); }}>
      <button type="button" className="btn draft-back" onClick={onBack}>All drafts</button>
      {d?.problem && <div className="draft-warn" role="status">{d.problem}</div>}
      {d?.state === "unsure" && (
        <div className="draft-warn"><b>Look in the tracker before you try again.</b>
          <div className="row-acts"><input className="field" aria-label="Ticket key" placeholder="Its key, if it's there" value={key} onChange={(e) => setKey(e.target.value)} />
            <button type="button" className="btn" disabled={!key.trim()} onClick={() => void settle(key)}>It was created</button>
            <button type="button" className="btn" onClick={() => void settle(null)}>It was not created</button></div>
        </div>
      )}
      {stale && <div className="draft-warn" role="alert">This draft changed somewhere else while you were editing. <button type="button" className="btn sm" onClick={() => d && take(d)}>Drop my edits and show it</button></div>}
      <fieldset disabled={locked || busy}>
        <label><span className="st">Title</span><input {...inp("title")} autoFocus={!d} /></label>
        <div className="draft-fields">
          <label><span className="st">Points</span><input {...inp("points")} inputMode="decimal" placeholder="none" /></label>
          <label><span className="st">Sprint</span><select className="field" value={f.sprint} onChange={(e) => set("sprint", e.target.value)}>
            <option value="active">Current sprint</option><option value="none">No sprint</option>{!["active", "none"].includes(f.sprint) && <option value={f.sprint}>{sprint}</option>}</select></label>
          <label><span className="st">Labels</span><input {...inp("labels")} list="draft-labels" placeholder="none" /></label>
          <label><span className="st">Assignee</span><select className="field" value={f.assignee} onChange={(e) => set("assignee", e.target.value)}>
            <option value="me">Me</option><option value="">Nobody</option>{!["me", ""].includes(f.assignee) && <option>{f.assignee}</option>}</select></label>
          <label><span className="st">Status</span><select className="field" value={f.status} onChange={(e) => set("status", e.target.value)}>
            <option value="">Where new tickets start</option>{[...new Set([...v.statuses, ...(f.status ? [f.status] : [])])].map((s) => <option key={s}>{s}</option>)}</select></label>
          <label><span className="st">Type</span><select className="field" value={f.type} onChange={(e) => set("type", e.target.value)}>{[...new Set([...v.types, f.type])].map((s) => <option key={s}>{s}</option>)}</select></label>
          <label><span className="st">Repo</span><select className="field" value={f.repo} onChange={(e) => set("repo", e.target.value)}><option value="">Not picked</option>{[...new Set([...v.repos, ...(f.repo ? [f.repo] : [])])].map((s) => <option key={s}>{s}</option>)}</select></label>
          <label><span className="st">Order</span><input className="field" type="number" value={f.rank ?? ""} onChange={(e) => set("rank", e.target.value === "" ? null : Number(e.target.value))} /></label>
        </div>
        <datalist id="draft-labels">{v.labels.map((l) => <option key={l} value={l} />)}</datalist>
        <label><span className="st">Ticket text</span><textarea className="field ask" rows={18} value={f.body} onChange={(e) => set("body", e.target.value)} /></label>
        <label><span className="st">Your note (never sent)</span><textarea className="field ask" rows={2} value={f.note} onChange={(e) => set("note", e.target.value)} /></label>
      </fieldset>
      <div className="row-acts draft-acts">
        {!locked && <>
          <button type="submit" className="btn" disabled={busy || !dirty || !f.title.trim()}>{busy ? "Working…" : d ? "Save" : "Add draft"}</button>
          {dirty && <button type="button" className="btn" disabled={busy} onClick={() => setF(base)}>Undo</button>}
          {d && <button type="button" className="btn" disabled={busy} onClick={() => void save({ state: d.state === "held" ? "draft" : "held" })}>{d.state === "held" ? "Take off hold" : "Hold"}</button>}
        </>}
        {d?.state === "draft" && v.canCreate && <>
          <button type="button" className="btn" disabled={busy} onClick={() => void askCreate(false)}>Create ticket</button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void askCreate(true)}>Create and start Claude</button>
        </>}
        {d?.state === "created" && <button type="button" className="btn primary" onClick={() => setStarting(true)}>Start Claude on {d.key}</button>}
        {d?.state === "draft" && !v.canCreate && <span className="st dim">This project has no ticket command, so drafts can't be created from here.</span>}
      </div>
      {preview && (
        <Confirm title={`Create "${f.title}"`} label={preview.start ? "Create and start" : "Create"} onClose={() => setPreview(null)} go={() => create(preview.start)}
          who="Your team can see the ticket as soon as it's created.">
          <ul className="sheet-list">
            <li>{f.type}{f.labels ? `, labelled ${f.labels}` : ", no labels"}</li>
            <li>{f.assignee === "me" ? "Assigned to you" : f.assignee ? `Assigned to ${f.assignee}` : "Assigned to nobody"}</li>
            <li>{f.points ? `${f.points} point${f.points === "1" ? "" : "s"}` : "No points"}, {sprint.toLowerCase()}</li>
            <li>{f.status ? `Moved to ${f.status}` : "Left in the status new tickets start in"}</li>
            {preview.start && <li>Then a Claude session starts in <b>{f.repo}</b>, in its own worktree. It stops before pushing.</li>}
          </ul>
          {preview.start && <MachinePick m={m} />}
          <details><summary className="st">Exactly what is sent</summary><pre className="draft-sent">{preview.text}</pre></details>
        </Confirm>
      )}
      {starting && (
        <Confirm title={`Start Claude on ${d!.key}`} label="Start" onClose={() => setStarting(false)} go={start} who={`Opens a herdr tab in ${f.repo || "no repo yet"}, in its own worktree. It stops before pushing.`}><MachinePick m={m} /></Confirm>
      )}
    </form>
  );
}
