import type { DraftFields } from "./types";

const FIELDS: Record<string, keyof DraftFields> = { title: "title", type: "type", labels: "labels", assignee: "assignee", points: "points", sprint: "sprint", status: "status", repo: "repo" };

/** A ticket file as draft fields: `Header: value` lines, a line of three dashes, then the description. */
export function parseTicketFile(text: string): Partial<DraftFields> {
  const m = text.replace(/\r\n/g, "\n").match(/^([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/);
  if (!m) throw new Error("no line of three dashes between the headers and the description");
  const out: Partial<DraftFields> = { body: m[2].trim() };
  for (const l of m[1].split("\n")) {
    const h = l.match(/^(\w+):\s*(.+)$/), k = h && FIELDS[h[1].toLowerCase()];
    if (k) Object.assign(out, { [k]: h[2].trim() });
  }
  if (!out.title) throw new Error("no Title header");
  return out;
}
