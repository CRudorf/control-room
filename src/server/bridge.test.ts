import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeCommand, openBridge } from "./bridge";
import { listenPath, requestAt } from "./herdrsock";

test("the command fits cmd's line limit and has nothing a shell would change", () => {
  const c = bridgeCommand();
  expect(c.length).toBeLessThan(8000);
  expect(c).toMatch(/^node -e "eval\(Buffer\.from\('[A-Za-z0-9+/=]+','base64'\)\.toString\(\)\)"$/);
});

// sshd on Windows hands the command to cmd, which is given it bare or inside quotes.
for (const c of [bridgeCommand(), `"${bridgeCommand()}"`])
  test.if(process.platform === "win32")(`cmd runs the command${c.startsWith('"') ? " in quotes" : ""}`, async () => {
    const p = spawn("cmd.exe", ["/d", "/c", c], { windowsVerbatimArguments: true, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    p.stdin!.end(JSON.stringify({ id: 1, op: "info" }) + "\n");
    await new Promise((r) => p.on("close", r));
    expect(JSON.parse(out).ok.home).toMatch(/^[A-Z]:/);
  }, 20_000);

// The bridge itself speaks to a named pipe, so the round trip runs on Windows only.
const onWindows = test.if(process.platform === "win32");
onWindows("requests, a stream and commands all go through one bridge", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cr-bridge-")));
  const far = join(dir, "far.sock"), near = listenPath(join(dir, "near.sock"));
  // A stand-in herdr: answers one request per connection, with text longer than one packet.
  const herdr = createServer((s) => s.on("data", (d) => { const m = JSON.parse(d.toString()); s.write(JSON.stringify({ id: m.id, result: { method: m.method, text: "é".repeat(200_000) } }) + "\n"); }));
  await new Promise<void>((r) => herdr.listen(listenPath(far), () => r()));
  const js = bridgeCommand().slice('node -e "'.length, -1);
  // The stand-in is named outright: without it the bridge would find the herdr this machine really runs.
  const b = openBridge(["node", "-e", js], { ...process.env, HERDR_SOCKET_PATH: far });
  try {
    await b.listen(near);
    const all = await Promise.all(["a", "b", "c"].map((m) => requestAt<{ method: string; text: string }>(near, m)));
    expect(all.map((r) => [r.method, r.text.length])).toEqual([["a", 200_000], ["b", 200_000], ["c", 200_000]]);
    expect((await b.call<{ home: string }>("info")).home).toMatch(/^[A-Z]:\\/);
    // Words go to the program as they are: no shell reads them.
    const word = "a b & echo 'x' %PATH% \"y\"";
    expect(await b.call("exec", { argv: ["node", "-e", "process.stdout.write(process.argv[1])", word], ms: 10_000 })).toEqual({ out: word, err: "", code: 0 });
    expect((await b.call<{ code: number }>("exec", { argv: ["node", "-e", "process.exit(3)"], ms: 10_000 })).code).toBe(3);
    await expect(b.call("repos", { root: join(dir, "nope") })).rejects.toThrow();
  } finally { b.close(); herdr.close(); }
  await b.exited;
  await expect(b.call("info")).rejects.toThrow("closed");
}, 30_000);
