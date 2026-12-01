import { describe, expect, it } from "vite-plus/test";

import { ReadAloudFailure, ReadAloudMismatch, renderVerifiedReadAloudChunks } from "./readAloud";

const first = "Amber owls cross quiet rivers.";
const second = "Blue birds circle above fields.";
const third = "Distant bells ring at noon.";
const fourth = "Warm winds follow the trail.";
const left = first + " " + second;
const right = third + " " + fourth;
const full = left + " " + right;

describe("Read Aloud per-chunk recovery", () => {
  it("preserves verified prefixes and appends recovered spans in source order", async () => {
    const prefix = "Only the saved prefix.";
    const suffix = "Only the saved suffix.";
    const calls: string[] = [];
    const progress: number[][] = [];
    const audio = await renderVerifiedReadAloudChunks(
      [prefix, full, suffix],
      new AbortController().signal,
      async (part) => {
        calls.push(part);
        if (part === full && calls.length === 2) throw new DOMException("Timeout", "TimeoutError");
        if (part === full || part === left) throw new ReadAloudMismatch();
        return new Blob([part]);
      },
      (completed, total) => progress.push([completed, total]),
    );
    expect(calls).toEqual([prefix, full, full, left, first, second, right, suffix]);
    expect(await Promise.all(audio.map((clip) => clip.text()))).toEqual([
      prefix,
      first,
      second,
      right,
      suffix,
    ]);
    expect(progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it("allows one same-span retry for a tiny mismatch and keeps a second timeout terminal", async () => {
    const calls: string[] = [];
    const error = { reason: "expired" };
    const result = renderVerifiedReadAloudChunks(
      [first, second, third],
      new AbortController().signal,
      async (part) => {
        calls.push(part);
        if (calls.length === 1) throw new ReadAloudMismatch();
        if (part === second) throw error;
        return new Blob([part]);
      },
    );
    await expect(result).rejects.toBe(error);
    expect(calls).toEqual([first, first, second, second]);
  });

  it("charges at most eight attempts to an original chunk, including retries below it", async () => {
    const calls: string[] = [];
    const result = renderVerifiedReadAloudChunks(
      [full, "Leave the remaining clip alone."],
      new AbortController().signal,
      async (part) => {
        calls.push(part);
        if (
          [full, left, right].includes(part) ||
          ([first, third].includes(part) && calls.indexOf(part) === calls.length - 1)
        )
          throw new ReadAloudMismatch();
        return new Blob([part]);
      },
    );
    await expect(result).rejects.toBeInstanceOf(ReadAloudMismatch);
    expect(calls).toEqual([full, left, first, first, second, right, third, third]);
  });

  it("does not repeat long text that has no safe source boundary", async () => {
    const unspaced = "这是一个需要读取的很长很长的中文句子".repeat(4);
    const calls: string[] = [];
    const result = renderVerifiedReadAloudChunks(
      [unspaced],
      new AbortController().signal,
      async (part) => {
        calls.push(part);
        throw new ReadAloudMismatch();
      },
    );
    await expect(result).rejects.toBeInstanceOf(ReadAloudMismatch);
    expect(calls).toEqual([unspaced]);
  });

  it.each([
    { reason: "rate_limited" },
    { reason: "account" },
    { reason: "unsafe_route" },
    { reason: "unavailable_guard" },
    new ReadAloudFailure({ reason: "unverified" }),
  ])("does not retry terminal failure %j", async (error) => {
    const calls: string[] = [];
    const result = renderVerifiedReadAloudChunks(
      [full],
      new AbortController().signal,
      async (part) => {
        calls.push(part);
        throw error;
      },
    );
    await expect(result).rejects.toBe(error);
    expect(calls).toEqual([full]);
  });

  it("does not accept a delayed retry result, replay verified audio, or start another part after Stop", async () => {
    const stop = new AbortController();
    const reason = new DOMException("Stopped", "AbortError");
    const inFlight = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Blob>();
    const calls: string[] = [];
    const result = renderVerifiedReadAloudChunks(
      [first, second, third],
      stop.signal,
      async (part, signal) => {
        calls.push(part);
        expect(signal).toBe(stop.signal);
        if (part === first) return new Blob([part]);
        if (calls.length === 2) throw new DOMException("Timeout", "TimeoutError");
        inFlight.resolve();
        return finish.promise;
      },
    );
    await inFlight.promise;
    stop.abort(reason);
    finish.resolve(new Blob(["stale audio"]));
    await expect(result).rejects.toBe(reason);
    expect(calls).toEqual([first, second, second]);
  });
});
