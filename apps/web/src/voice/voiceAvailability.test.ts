import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadVoiceAvailability, resolveVoiceAvailability } from "./voiceAvailability";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const providers = [
  { instanceId: codex, supportsVoice: true },
  { instanceId: claude },
] as unknown as ReadonlyArray<ServerProvider>;

function thread(input: { readonly provider: ProviderInstanceId; readonly messages?: boolean }) {
  return {
    providerInstanceId: input.provider,
    latestUserMessageAt: input.messages ? "2026-09-22T00:00:00.000Z" : null,
    activeProviderThreadId: input.messages ? "provider-thread-1" : null,
  };
}

describe("resolveThreadVoiceAvailability", () => {
  it("hides voice for providers that do not support it", () => {
    expect(
      resolveThreadVoiceAvailability(thread({ provider: claude, messages: true }), providers),
    ).toEqual({ kind: "unsupported" });
  });

  it("explains that a new thread needs a first message", () => {
    expect(resolveThreadVoiceAvailability(thread({ provider: codex }), providers)).toEqual({
      kind: "unavailable",
      reason: "Send a message before starting voice",
    });
  });

  it.each([
    [{ installed: false }, "Install Codex before starting live voice."],
    [
      { auth: { status: "unauthenticated" } },
      "Sign in to Codex with ChatGPT before starting live voice.",
    ],
    [
      { auth: { status: "authenticated", type: "apiKey" } },
      "Live voice requires a Codex CLI account signed in with ChatGPT.",
    ],
    [
      { auth: { status: "authenticated", subscriptionSharing: true } },
      "Live voice requires an existing Codex CLI account signed in with ChatGPT.",
    ],
    [
      { setup: { canInstall: true, canAuthenticate: true } },
      "Live voice requires an existing Codex CLI account signed in with ChatGPT.",
    ],
  ] as const)("explains the account block before requiring a first message", (metadata, reason) => {
    expect(
      resolveThreadVoiceAvailability(thread({ provider: codex }), [
        { ...providers[0]!, ...metadata },
      ]),
    ).toEqual({ kind: "unavailable", reason });
  });

  it("is ready once a Codex thread has run", () => {
    expect(
      resolveThreadVoiceAvailability(thread({ provider: codex, messages: true }), providers),
    ).toEqual({ kind: "ready" });
    expect(
      resolveThreadVoiceAvailability(thread({ provider: codex, messages: true }), providers, false),
    ).toEqual({ kind: "unavailable", reason: "This connection cannot operate threads" });
  });
});

it("offers the desktop voice bridge in saved paired and non-Codex chats", () => {
  const input = { threadBridge: true, hasMessages: true, hasSession: false, provider: {} };
  expect(resolveVoiceAvailability(input)).toEqual({ kind: "ready", route: "thread" });
  expect(resolveVoiceAvailability({ ...input, canOperateThread: false }).kind).toBe("unavailable");
  expect(resolveVoiceAvailability({ ...input, hasMessages: false }).kind).toBe("unavailable");
  expect(resolveVoiceAvailability({ ...input, threadBridge: false }).kind).toBe("unsupported");
});
