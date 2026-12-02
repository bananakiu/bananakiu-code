import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  VoiceModeController,
  voiceAccountUnavailableReason,
  type VoiceLevels,
  describeVoiceEnd,
  makeVoiceSessionOpener,
  makeVoiceSessionValidator,
  type VoiceMediaStream,
  type VoiceModePhase,
  type VoiceModePlatform,
  type VoiceModeState,
  type VoicePeerConnection,
  type VoiceSessionTarget,
} from "@t3tools/client-runtime/voice-mode";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentProviders } from "../state/environments";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readAloudPlayback } from "./readAloudPlayback";
import { startThreadVoiceCall, type ThreadCallState } from "./threadVoiceCall";
import type { VoiceAvailability } from "./voiceAvailability";

function getMicrophone(): Promise<MediaStream> {
  const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  // Browsers only expose the microphone API on secure origins, so a remote
  // environment opened over plain HTTP has no `mediaDevices` at all.
  if (!mediaDevices?.getUserMedia) {
    return Promise.reject(
      new Error(
        m(msg("Voice needs microphone access, which requires HTTPS when connecting remotely.")),
      ),
    );
  }
  return mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

function playRemoteAudio(stream: VoiceMediaStream): () => void {
  const audio = new Audio();
  audio.autoplay = true;
  audio.srcObject = stream as MediaStream;
  void audio.play().catch(() => undefined);
  return () => {
    audio.pause();
    audio.srcObject = null;
  };
}

// The voice stream runs on the connection runtime, which owns the environment
// registry. Mounting keeps that runtime alive for the conversation.
const runOnConnectionRuntime = (
  effect: Effect.Effect<
    void,
    never,
    import("@t3tools/client-runtime/connection").EnvironmentRegistry.EnvironmentRegistry
  >,
) =>
  Effect.runFork(
    Effect.scoped(
      AtomRegistry.mount(appAtomRegistry, connectionAtomRuntime).pipe(
        Effect.andThen(AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime)),
        Effect.flatMap((context) => Effect.provideContext(effect, context)),
      ),
    ).pipe(Effect.orDie),
  );

const openSession = makeVoiceSessionOpener(runOnConnectionRuntime, m);

const platform: VoiceModePlatform = {
  resolve: m,
  // The DOM's overloaded addEventListener does not fit the structural `never`
  // listener in VoicePeerConnection, though the runtime shape matches.
  createPeerConnection: () => new RTCPeerConnection() as unknown as VoicePeerConnection,
  validateTarget: makeVoiceSessionValidator(runOnConnectionRuntime, m),
  getMicrophone,
  playRemoteAudio,
  openSession,
};

/** The app's single voice conversation. The microphone is exclusive, so there is one per client. */
const nativeVoice = new VoiceModeController(platform);
let bridge: ReturnType<typeof startThreadVoiceCall> | undefined;
let state: ThreadCallState = nativeVoice.getState();
const listeners = new Set<(value: ThreadCallState) => void>();
const meters = new Set<(levels: VoiceLevels) => void>();
const publish = (next: ThreadCallState) => {
  state = next;
  for (const notify of listeners) notify(next);
};
const publishLevels = (levels: VoiceLevels) => {
  for (const notify of meters) notify(levels);
};
nativeVoice.subscribe(publish);
nativeVoice.subscribeLevels(publishLevels);
export const voiceMode = {
  getState: () => state,
  subscribe(listener: (value: ThreadCallState) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  subscribeLevels(listener: (levels: VoiceLevels) => void) {
    meters.add(listener);
    return () => {
      meters.delete(listener);
    };
  },
  isActiveFor: (target: VoiceSessionTarget) =>
    state.phase !== "idle" && isVoiceTargetFor(state, target),
  stop() {
    if (bridge) bridge.stop();
    else nativeVoice.stop();
    bridge = undefined;
  },
  toggleMuted() {
    if (bridge) bridge.toggleMuted();
    else nativeVoice.toggleMuted();
  },
};
function stopThreadBridgeFor(target: VoiceSessionTarget) {
  if (bridge && voiceMode.isActiveFor(target)) voiceMode.stop();
}
export { stopThreadBridgeFor };
if (typeof window !== "undefined") window.addEventListener("pagehide", () => voiceMode.stop());
readAloudPlayback.subscribe(() => {
  if (bridge && readAloudPlayback.getSnapshot()?.phase === "rendering") voiceMode.stop();
});

export function isVoiceTargetFor(
  state: VoiceModeState,
  target: VoiceSessionTarget | null,
): boolean {
  return (
    target !== null &&
    state.target !== null &&
    state.target.environmentId === target.environmentId &&
    state.target.threadId === target.threadId
  );
}

export function useVoiceModeState(): ThreadCallState {
  return useSyncExternalStore(voiceMode.subscribe, voiceMode.getState, voiceMode.getState);
}

/** The conversation phase on `target`; "idle" while voice is off or on another thread. */
export function useVoicePhaseFor(target: VoiceSessionTarget | null): VoiceModePhase {
  const getPhase = () => {
    const state = voiceMode.getState();
    return isVoiceTargetFor(state, target) ? state.phase : "idle";
  };
  return useSyncExternalStore(voiceMode.subscribe, getPhase, getPhase);
}

/**
 * Starts or stops voice on `target`. An unavailable thread explains why
 * instead of failing on the server.
 */
export function toggleThreadVoice(target: VoiceSessionTarget, availability: VoiceAvailability) {
  if (voiceMode.isActiveFor(target)) {
    voiceMode.stop();
    return;
  }
  if (availability.kind === "unsupported") return;
  if (availability.kind === "unavailable") {
    toastManager.add({ type: "info", title: availability.reason });
    return;
  }
  voiceMode.stop();
  readAloudPlayback.leave();
  if (availability.route === "thread") {
    const local = appAtomRegistry.get(localEnvironmentIdAtom);
    const provider =
      local &&
      readEnvironmentProviders(local)?.find(
        (entry) => entry.supportsVoice && entry.auth?.type === "chatgpt",
      );
    if (!provider || voiceAccountUnavailableReason(provider, m)) {
      toastManager.add({
        type: "error",
        title: m(msg("Sign in to Codex with ChatGPT on the playback host, then try again.")),
      });
      return;
    }
    bridge = startThreadVoiceCall(target, publish, publishLevels);
  } else {
    void nativeVoice.start(target);
  }
}

// Errors and provider-side ends surface once as a toast on the conversation's
// thread. A user stop leaves neither set, so it stays silent.
let lastPhase: VoiceModePhase = "idle";
voiceMode.subscribe((state) => {
  const previousPhase = lastPhase;
  lastPhase = state.phase;
  if (state.phase !== "idle" || state.target === null) return;
  if (state.error === null && state.endedReason === null) return;
  const threadRef = scopeThreadRef(
    EnvironmentId.make(state.target.environmentId),
    ThreadId.make(state.target.threadId),
  );
  if (state.error !== null) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          previousPhase === "active"
            ? m(msg("Voice conversation ended"))
            : m(msg("Couldn't start voice")),
        description: state.error,
        data: { threadRef },
      }),
    );
  } else if (state.endedReason !== null) {
    toastManager.add({
      type: "info",
      title: describeVoiceEnd(state.endedReason, m),
      data: { threadRef },
    });
  }
  if (bridge) bridge = undefined;
  else nativeVoice.dismiss();
});
