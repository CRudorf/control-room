import { expect, test } from "bun:test";
import { listenPath } from "./herdrsock";

test("on Windows a socket path is reached through its named pipe, once", () => {
  const p = "C:\\Users\\me\\AppData\\Roaming\\herdr\\herdr.sock";
  expect(listenPath(p, true)).toBe(`\\\\.\\pipe\\${p}`);
  expect(listenPath(listenPath(p, true), true)).toBe(`\\\\.\\pipe\\${p}`);
  expect(listenPath("/home/me/herdr.sock", false)).toBe("/home/me/herdr.sock");
});
