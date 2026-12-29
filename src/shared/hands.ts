import type { Agent, WorkItem } from "./types";

/** The session that makes a work item the user's own: one on a machine where only they start work. Automatic work leaves the item alone while it is open. Pure. */
export const handOn = (it: Pick<WorkItem, "agents">): Agent | null => it.agents.find((a) => a.byHand) ?? null;

/**
 * A by-hand machine's sessions as they were when it was last reachable. A sleeping PC must not look like a PC
 * with no sessions, or automatic work would start on what the user has open there. Pure.
 */
export const lastKnown = (was: Agent[]): Agent[] => was.map(({ spent: _, ...a }) => ({ ...a, status: "unknown", focused: false, finishedSeq: null, away: true }));
