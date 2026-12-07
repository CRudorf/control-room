import { afterEach, describe, expect, test } from "bun:test";
import { save } from "./db";
import { askedForLogin, isLoginError, loginAskedIn, loginBack, loginLost, loginLostSince } from "./login";
import type { Note } from "./notify";
import { read, setAdapter } from "./runner";

afterEach(() => {
  save("login_lost", null);
  setAdapter(null);
});

// What Claude prints when its login is gone: a headless run's JSON result, and a session's reply.
const HEADLESS = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
const REPLY = "> This is the control room's weekly loop.\n  Login reached its time limit · Please run /login\n";

describe("login errors", () => {
  test("a headless run's error says why instead of only the exit code", async () => {
    setAdapter(() => Promise.resolve({ out: HEADLESS, err: "", code: 1 }), false);
    const err = await read(["claude", "-p", "--output-format", "json"]).catch((e: Error) => e.message);
    expect(err).toBe("Not logged in · Please run /login");
    expect(isLoginError(`judging links failed: ${err}`)).toBe(true);
  });

  test("stderr still wins, and output that is not JSON falls back to the exit code", async () => {
    setAdapter(() => Promise.resolve({ out: HEADLESS, err: "boom\n", code: 1 }), false);
    await expect(read(["claude"])).rejects.toThrow("boom");
    setAdapter(() => Promise.resolve({ out: "plain text", err: "", code: 1 }), false);
    await expect(read(["claude"])).rejects.toThrow("claude exited 1");
    expect(isLoginError("claude exited 1")).toBe(false);
  });

  test("only a new login error after the prompt counts, not one already on screen", () => {
    expect(loginAskedIn("", REPLY)).toBe(true);
    expect(loginAskedIn(REPLY, REPLY)).toBe(false);
    expect(loginAskedIn(REPLY, REPLY + "Login successful\n> next prompt\n")).toBe(false);
    expect(loginAskedIn(REPLY, REPLY + REPLY)).toBe(true);
  });

  test("the screen is read until the reply shows, and a prompt that lands reads as fine", async () => {
    const screens = ["", "> prompt\n", REPLY];
    let reads = 0;
    expect(await askedForLogin(() => Promise.resolve(screens[Math.min(reads++, 2)]), "", 6, 0)).toBe(true);
    expect(reads).toBe(3);
    expect(await askedForLogin(() => Promise.resolve("> prompt\n✻ Working…"), "", 3, 0)).toBe(false);
    expect(await askedForLogin(() => Promise.reject(new Error("pane gone")), "", 2, 0)).toBe(false);
  });

  test("the first failure notifies once, and a prompt that lands arms it again", () => {
    const sent: Note[] = [];
    loginLost("agent loop-2026-12-07", (n) => sent.push(n));
    loginLost("The suggestion judge", (n) => sent.push(n));
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ title: "Claude needs /login", loud: true, thread: "login" });
    expect(sent[0].body).toContain("agent loop-2026-12-07");
    expect(loginLostSince()?.where).toBe("agent loop-2026-12-07");
    loginBack();
    expect(loginLostSince()).toBeNull();
    loginLost("The suggestion judge", (n) => sent.push(n));
    expect(sent.length).toBe(2);
  });
});
