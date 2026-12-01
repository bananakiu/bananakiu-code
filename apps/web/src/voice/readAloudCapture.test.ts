import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  captureReadAloudTrack,
  joinReadAloudAudio,
  joinVerifiedReadAloudWavs,
} from "./readAloudCapture";

function buffer(sampleRate: number, ...channels: number[][]): AudioBuffer {
  const samples = channels.map((channel) => Float32Array.from(channel));
  const length = samples[0]?.length ?? 0;
  return {
    sampleRate,
    numberOfChannels: samples.length,
    length,
    duration: length / sampleRate,
    getChannelData: (channel) => samples[channel] ?? new Float32Array(),
    copyFromChannel: () => {
      throw new Error("Unexpected channel copy");
    },
    copyToChannel: () => {
      throw new Error("Unexpected channel copy");
    },
  };
}

function startCapture() {
  const sampleRate = 48_000;
  const block = buffer(sampleRate, Array<number>(2048).fill(0));
  const processor: {
    onaudioprocess: ((event: Pick<AudioProcessingEvent, "inputBuffer">) => void) | null;
    connect: () => typeof gain;
    disconnect: () => void;
  } = {
    onaudioprocess: null,
    connect: () => gain,
    disconnect: () => undefined,
  };
  const gain = { gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined };
  const context = {
    sampleRate,
    currentTime: 0,
    createMediaStreamSource: () => ({ connect: () => processor, disconnect: () => undefined }),
    createScriptProcessor: () => processor,
    createGain: () => gain,
    resume: async () => undefined,
    close: async () => undefined,
  };
  vi.useFakeTimers();
  vi.stubGlobal("AudioContext", function AudioContextStub() {
    return context;
  });
  vi.stubGlobal("MediaStream", vi.fn());
  vi.stubGlobal(
    "Audio",
    class {
      async play() {}
      pause() {}
    },
  );
  vi.stubGlobal("AudioBuffer", function AudioBufferStub(options: AudioBufferOptions) {
    return buffer(options.sampleRate, Array<number>(options.length).fill(0));
  });
  const track = Object.assign(new EventTarget(), {
    kind: "audio",
    readyState: "live",
  });
  const capture = captureReadAloudTrack(track as MediaStreamTrack);
  return {
    capture,
    endTrack() {
      track.readyState = "ended";
      track.dispatchEvent(new Event("ended"));
    },
    emit(count: number, amplitude = 0) {
      block.getChannelData(0).fill(amplitude);
      for (let index = 0; index < count; index++) {
        context.currentTime += block.duration;
        processor.onaudioprocess?.({ inputBuffer: block });
      }
    },
  };
}

describe("read-aloud capture drain", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts a fresh silence window at turn completion and resets it for a late tail", async () => {
    const { capture, emit, endTrack } = startCapture();
    try {
      emit(1, 0.2);
      emit(30);
      const settled = vi.fn();
      const drain = capture.waitForDrain(new AbortController().signal).then(settled);
      emit(20);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();

      emit(1, 0.1);
      endTrack();
      emit(25);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();

      emit(1);
      await drain;
      expect(settled).toHaveBeenCalledOnce();
      const samples = (await capture.finish()).getChannelData(0);
      expect(samples[samples.length - 7_201]).toBeCloseTo(0.1);
      expect(samples[samples.length - 7_200]).toBe(0);
    } finally {
      capture.dispose();
    }
  });

  it.each([0, 30])("times out without audible PCM after %i silent blocks", async (blocks) => {
    const { capture, emit } = startCapture();
    try {
      const rejected = expect(capture.waitForDrain(new AbortController().signal)).rejects.toThrow(
        "Timed out waiting for read-aloud audio to drain",
      );
      emit(blocks);
      await vi.advanceTimersByTimeAsync(7_000);
      await rejected;
    } finally {
      capture.dispose();
    }
  });

  it("rejects immediately on cancellation and clears the timeout", async () => {
    const { capture, emit } = startCapture();
    try {
      emit(1, 0.2);
      const controller = new AbortController();
      const rejected = expect(capture.waitForDrain(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      controller.abort();
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      capture.dispose();
    }
  });
});

