// Node can lose a time limit for good: a stop that lands while a rejected promise is being
// reported is dropped (nodejs/node#67770; docs/runner-limits.md), and so is the stop of
// worker.terminate(). So `target-ps run` runs scripts in a child process, which writes these
// notes on file descriptor 3 (see scriptWatch in run.ts), and the parent kills the child when
// a call into a script's context outlives its time limit by HARD_STOP_GRACE_MS.

/** One line of JSON on fd 3: a script starts, a call with a time limit starts or ends, the script ends. */
export type Note = { start: string; timeoutMs: number } | { limit: number } | { free: true } | { end: true };

/**
 * How long past its limit a call may run before the child is killed: room for the pauses of a
 * loaded machine (up to 1.5 s seen). Only calls with a time limit are timed; the runner's work
 * with none, which grows with the promises a script made, is not.
 */
export const HARD_STOP_GRACE_MS = 3_000;
// The longest delay setTimeout takes; a longer one fires at once.
const MAX_DELAY_MS = 2_147_483_647;

/**
 * Reads the child's notes, given as text in chunks of any size, and calls `stop` with the
 * script's name and budget when a call with a time limit is still running HARD_STOP_GRACE_MS
 * after that limit. `clear` drops a running timer.
 */
export function hardStop(stop: (script: string, timeoutMs: number) => void): { read(chunk: string): void; clear(): void } {
  let timer: NodeJS.Timeout | undefined;
  let pending = "";
  let script = { name: "", timeoutMs: 0 };
  const clear = () => clearTimeout(timer);
  return {
    clear,
    read(chunk) {
      pending += chunk;
      for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
        const note = JSON.parse(pending.slice(0, i)) as Note;
        pending = pending.slice(i + 1);
        clear();
        if ("start" in note) script = { name: note.start, timeoutMs: note.timeoutMs };
        if (!("limit" in note)) continue;
        const { name, timeoutMs } = script;
        timer = setTimeout(() => stop(name, timeoutMs), Math.min(note.limit + HARD_STOP_GRACE_MS, MAX_DELAY_MS));
      }
    },
  };
}
