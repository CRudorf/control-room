// `bun run draft <file>`: adds drafts to the running control room, for a session that found work worth a ticket.
// The file is a ticket file (header lines, a line of dashes, then the description) or a JSON list of drafts.
import { readFileSync } from "node:fs";
import { PORT, TOKEN_PATH } from "./config";
import { HOSTNAME } from "./security";
import { parseTicketFile } from "../shared/ticketfile";

const path = process.argv[2];
if (!path) { console.error("usage: bun run draft <ticket file, or a .json list of drafts>"); process.exit(2); }
const text = readFileSync(path, "utf8");
const list: object[] = path.endsWith(".json") ? JSON.parse(text) : [parseTicketFile(text)];
let failed = false;
for (const d of list) {
  try {
    const cookie = `cr=${readFileSync(TOKEN_PATH, "utf8").trim()}`;
    const r = await fetch(`http://${HOSTNAME}:${PORT}/api/drafts/save`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(d) });
    const b = (await r.json()) as { error?: string; draft?: { id: string; title: string } };
    if (!r.ok || !b.draft) throw new Error(b.error ?? String(r.status));
    console.log(`drafted ${b.draft.id}: ${b.draft.title}`);
  } catch (e) { failed = true; console.error(`not drafted: ${(d as { title?: string }).title ?? "?"}: ${(e as Error).message}`); }
}
if (failed) process.exit(1);
