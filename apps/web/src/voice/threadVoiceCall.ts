import type {
  VoiceLevels,
  VoiceModeState,
  VoiceSessionTarget,
} from "@t3tools/client-runtime/voice-mode";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { renderReadAloud, ReadAloudFailure } from "./readAloud";
import { splitReadAloudText } from "./readAloudText";
import { startThreadVoiceInput } from "./threadVoiceInput";
import { sendThreadVoiceTurn } from "./threadVoiceTurns";

const isPlaybackFailure = Schema.is(ReadAloudFailure);

export type ThreadCallState = VoiceModeState & {
  readonly stage?: "waiting" | "rendering" | "speaking" | undefined;
};

function playClip(blob: Blob, signal: AbortSignal, started: () => void): Promise<void> {
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  const done = Promise.withResolvers<void>();
  const cancel = () => {
    audio.pause();
    done.reject(signal.reason);
  };
  signal.addEventListener("abort", cancel, { once: true });
  audio.onplaying = started;
  audio.onended = () => done.resolve();
  audio.onerror = () =>
    done.reject(new Error(m(msg("Audio playback could not start. Try replaying it."))));
  void audio.play().catch(done.reject);
  return done.promise.finally(() => {
    audio.onplaying = null;
    audio.onended = null;
    audio.onerror = null;
    signal.removeEventListener("abort", cancel);
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    URL.revokeObjectURL(url);
  });
}

export function startThreadVoiceCall(
  target: VoiceSessionTarget,
  publish: (state: ThreadCallState) => void,
  levels: (sample: VoiceLevels) => void,
) {
  let state: ThreadCallState = {
    target,
    phase: "connecting",
    muted: false,
    captions: [],
    error: null,
    endedReason: null,
  };
  const call = new AbortController();
  let output: AbortController | undefined;
  let latestSequence = 0;
  let mic: ReturnType<typeof startThreadVoiceInput> | undefined;
  let previousRender: Promise<void> = Promise.resolve();

  const update = (changes: Partial<ThreadCallState>) => {
    if (call.signal.aborted) return;
    state = { ...state, ...changes };
    publish(state);
  };
  const stop = (error: string | null = null) => {
    if (call.signal.aborted) return;
    call.abort();
    output?.abort();
    mic?.stop();
    levels({ microphone: 0, speaker: 0 });
    publish({ target, phase: "idle", muted: false, captions: [], error, endedReason: null });
  };

  async function submit(text: string, sequence: number) {
    if (call.signal.aborted) return;
    if (sequence === latestSequence)
      update({ stage: "waiting", captions: [{ role: "user", text, final: true }] });
    try {
      const reply = await sendThreadVoiceTurn({
        target,
        turnId: randomUUID(),
        text,
        signal: call.signal,
      });
      if (call.signal.aborted || sequence !== latestSequence) return;
      if (!reply.trim()) {
        update({ stage: undefined });
        return;
      }
      const parts = searchableMessageSegments({ text: reply, role: "assistant", streaming: false });
      const chunks = splitReadAloudText(parts?.join("\n\n") ?? "");
      const audio = new AbortController();
      output = audio;
      const signal = AbortSignal.any([audio.signal, call.signal]);
      // A previous renderer may still be releasing the host's single playback permit.
      const render = async () => {
        for (const chunk of chunks) {
          signal.throwIfAborted();
          update({ stage: "rendering" });
          const blob = await renderReadAloud(chunk, signal);
          await playClip(blob, signal, () =>
            update({
              stage: "speaking",
              captions: [{ role: "assistant", text: chunk, final: true }],
            }),
          );
        }
      };
      const pending = previousRender.then(render);
      previousRender = pending.catch(() => undefined);
      try {
        await pending;
      } finally {
        if (output === audio) output = undefined;
      }
      if (sequence === latestSequence) update({ stage: undefined });
    } catch (error) {
      if (call.signal.aborted || sequence !== latestSequence) return;
      if (isPlaybackFailure(error)) {
        stop(
          m(
            msg("The reply is in your chat, but voice playback failed ({reason}).", {
              reason: error.reason,
            }),
          ),
        );
      } else {
        stop(error instanceof Error ? error.message : m(msg("Voice conversation ended.")));
      }
    }
  }
  publish(state);
  mic = startThreadVoiceInput({
    onReady: () => update({ phase: "active" }),
    onError: stop,
    onLevel: (microphone) => levels({ microphone, speaker: 0 }),
    onSpeechStart: (sequence) => {
      latestSequence = sequence;
      output?.abort();
      update({ stage: undefined });
    },
    onTranscript: (text, sequence) => void submit(text, sequence),
  });
  if (call.signal.aborted) mic.stop();

  return {
    stop,
    toggleMuted() {
      mic?.setMuted(!state.muted);
      update({ muted: !state.muted });
    },
  };
}
