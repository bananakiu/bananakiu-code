import type { ServerProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** Explains a known provider block before the client requests a microphone. */
export function voiceAccountUnavailableReason(
  provider: Partial<Pick<ServerProvider, "auth" | "installed" | "setup">>,
  resolve: MFunctionType = mFallback,
): string | null {
  if (provider.auth?.subscriptionSharing || provider.setup?.canInstall) {
    return resolve(
      msg("Live voice requires an existing Codex CLI account signed in with ChatGPT."),
    );
  }
  if (provider.installed === false) {
    return resolve(msg("Install Codex before starting live voice."));
  }
  if (provider.auth?.status === "unauthenticated") {
    return resolve(msg("Sign in to Codex with ChatGPT before starting live voice."));
  }
  if (provider.auth?.type && provider.auth.type !== "chatgpt") {
    return resolve(msg("Live voice requires a Codex CLI account signed in with ChatGPT."));
  }
  return null;
}
