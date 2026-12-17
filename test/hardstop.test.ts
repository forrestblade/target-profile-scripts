import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HARD_STOP_GRACE_MS, hardStop } from "../src/hardstop.js";

const line = (note: object) => `${JSON.stringify(note)}\n`;

describe("hardStop", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function watch() {
    const stopped: [string, number][] = [];
    const watcher = hardStop((name, timeoutMs) => stopped.push([name, timeoutMs]));
    return { stopped, read: watcher.read, clear: watcher.clear };
  }

  it("stops a call that outlives its limit by the grace, and names the script and its budget", () => {
    const { stopped, read } = watch();
    read(line({ start: "hang", timeoutMs: 100 }) + line({ limit: 100 }));
    vi.advanceTimersByTime(100 + HARD_STOP_GRACE_MS - 1);
    expect(stopped).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(stopped).toEqual([["hang", 100]]);
  });

  it("leaves a call alone that ended within its limit and the grace", () => {
    const { stopped, read } = watch();
    read(line({ start: "s", timeoutMs: 100 }) + line({ limit: 100 }));
    vi.advanceTimersByTime(100 + HARD_STOP_GRACE_MS - 1);
    read(line({ free: true }));
    vi.advanceTimersByTime(60_000);
    expect(stopped).toEqual([]);
  });

  // Quinn's M1: a loop of fulfilled promises timed out at 2,000 ms, and handling its promises
  // with no time limit took seconds more; the hard stop killed that run and blamed Node.
  it("does not count the runner's steps with no time limit, however long", () => {
    const { stopped, read } = watch();
    read(line({ start: "promises", timeoutMs: 2_000 }) + line({ limit: 2_000 }));
    vi.advanceTimersByTime(2_100);
    read(line({ free: true }));
    vi.advanceTimersByTime(60_000);
    read(line({ limit: 250 }));
    vi.advanceTimersByTime(300);
    read(line({ free: true }) + line({ end: true }));
    vi.advanceTimersByTime(60_000);
    expect(stopped).toEqual([]);
  });

  it("times nothing between a script's start and its first call", () => {
    const { stopped, read } = watch();
    read(line({ start: "s", timeoutMs: 100 }));
    vi.advanceTimersByTime(60_000);
    expect(stopped).toEqual([]);
  });

  it("times each call from its own start, with its own limit", () => {
    const { stopped, read } = watch();
    read(line({ start: "s", timeoutMs: 100 }) + line({ limit: 100 }) + line({ free: true }));
    vi.advanceTimersByTime(10_000);
    read(line({ limit: 250 }));
    vi.advanceTimersByTime(250 + HARD_STOP_GRACE_MS - 1);
    expect(stopped).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(stopped).toEqual([["s", 100]]);
  });

  it("reads notes split across chunks and several in one", () => {
    const { stopped, read } = watch();
    const text = line({ start: "a", timeoutMs: 100 }) + line({ limit: 100 }) + line({ free: true }) + line({ end: true }) + line({ start: "b", timeoutMs: 100 }) + line({ limit: 100 });
    for (const ch of text) read(ch);
    vi.advanceTimersByTime(100 + HARD_STOP_GRACE_MS);
    expect(stopped).toEqual([["b", 100]]);
  });

  it("caps a delay longer than setTimeout takes", () => {
    const { stopped, read } = watch();
    read(line({ start: "s", timeoutMs: 4_294_967_295 }) + line({ limit: 4_294_967_295 }));
    vi.advanceTimersByTime(1_000);
    expect(stopped).toEqual([]);
  });

  it("clears the timer when told to", () => {
    const { stopped, read, clear } = watch();
    read(line({ start: "s", timeoutMs: 100 }) + line({ limit: 100 }));
    clear();
    vi.advanceTimersByTime(60_000);
    expect(stopped).toEqual([]);
  });
});
