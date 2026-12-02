import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { renderReadAloud } from "./readAloud";
import { startThreadVoiceCall } from "./threadVoiceCall";
import { startThreadVoiceInput } from "./threadVoiceInput";
import { sendThreadVoiceTurn } from "./threadVoiceTurns";

vi.mock("./threadVoiceInput", () => ({ startThreadVoiceInput: vi.fn() }));
vi.mock("./threadVoiceTurns", () => ({ sendThreadVoiceTurn: vi.fn() }));
vi.mock("./readAloud", async (load) => ({
  ReadAloudFailure: (await load<typeof import("./readAloud")>()).ReadAloudFailure,
  renderReadAloud: vi.fn(),
}));

const target = {
  environmentId: EnvironmentId.make("voice-environment"),
  threadId: ThreadId.make("voice-thread"),
};

function beginCall() {
  const recorder = {
    stop: vi.fn(),
    setMuted: vi.fn(),
  };
  const submit = vi.mocked(sendThreadVoiceTurn).mockReset();
  const render = vi.mocked(renderReadAloud).mockReset();
  const start = vi.mocked(startThreadVoiceInput).mockReset().mockReturnValue(recorder);
  const publish = vi.fn<Parameters<typeof startThreadVoiceCall>[1]>();
  const levels = vi.fn<Parameters<typeof startThreadVoiceCall>[2]>();
  const call = startThreadVoiceCall(target, publish, levels);
  const input = start.mock.calls[0]?.[0];
  if (!input) throw new Error("Expected a microphone session");
  return { call, input, recorder, submit, render, publish, levels };
}

it("suppresses a superseded reply and immediately stops playback on the next onset", async () => {
  const { call, input, submit, render, publish } = beginCall();
  using cleanup = new DisposableStack();
  cleanup.defer(() => call.stop());
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  submit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  render.mockResolvedValue(new Blob(["audio"], { type: "audio/wav" }));
  const started = Promise.withResolvers<FakeAudio>();
  const released = Promise.withResolvers<string>();
  class FakeAudio {
    onplaying: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readonly pause = vi.fn();
    readonly removeAttribute = vi.fn();
    readonly load = vi.fn();

    play() {
      this.onplaying?.();
      started.resolve(this);
      return Promise.resolve();
    }
  }
  vi.stubGlobal("Audio", FakeAudio);
  cleanup.defer(() => vi.unstubAllGlobals());
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:reply");
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(released.resolve);
  cleanup.defer(() => {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  });

  input.onReady();
  input.onSpeechStart(1);
  input.onTranscript("First question", 1);
  input.onSpeechStart(2);
  first.resolve("Reply to interrupted question");
  await first.promise;
  expect(render).not.toHaveBeenCalled();

  input.onTranscript("Second question", 2);
  second.resolve("Reply to second question");
  const audio = await started.promise;
  expect(render).toHaveBeenCalledExactlyOnceWith(
    "Reply to second question",
    expect.any(AbortSignal),
  );
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "speaking" }));

  input.onSpeechStart(3);
  expect(audio.pause).toHaveBeenCalledOnce();
  expect(render.mock.calls[0]?.[1].aborted).toBe(true);
  expect(await released.promise).toBe("blob:reply");
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: "active", stage: undefined }),
  );
});

it("can mute and unmute, and tears down a pending pinned-thread turn without playing it", async () => {
  const { call, input, recorder, submit, render, publish, levels } = beginCall();
  using cleanup = new DisposableStack();
  cleanup.defer(() => call.stop());
  const reply = Promise.withResolvers<string>();
  submit.mockReturnValueOnce(reply.promise);
  input.onReady();

  call.toggleMuted();
  expect(recorder.setMuted).toHaveBeenLastCalledWith(true);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ muted: true }));
  call.toggleMuted();
  expect(recorder.setMuted).toHaveBeenLastCalledWith(false);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ muted: false }));

  input.onSpeechStart(1);
  input.onTranscript("Question before leaving the thread", 1);
  const submitted = submit.mock.calls[0]?.[0];
  expect(submitted?.target).toEqual(target);
  call.stop();
  expect(submitted?.signal.aborted).toBe(true);
  expect(recorder.stop).toHaveBeenCalledOnce();
  expect(levels).toHaveBeenLastCalledWith({ microphone: 0, speaker: 0 });
  const stopped = publish.mock.lastCall?.[0];
  expect(stopped).toEqual(expect.objectContaining({ phase: "idle", error: null }));

  reply.resolve("Late reply after leaving the thread");
  input.onTranscript("Late audio after leaving the thread", 2);
  await reply.promise;
  expect(render).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledOnce();
  expect(publish.mock.lastCall?.[0]).toBe(stopped);
});

it("skips rendering when the completed turn has no speakable response", async () => {
  const { call, input, submit, render, publish } = beginCall();
  using cleanup = new DisposableStack();
  cleanup.defer(() => call.stop());
  const reply = Promise.withResolvers<string>();
  submit.mockReturnValueOnce(reply.promise);
  input.onReady();
  input.onSpeechStart(1);
  input.onTranscript("Question", 1);
  reply.resolve("");
  await reply.promise;
  expect(render).not.toHaveBeenCalled();
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: "active", stage: undefined }),
  );
});
