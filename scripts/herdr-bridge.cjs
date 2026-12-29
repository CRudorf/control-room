// Runs on a Windows machine, sent over ssh by src/server/bridge.ts and gone when that ssh ends. One JSON object
// per line each way on stdin and stdout: streams to herdr's named pipe, and commands run with no shell.
const net = require("node:net"), cp = require("node:child_process"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const pipe = "\\\\.\\pipe\\" + (process.env.HERDR_SOCKET_PATH || path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "herdr", "herdr.sock"));
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const streams = new Map();
const key = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const ops = {
  info: () => ({ home: os.homedir() }),
  repos: ({ root }) => fs.readdirSync(root).filter((n) => fs.existsSync(path.join(root, n, ".git"))),
  // Whether Claude's config accepts the folder's trust prompt, for it or a folder above it.
  trusted: ({ dir }) => {
    const all = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8")).projects || {};
    const yes = Object.keys(all).filter((k) => all[k].hasTrustDialogAccepted).map(key), d = key(dir);
    return yes.some((k) => d === k || d.startsWith(k + "/"));
  },
  // The end of a session's transcript, or null when it is still `have` bytes long.
  tail: ({ session, have, bytes }) => {
    if (!/^[\w-]+$/.test(session)) return null;
    const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
    const f = fs.readdirSync(root).map((d) => path.join(root, d, session + ".jsonl")).find((p) => fs.existsSync(p));
    if (!f) return null;
    const size = fs.statSync(f).size, from = Math.max(0, size - bytes), b = Buffer.alloc(size - from);
    if (size === have) return null;
    const fd = fs.openSync(f, "r");
    try { fs.readSync(fd, b, 0, b.length, from); } finally { fs.closeSync(fd); }
    const s = b.toString("utf8");
    return { size, text: from ? s.slice(s.indexOf("\n") + 1) : s };
  },
  exec: ({ argv, ms }) => new Promise((res) => cp.execFile(argv[0], argv.slice(1), { timeout: ms, windowsHide: true, maxBuffer: 32 << 20 },
    (e, out, err) => res({ out, err: err || (e ? e.message : ""), code: e ? (typeof e.code === "number" ? e.code : 1) : 0 }))),
};
async function take(m) {
  if (m.op === "open") {
    const s = net.connect(pipe);
    streams.set(m.id, s);
    s.on("data", (d) => say({ id: m.id, ev: "data", d: d.toString("base64") }));
    s.on("error", () => {});
    s.on("close", () => { if (streams.delete(m.id)) say({ id: m.id, ev: "close" }); });
  } else if (m.op === "data") streams.get(m.id)?.write(Buffer.from(m.d, "base64"));
  else if (m.op === "close") { const s = streams.get(m.id); streams.delete(m.id); s?.destroy(); }
  else try { say({ id: m.id, ok: await ops[m.op](m) }); } catch (e) { say({ id: m.id, err: e.message }); }
}
let buf = "";
process.stdin.setEncoding("utf8").on("data", (d) => {
  const lines = (buf + d).split("\n");
  buf = lines.pop();
  for (const l of lines) if (l) void take(JSON.parse(l));
}).on("end", () => process.exit(0));
