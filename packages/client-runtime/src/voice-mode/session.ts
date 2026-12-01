import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  MarkedText,
  errorI18nMessage,
  resolveMarkedText,
  translatableMessage,
} from "../errors/translatable.ts";
import { request, runStream } from "../rpc/client.ts";
import type { VoiceModePlatform } from "./controller.ts";

class VoiceSessionUnavailable extends Schema.TaggedError<VoiceSessionUnavailable>()(
  "VoiceSessionUnavailable",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

function failureMessage(cause: Cause.Cause<unknown>, resolve: MFunctionType = mFallback): string {
  const error = Cause.squash(cause);
  const translated = errorI18nMessage(error);
  if (translated !== undefined) return resolveMarkedText(translated, resolve);
  if (error && typeof error === "object") {
    if ("detail" in error && typeof error.detail === "string") return error.detail;
    if ("message" in error && typeof error.message === "string" && error.message) {
      return error.message;
    }
  }
  return resolve(msg("Voice conversation failed."));
}

/**
 * Builds `VoiceModePlatform.openSession` on an app runtime that provides the
 * environment registry. Interrupting the returned fiber ends the conversation
 * server-side.
 */
export function makeVoiceSessionOpener(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  resolve: MFunctionType = mFallback,
): VoiceModePlatform["openSession"] {
  return ({ environmentId, threadId, offerSdp }, handlers) => {
    const fiber = runFork(
      EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry
            .runStream(
              EnvironmentId.make(environmentId),
              runStream(WS_METHODS.providerVoiceSession, {
                threadId: ThreadId.make(threadId),
                offerSdp,
              }),
            )
            .pipe(Stream.runForEach((event) => Effect.sync(() => handlers.onEvent(event)))),
        ),
        Effect.matchCause({
          onFailure: (cause) => {
            if (!Cause.hasInterruptsOnly(cause)) handlers.onError(failureMessage(cause, resolve));
          },
          onSuccess: () => handlers.onEnd(),
        }),
      ),
    );
    return () => fiber.interruptUnsafe();
  };
}

/** Refreshes the bound provider session before requesting microphone access. */
export function makeVoiceSessionValidator(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  resolve: MFunctionType = mFallback,
): NonNullable<VoiceModePlatform["validateTarget"]> {
  return ({ environmentId, threadId }) =>
    new Promise((resolvePromise, reject) => {
      runFork(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry;
          const projection = yield* registry.run(
            EnvironmentId.make(environmentId),
            request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
              threadId: ThreadId.make(threadId),
            }),
          );
          const providerThread = projection.providerThreads.find(
            (thread) => thread.id === projection.thread.activeProviderThreadId,
          );
          if (!providerThread?.nativeThreadRef) {
            return yield* new VoiceSessionUnavailable(
              translatableMessage(
                msg("Send a message in this Codex thread before starting voice."),
              ),
            );
          }
        }).pipe(
          Effect.matchCause({
            onSuccess: () => resolvePromise(),
            onFailure: (cause) => reject(new Error(failureMessage(cause, resolve))),
          }),
        ),
      );
    });
}
