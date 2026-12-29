// The link to a Windows machine's herdr. It listens on a named pipe, which ssh can't forward, and Windows has none
// of the commands machines.ts runs on a Mac. So one ssh runs scripts/herdr-bridge.cjs there, and everything goes
// through its stdin and stdout: no port opens on either machine, and nothing stays there when the ssh ends.
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { ROOT } from "./config";

/** The command that runs the bridge there. Base64 without spaces, so cmd, the shell sshd uses on Windows unless told otherwise, reads it whole; PowerShell would not. Pure but for the file. */
export const bridgeCommand = () =>
  `node -e "eval(Buffer.from('${Buffer.from(readFileSync(join(ROOT, "scripts", "herdr-bridge.cjs"), "utf8").replace(/\r\n/g, "\n")).toString("base64")}','base64').toString())"`;

type Reply = { id: number; ok?: unknown; err?: string; ev?: "data" | "close"; d?: string };
export type Bridge = {
  call<T>(op: "info" | "repos" | "trusted" | "exec" | "tail", args?: object, timeoutMs?: number): Promise<T>;
  /** Serves the far herdr on a local socket path. */
  listen(path: string): Promise<void>;
  close(): void;
  exited: Promise<string>;
};

/** Starts `cmd`, which must end up running the bridge, and speaks to it. `exited` gives its last error line. */
export function openBridge(cmd: string[], env: Record<string, string | undefined> = process.env): Bridge {
  const proc = Bun.spawn(cmd, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const calls = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  const streams = new Map<number, Socket>();
  let next = 1, over = false;
  const servers: ReturnType<typeof createServer>[] = [];
  const say = (o: object) => { if (over) return; proc.stdin.write(JSON.stringify(o) + "\n"); void proc.stdin.flush(); };
  const errText = new Response(proc.stderr).text().catch(() => "");
  const end = (why: string) => {
    over = true;
    for (const c of calls.values()) c.no(new Error(why));
    calls.clear();
    for (const s of streams.values()) s.destroy();
    streams.clear();
    for (const s of servers) s.close();
  };
  void (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      const lines = (buf + dec.decode(chunk, { stream: true })).split("\n");
      buf = lines.pop()!;
      for (const l of lines) {
        let m: Reply;
        try { m = JSON.parse(l); } catch { continue; } // a login banner
        const s = streams.get(m.id), c = calls.get(m.id);
        if (m.ev === "data") s?.write(Buffer.from(m.d!, "base64"));
        else if (m.ev === "close") { streams.delete(m.id); s?.end(); }
        else if (c) { calls.delete(m.id); if (m.err !== undefined) c.no(new Error(m.err)); else c.ok(m.ok); }
      }
    }
  })().catch(() => {});
  const exited = proc.exited.then(async () => {
    const why = (await errText).trim().split("\n").pop()?.trim() || "the connection closed";
    end(why);
    return why;
  });
  return {
    exited,
    call: (op, args = {}, timeoutMs = 20_000) => new Promise((ok, no) => {
      if (over) return no(new Error("the connection closed"));
      const id = next++;
      const timer = setTimeout(() => { calls.delete(id); no(new Error(`${op} timed out`)); }, timeoutMs);
      calls.set(id, { ok: (v) => { clearTimeout(timer); ok(v); }, no: (e) => { clearTimeout(timer); no(e); } });
      say({ id, op, ...args });
    }),
    listen: (path) => new Promise((ok, no) => {
      const server = createServer((s) => {
        const id = next++;
        streams.set(id, s);
        say({ id, op: "open" });
        s.on("data", (d) => say({ id, op: "data", d: d.toString("base64") }));
        s.on("error", () => {});
        s.on("close", () => { if (streams.delete(id)) say({ id, op: "close" }); });
      });
      servers.push(server);
      server.once("error", no);
      server.listen(path, () => ok());
    }),
    close: () => { end("the connection closed"); proc.kill(); },
  };
}
