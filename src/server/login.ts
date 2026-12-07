// Claude's login for a project's config folder can expire. Then every prompt gets "Please run /login"
// back, and a start or a message still reads as done, because Claude did take the prompt. A headless
// run exits 1. This finds that reply on the agent's screen or in a run's error, sends one loud
// notification, and stays quiet until a prompt lands again.
import { PORT } from "./config";
import { load, save } from "./db";
import { send } from "./notifier";
import type { Note } from "./notify";

const ASK = /Please run \/login/g;
const asks = (s: string) => s.match(ASK)?.length ?? 0;

/** Whether a text (a run's error, a screen) has Claude's login error. */
export const isLoginError = (text: string) => asks(text) > 0;

/** Whether Claude answered a prompt with a login error: the screen after the prompt has more of them than before it. */
export const loginAskedIn = (before: string, after: string) => asks(after) > asks(before);

/**
 * Reads the agent's screen a few times after a prompt, and says whether Claude asked for /login.
 * Claude answers a prompt with no login at once, so a few seconds are enough.
 */
export async function askedForLogin(screen: () => Promise<string>, before: string, tries = 6, gapMs = 500): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await Bun.sleep(gapMs);
    if (loginAskedIn(before, await screen().catch(() => before))) return true;
  }
  return false;
}

type Lost = { at: string; where: string };

/** The first login failure since the last prompt that landed, or null when the login works. */
export const loginLostSince = () => load<Lost>("login_lost");

/** Records a prompt or a run that got a login error. Only the first one after a working login notifies. Tests pass their own `notify`. */
export function loginLost(where: string, notify: (n: Note) => void = send) {
  if (loginLostSince()) return;
  save("login_lost", { at: new Date().toISOString(), where } satisfies Lost);
  notify({ title: "Claude needs /login", loud: true, thread: "login", url: `http://127.0.0.1:${PORT}/`,
    body: `${where} got "Please run /login". Every Claude prompt from the control room fails until you run /login in one of this project's Claude tabs.` });
}

/** A prompt landed, so the login works: the next failure notifies again. */
export function loginBack() {
  if (loginLostSince()) save("login_lost", null);
}
