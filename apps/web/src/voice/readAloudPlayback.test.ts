import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ReadAloudFailure, renderReadAloud } from "./readAloud";
import { readAloudPlayback } from "./readAloudPlayback";

vi.mock("./readAloud", { spy: true });

class TestAudio extends EventTarget {
  static latest: TestAudio;
  currentTime = 0;
  playbackRate = 1;
  pause = vi.fn();
  play = vi.fn(async () => {});
  constructor() {
    super();
    TestAudio.latest = this;
  }
}

afterEach(() => {
  readAloudPlayback.leave();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Read aloud playback", () => {
  it("silences stale renders, stops and restarts a buffered clip with the selected speed", async () => {
    vi.stubGlobal("Audio", TestAudio);
    using revoke = vi.spyOn(URL, "revokeObjectURL");
    const render = vi.mocked(renderReadAloud);
    const stale = Promise.withResolvers<Blob>();
    const blob = new Blob(["verified audio"]);
    render.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(blob);

    const first = readAloudPlayback.start("first", "First message", "source");
    const canceledSignal = render.mock.calls[0]?.[1];
    readAloudPlayback.stop("first");
    expect(readAloudPlayback.getSnapshot()).toBeNull();
    const skipped = readAloudPlayback.start("queued", "Superseded message", "source");
    const second = readAloudPlayback.start("second", "Second message", "source");
    expect(canceledSignal?.aborted).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);
    stale.resolve(blob);
    await Promise.all([first, skipped, second]);
    const audio = TestAudio.latest;
    expect(TestAudio.latest).toBe(audio);
    expect(readAloudPlayback.getSnapshot()).toMatchObject({
      messageKey: "second",
      phase: "playing",
      rate: 1,
    });
    readAloudPlayback.changeRate("second");
    expect(audio.playbackRate).toBe(1.25);

    audio.currentTime = 4;
    readAloudPlayback.stop("second");
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(audio.currentTime).toBe(0);
    expect(readAloudPlayback.getSnapshot()?.phase).toBe("ready");

    await readAloudPlayback.start("second", "Second message", "source");
    expect(render).toHaveBeenCalledTimes(2);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.playbackRate).toBe(1.25);
    readAloudPlayback.stop("second");
    expect(revoke).not.toHaveBeenCalled();
    readAloudPlayback.leave("source");
    expect(revoke).toHaveBeenCalledOnce();
    expect(readAloudPlayback.getSnapshot()).toBeNull();
  });

  it("shows multipart progress and clears it only when leaving its source conversation", async () => {
    const result = Promise.withResolvers<Blob>();
    let progress: ((completed: number, total: number) => void) | undefined;
    vi.mocked(renderReadAloud).mockImplementationOnce((_text, _signal, onProgress) => {
      progress = onProgress;
      return result.promise;
    });
    const pending = readAloudPlayback.start("reply", "Long response", "source");
    progress?.(0, 1);
    expect(readAloudPlayback.getSnapshot()?.progress).toBeUndefined();
    progress?.(2, 3);
    expect(readAloudPlayback.getSnapshot()?.progress).toEqual({ completed: 2, total: 3 });
    readAloudPlayback.leave("unrelated");
    expect(readAloudPlayback.getSnapshot()?.messageKey).toBe("reply");
    readAloudPlayback.leave("source");
    expect(readAloudPlayback.getSnapshot()).toBeNull();
    progress?.(3, 3);
    result.resolve(new Blob());
    await pending;
    expect(readAloudPlayback.getSnapshot()).toBeNull();
  });

  it("publishes the safe failure reason and discards the private error message", async () => {
    vi.mocked(renderReadAloud).mockRejectedValueOnce(
      new ReadAloudFailure({ reason: "unverified" }),
    );
    await readAloudPlayback.start("mismatch", "A saved response", "source");
    expect(readAloudPlayback.getSnapshot()).toMatchObject({
      messageKey: "mismatch",
      phase: "render-error",
      failure: "unverified",
    });
    expect(readAloudPlayback.getSnapshot()).not.toHaveProperty("error");
    readAloudPlayback.stop("mismatch");
  });
});