describe("joinReadAloudAudio", () => {
  it("resamples, mixes to mono, clips PCM16, and preserves silence across chunks", async () => {
    const blob = joinReadAloudAudio([buffer(24_000, [2, 0], [0, 0]), buffer(48_000, [0, -2, 0])]);
    expect(blob.type).toBe("audio/wav");
    const bytes = await blob.arrayBuffer();
    const header = new DataView(bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(bytes.slice(8, 16))).toBe("WAVEfmt ");
    expect(header.getUint32(4, true)).toBe(bytes.byteLength - 8);
    expect(header.getUint16(20, true)).toBe(1);
    expect(header.getUint16(22, true)).toBe(1);
    expect(header.getUint32(24, true)).toBe(48_000);
    expect(header.getUint16(34, true)).toBe(16);
    expect(header.getUint32(40, true)).toBe(14);
    expect(Array.from({ length: 7 }, (_, i) => header.getInt16(44 + i * 2, true))).toEqual([
      32767, 16384, 0, 0, 0, -32768, 0,
    ]);
  });

  it("rejects missing audio and oversized joins before reading sample data", () => {
    expect(() => joinReadAloudAudio([])).toThrow("no chunks");
    const oversized = { ...buffer(48_000, [0]), length: Number.MAX_SAFE_INTEGER };
    expect(() => joinReadAloudAudio([oversized])).toThrow(RangeError);
  });
});

describe("joinVerifiedReadAloudWavs", () => {
  it("preserves the PCM sequence and writes a common header", async () => {
    const first = buffer(48_000, [0.5, 0, -1]);
    const second = buffer(48_000, [1, -0.5]);
    const joined = joinVerifiedReadAloudWavs([
      joinReadAloudAudio([first]),
      joinReadAloudAudio([second]),
    ]);
    expect(joined.type).toBe("audio/wav");
    expect(joined.size).toBe(54);
    expect(await joined.arrayBuffer()).toEqual(
      await joinReadAloudAudio([first, second]).arrayBuffer(),
    );
  });

  it("joins beyond ten minutes and rejects oversized chunks and RIFF overflow", async () => {
    const dataBytes = 48_000 * 60 * 10 * 2;
    const small = joinReadAloudAudio([buffer(48_000, [0])]);
    const header = new DataView(await small.slice(0, 44).arrayBuffer());
    header.setUint32(4, dataBytes + 36, true);
    header.setUint32(40, dataBytes, true);
    const zeros = new Blob([new Uint8Array(96_000)]);
    const long = new Blob([header, ...Array.from({ length: 600 }, () => zeros)], {
      type: small.type,
    });

    const joined = joinVerifiedReadAloudWavs([long, small]);
    expect(joined.size).toBe(dataBytes + 46);
    const joinedHeader = new DataView(await joined.slice(0, 44).arrayBuffer());
    expect(joinedHeader.getUint32(4, true)).toBe(dataBytes + 38);
    expect(joinedHeader.getUint32(40, true)).toBe(dataBytes + 2);

    expect(() =>
      joinVerifiedReadAloudWavs([new Blob([long, small.slice(44)], { type: small.type })]),
    ).toThrow("invalid type or size");
    expect(() => joinVerifiedReadAloudWavs(Array.from({ length: 75 }, () => long))).toThrow(
      "WAV size limit",
    );
  });

  it("rejects empty, truncated, misaligned, and incorrectly typed input", () => {
    const wav = joinReadAloudAudio([buffer(48_000, [0])]);
    expect(() => joinVerifiedReadAloudWavs([])).toThrow("no chunks");
    for (const invalid of [
      wav.slice(0, 0, wav.type),
      wav.slice(0, 43, wav.type),
      wav.slice(0, 44, wav.type),
      wav.slice(0, 45, wav.type),
      wav.slice(0, wav.size, "audio/mpeg"),
    ]) {
      expect(() => joinVerifiedReadAloudWavs([wav, invalid])).toThrow("invalid type or size");
    }
  });
});
