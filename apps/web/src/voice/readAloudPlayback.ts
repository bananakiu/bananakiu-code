import * as Schema from "effect/Schema";

import { ReadAloudFailure, renderReadAloud } from "./readAloud";

type PlaybackSource = { messageKey: string; conversationKey: string };

type Playback = PlaybackSource & {
  phase: "rendering" | "playing" | "ready" | "render-error" | "play-error";
  rate: number;
  progress?: { completed: number; total: number };
  failure?: ReadAloudFailure["reason"];
};

const isReadAloudFailure = Schema.is(ReadAloudFailure);
const rates = [1, 1.25, 1.5, 1.75, 2] as const;
let playback: Playback | null = null;
let rate: number = rates[0];
let request: AbortController | null = null;
let rendering: Promise<void> | null = null;
let clip: { audio: HTMLAudioElement; url: string; text: string } | null = null;
let activeAttempt: symbol | null = null;
const listeners = new Set<() => void>();

function publish(value: Playback | null) {
  playback = value;
  for (const listen of listeners) listen();
}

function stopAudio(audio: HTMLAudioElement) {
  activeAttempt = null;
  audio.pause();
  audio.currentTime = 0;
}

function releaseClip() {
  if (!clip) return;
  stopAudio(clip.audio);
  URL.revokeObjectURL(clip.url);
  clip = null;
}

async function play(audio: HTMLAudioElement, source: PlaybackSource) {
  audio.playbackRate = rate;
  publish({ ...source, phase: "playing", rate });
  const attempt = Symbol();
  activeAttempt = attempt;
  try {
    await audio.play();
  } catch {
    if (activeAttempt === attempt) {
      publish({ ...source, phase: "play-error", rate });
    }
  }
}

export const readAloudPlayback = {
  subscribe(listen: () => void) {
    listeners.add(listen);
    return () => listeners.delete(listen);
  },
  getSnapshot() {
    return playback;
  },
  async start(messageKey: string, text: string, conversationKey: string) {
    const source = { messageKey, conversationKey };
    if (
      playback?.messageKey === messageKey &&
      playback.conversationKey === conversationKey &&
      clip?.text === text
    ) {
      stopAudio(clip.audio);
      await play(clip.audio, source);
      return;
    }
    request?.abort();
    releaseClip();
    const controller = new AbortController();
    request = controller;
    publish({ ...source, phase: "rendering", rate });
    const previous = rendering;
    const render = async () => {
      if (previous) await previous;
      if (controller.signal.aborted) return;
      try {
        const blob = await renderReadAloud(text, controller.signal, (completed, total) => {
          if (!controller.signal.aborted && total > 1) {
            publish({ ...source, phase: "rendering", rate, progress: { completed, total } });
          }
        });
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        clip = { audio, url, text };
        audio.addEventListener("ended", () => {
          if (clip?.audio === audio && audio.ended) publish({ ...source, phase: "ready", rate });
        });
        void play(audio, source);
      } catch (error) {
        if (!controller.signal.aborted) {
          publish({
            ...source,
            phase: "render-error",
            rate,
            ...(isReadAloudFailure(error) ? { failure: error.reason } : {}),
          });
        }
      }
    };
    const pending = render();
    rendering = pending;
    try {
      await pending;
    } finally {
      if (rendering === pending) rendering = null;
      if (request === controller) request = null;
    }
  },
  stop(messageKey: string) {
    if (playback?.messageKey !== messageKey) return;
    request?.abort();
    request = null;
    if (clip) {
      stopAudio(clip.audio);
      publish({ ...playback, phase: "ready" });
    } else {
      publish(null);
    }
  },
  leave(conversationKey?: string) {
    if (conversationKey !== undefined && playback?.conversationKey !== conversationKey) return;
    request?.abort();
    request = null;
    releaseClip();
    publish(null);
  },
  changeRate(messageKey: string) {
    if (playback?.messageKey !== messageKey || !clip) return;
    rate =
      rates[(rates.findIndex((candidate) => candidate === rate) + 1) % rates.length] ?? rates[0];
    clip.audio.playbackRate = rate;
    publish({ ...playback, rate });
  },
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => readAloudPlayback.leave());
}
