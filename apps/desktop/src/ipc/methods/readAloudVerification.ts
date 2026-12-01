import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { isLocalVoiceBuild } from "../../app/localVoiceBuild.ts";
import * as ReadAloudVerification from "../../speech/ReadAloudVerification.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class ReadAloudVerificationError extends Schema.TaggedError<
  ReadAloudVerificationError,
  { readonly brand: unique symbol }
>()("ReadAloudVerificationError", { message: Schema.String }) {}

const requestId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const verifyReadAloudAudio = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.VERIFY_READ_ALOUD_AUDIO_CHANNEL,
  payload: Schema.Struct({ wav: Schema.Uint8Array, requestId: Schema.optionalKey(requestId) }),
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.verifyReadAloudAudio")(function* (input) {
    return yield* Effect.tryPromise({
      try: () => ReadAloudVerification.verifyReadAloudAudio(input),
      catch: (error) =>
        new ReadAloudVerificationError({
          message: error instanceof Error ? error.message : "Local read-aloud verification failed.",
        }),
    });
  }),
});

const cancelReadAloudAudioVerification = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_READ_ALOUD_AUDIO_VERIFICATION_CHANNEL,
  payload: requestId,
  result: Schema.Void,
  handler: (id) => Effect.sync(() => ReadAloudVerification.cancelReadAloudAudioVerification(id)),
});

export const registerReadAloudVerification = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin" || !isLocalVoiceBuild(environment.appVersion)) return;
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(verifyReadAloudAudio);
  yield* ipc.handle(cancelReadAloudAudioVerification);
});
