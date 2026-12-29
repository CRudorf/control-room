// One request to a herdr socket on its own connection: this Mac's, or another machine's through its tunnel (machines.ts).
import { connect } from "node:net";
import { StringDecoder } from "node:string_decoder";

/** Where to connect for a herdr socket path. On Windows the file only marks it: herdr listens on a named pipe called by the whole path. */
export const listenPath = (path: string, win = process.platform === "win32") => (win && !path.startsWith("\\\\.\\pipe\\") ? `\\\\.\\pipe\\${path}` : path);

export function requestAt<T = any>(socket: string, method: string, params: object = {}, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = connect(socket);
    let buf = "";
    const dec = new StringDecoder("utf8"); // a letter can be split over two packets
    const done = (fn: () => void) => { clearTimeout(timer); sock.destroy(); fn(); };
    const timer = setTimeout(() => done(() => reject(new Error(`herdr ${method}: timed out`))), timeoutMs);
    sock.on("error", (e) => done(() => reject(e)));
    sock.on("connect", () => sock.write(JSON.stringify({ id: method, method, params }) + "\n"));
    sock.on("data", (d) => {
      buf += dec.write(d);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = JSON.parse(buf.slice(0, nl));
      done(() => (msg.error ? reject(new Error(`herdr ${method}: ${msg.error.message ?? msg.error.code}`)) : resolve(msg.result)));
    });
  });
}
