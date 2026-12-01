import { runEnvironmentRpcStreamCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type ProviderVoicePlaybackInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { appAtomRegistry } from "./atomRegistry";

export function openReadAloud(
  input: ProviderVoicePlaybackInput,
  setAnswer: (sdp: string) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (!environmentId) return Promise.reject(new Error("The playback host is unavailable"));
  return Effect.runPromise(
    runEnvironmentRpcStreamCommand(
      appAtomRegistry,
      connectionAtomRuntime,
      { environmentId, tag: WS_METHODS.providerVoicePlaybackStart, input },
      (event) =>
        event.type === "answer" ? Effect.promise(() => setAnswer(event.answerSdp)) : Effect.void,
    ),
    { signal },
  );
}
