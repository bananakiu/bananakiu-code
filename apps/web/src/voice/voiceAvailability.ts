import { voiceAccountUnavailableReason } from "@t3tools/client-runtime/voice-mode";
import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

/**
 * Whether a thread can hold a voice conversation. `unsupported` hides every
 * voice entry point; `unavailable` shows them disabled with `reason`.
 */
export type VoiceAvailability =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "ready"; readonly route?: "thread" };

const VOICE_UNSUPPORTED: VoiceAvailability = { kind: "unsupported" };

export function resolveVoiceAvailability(
  input: {
    /** The provider instance that runs (or will run) the thread's turns. */
    readonly provider:
      | Partial<Pick<ServerProvider, "supportsVoice" | "auth" | "installed" | "setup">>
      | null
      | undefined;
    readonly threadBridge?: boolean;
    readonly hasMessages: boolean;
    readonly hasSession: boolean;
    readonly canOperateThread?: boolean;
  },
  resolve: MessageResolver = m,
): VoiceAvailability {
  const desktop =
    input.threadBridge ??
    (typeof window !== "undefined" &&
      typeof window.desktopBridge?.verifyReadAloudAudio === "function");
  const native = input.provider?.supportsVoice === true;
  if (!native && !desktop) return VOICE_UNSUPPORTED;
  if (input.canOperateThread === false) {
    return {
      kind: "unavailable",
      reason: resolve(msg("This connection cannot operate threads")),
    };
  }
  const accountReason =
    native && input.provider ? voiceAccountUnavailableReason(input.provider, resolve) : null;
  if (accountReason) return { kind: "unavailable", reason: accountReason };
  // The server hands voice requests to the thread's bound provider session,
  // which only exists once a turn has been sent.
  if (!input.hasMessages || (!input.hasSession && !desktop)) {
    return {
      kind: "unavailable",
      reason: resolve(msg("Send a message before starting voice")),
    };
  }
  return native && input.hasSession ? { kind: "ready" } : { kind: "ready", route: "thread" };
}

/** The thread fields voice availability reads (orchestrator V2 thread shells). */
export interface VoiceThread {
  readonly providerInstanceId: ProviderInstanceId;
  readonly latestUserMessageAt: string | null;
  readonly activeProviderThreadId: string | null;
}

/** Voice follows the provider instance that owns the thread. */
export function resolveThreadVoiceAvailability(
  thread: VoiceThread,
  providers: ReadonlyArray<ServerProvider>,
  canOperateThread = true,
  resolve: MessageResolver = m,
): VoiceAvailability {
  return resolveVoiceAvailability(
    {
      provider: providers.find((provider) => provider.instanceId === thread.providerInstanceId),
      hasMessages: thread.latestUserMessageAt !== null,
      hasSession: thread.activeProviderThreadId !== null,
      canOperateThread,
    },
    resolve,
  );
}
