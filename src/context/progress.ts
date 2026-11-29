/**
 * machine_code — turn progress accounting.
 *
 * Only changes to the worktree or a `finish` are progress. Notes, plans, and
 * reads are bookkeeping: treating a completed plan step as progress let a run
 * reset its nudge streak 21 times while re-reading the same 3,209-line file
 * for 190 turns.
 */

export interface ToolCallLike {
  name: string;
}

/** True when a turn actually advanced the work. */
export function isMaterialProgress(calls: readonly ToolCallLike[]): boolean {
  return calls.some((call) => call.name === "edit" || call.name === "write" || call.name === "finish");
}

/** Nudge for a run that has only read/recorded for several turns. */
export function progressNudge(streak: number): string {
  return (
    `${streak} turn${streak === 1 ? "" : "s"} since the last edit, write, or finish. ` +
    `Advance the work now: edit the file you are working on or call finish. ` +
    `Notes and plan updates are bookkeeping — they do not count as progress.`
  );
}

/** Intervention for a query repeated often enough to be a read loop. */
export function repeatReadNudge(count: number, label: string, handle: string): string {
  return (
    `You have issued the same inspect call ${count} times (${label}). ` +
    `The current body is re-served in <evidence> under ${handle} — stop re-reading: ` +
    `edit the file or call finish. Prune unrelated handles with ` +
    '`context {action:"forget", evidence:[handle]}` if the section is full.'
  );
}
