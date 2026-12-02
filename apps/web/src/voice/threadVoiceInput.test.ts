import { expect, it, vi } from "vite-plus/test";

import { createThreadVoiceActivity } from "./threadVoiceInput";

it("detects speech before transcribing and preserves the lead-in across brief pauses", () => {
  const onSpeechStart = vi.fn();
  const onUtterance = vi.fn<(pcm: Float32Array, sequence: number) => void>();
  const onDurationLimit = vi.fn();
  const activity = createThreadVoiceActivity({ onSpeechStart, onUtterance, onDurationLimit });
  const feed = (frames: number, amplitude: number) => {
    for (let i = 0; i < frames; i++) activity.push(new Float32Array(800).fill(amplitude));
  };

  feed(8, 0.002);
  feed(2, 0.1);
  feed(2, 0.002);
  expect(onSpeechStart).not.toHaveBeenCalled();
  feed(3, 0.1);
  expect(onSpeechStart).toHaveBeenCalledExactlyOnceWith(1);
  expect(onUtterance).not.toHaveBeenCalled();
  feed(8, 0.002);
  feed(4, 0.1);
  feed(12, 0.002);
  expect(onUtterance).not.toHaveBeenCalled();
  feed(1, 0.002);

  expect(onUtterance).toHaveBeenCalledOnce();
  const pcm = onUtterance.mock.calls[0]?.[0];
  expect(pcm?.length).toBe((5 + 8 + 4 + 3) * 800);
  expect(pcm?.[0]).toBeCloseTo(0.002);
  expect(pcm?.[2 * 800]).toBeCloseTo(0.1);
  expect(onUtterance.mock.calls[0]?.[1]).toBe(1);
});

it("drops unfinished speech on reset and bounds continuous utterances", () => {
  const onSpeechStart = vi.fn();
  const onUtterance = vi.fn<(pcm: Float32Array, sequence: number) => void>();
  const onDurationLimit = vi.fn();
  const activity = createThreadVoiceActivity({ onSpeechStart, onUtterance, onDurationLimit });
  const voiced = new Float32Array(800).fill(0.1);
  const quiet = new Float32Array(800);

  for (let i = 0; i < 8; i++) activity.push(voiced);
  expect(onSpeechStart).toHaveBeenCalledOnce();
  activity.reset();
  for (let i = 0; i < 20; i++) activity.push(quiet);
  expect(onUtterance).not.toHaveBeenCalled();

  for (let i = 0; i < 1_800; i++) activity.push(voiced);
  expect(onDurationLimit).toHaveBeenCalledOnce();
  expect(onUtterance).not.toHaveBeenCalled();
  activity.reset();
  for (let i = 0; i < 3; i++) activity.push(voiced);
  for (let i = 0; i < 13; i++) activity.push(quiet);
  expect(onSpeechStart).toHaveBeenLastCalledWith(3);
  expect(onUtterance).toHaveBeenCalledOnce();
  expect(onUtterance.mock.calls[0]?.[1]).toBe(3);
});
