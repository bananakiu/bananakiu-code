import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadStateAtom } from "../state/threads";
import { makeThreadProjectionFixture } from "../test-fixtures";
import { readThreadVoiceReply, sendThreadVoiceTurn } from "./threadVoiceTurns";

vi.mock("@t3tools/client-runtime/state/runtime", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: vi.fn(),
}));
vi.mock("../state/session", () => ({ readEnvironmentScope: vi.fn() }));
vi.mock("../state/threads", () => ({
  environmentThreadStateAtom: vi.fn(),
  threadEnvironment: { startTurn: "start-turn" },
}));

const v2Projection = makeThreadProjectionFixture();
const v2Now = v2Projection.updatedAt;
const v2ThreadId = v2Projection.thread.id;
const environmentId = EnvironmentId.make("pinned-environment");
const target = { environmentId, threadId: v2ThreadId };
const runId = RunId.make("voice-run");
const rootNodeId = NodeId.make("voice-root-node");
const voiceMessageId = MessageId.make("thread-voice:capture");

const run: OrchestrationV2Run = {
  id: runId,
  threadId: v2ThreadId,
  ordinal: 1,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: voiceMessageId,
  rootNodeId,
  activeAttemptId: null,
  status: "completed",
  requestedAt: v2Now,
  startedAt: v2Now,
  completedAt: v2Now,
  checkpointId: null,
  contextHandoffId: null,
};

function assistantMessage(text: string): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(text),
    threadId: v2ThreadId,
    runId,
    nodeId: rootNodeId,
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "server",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
}

function assistantItem(
  text: string,
  ordinal: number,
  phase?: "commentary" | "final_answer" | "partial_answer",
): Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> {
  return {
    id: TurnItemId.make(text),
    threadId: v2ThreadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    type: "assistant_message",
    messageId: MessageId.make(text),
    text,
    streaming: false,
    ...(phase !== undefined ? { phase } : {}),
  };
}

function nativeAssistantNode(provider: string): OrchestrationV2ExecutionNode {
  return {
    id: NodeId.make(`node:provider:${provider}:native-item:assistant`),
    threadId: v2ThreadId,
    runId,
    rootNodeId,
    parentNodeId: rootNodeId,
    kind: "assistant_message",
    status: "completed",
    countsForRun: false,
    providerThreadId: ProviderThreadId.make(`provider-thread:${provider}`),
    providerTurnId: ProviderTurnId.make(`provider-turn:${provider}`),
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: v2Now,
    completedAt: v2Now,
  };
}

describe("readThreadVoiceReply", () => {
  it.each(["claudeAgent", "acpRegistry"])(
    "accepts a root-owned %s native item and isolates descendants",
    (provider) => {
      const node = nativeAssistantNode(provider);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${provider}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:${provider}`);
      const attemptId = RunAttemptId.make("active-attempt");
      const child = {
        ...node,
        id: NodeId.make("child-answer"),
        parentNodeId: NodeId.make("subagent"),
      };
      const old = {
        ...node,
        id: NodeId.make("older-answer"),
        providerTurnId: ProviderTurnId.make("old-turn"),
      };
      const body = "The copper lantern is on the shelf.";
      const projection = {
        ...v2Projection,
        runs: [{ ...run, providerThreadId, activeAttemptId: attemptId }],
        attempts: [
          {
            id: attemptId,
            runId,
            rootNodeId,
            providerInstanceId: run.providerInstanceId,
            providerThreadId,
            providerTurnId,
            attemptOrdinal: 1,
            reason: "initial" as const,
            status: "completed" as const,
            startedAt: v2Now,
            completedAt: v2Now,
          },
        ],
        nodes: [node, child, old],
        messages: [
          { ...assistantMessage(body), nodeId: node.id },
          { ...assistantMessage("Child"), nodeId: child.id },
          { ...assistantMessage("Old attempt"), nodeId: old.id },
        ],
        turnItems: [
          {
            ...assistantItem(body, 1),
            nodeId: node.id,
            providerThreadId,
            providerTurnId,
            text: "",
            textOmitted: true as const,
          },
          { ...assistantItem("Child", 2), nodeId: child.id, providerThreadId, providerTurnId },
          {
            ...assistantItem("Old attempt", 3),
            nodeId: old.id,
            providerThreadId,
            providerTurnId: old.providerTurnId,
          },
        ],
      };
      expect(readThreadVoiceReply(projection, voiceMessageId)).toEqual({
        kind: "completed",
        text: body,
      });
    },
  );

  it("waits for the final assistant message to finish streaming and hydrate", () => {
    const item = assistantItem("Answer", 2, "final_answer");
    const projection = {
      ...v2Projection,
      runs: [run],
      turnItems: [
        assistantItem("Partial reply", 1),
        { ...item, text: "", textOmitted: true as const },
      ],
    };
    expect(readThreadVoiceReply(projection, voiceMessageId)).toEqual({ kind: "pending" });
    expect(
      readThreadVoiceReply(
        { ...projection, messages: [{ ...assistantMessage("Answer"), streaming: true }] },
        voiceMessageId,
      ),
    ).toEqual({ kind: "pending" });
    expect(
      readThreadVoiceReply(
        { ...projection, messages: [assistantMessage("Answer")] },
        voiceMessageId,
      ),
    ).toEqual({ kind: "completed", text: "Answer" });
  });

  it("selects only the completed root reply from the voice message's run", () => {
    const reply = assistantItem("Answer", 3, "final_answer");
    expect(
      readThreadVoiceReply(
        {
          ...v2Projection,
          runs: [run],
          messages: [
            assistantMessage("Progress"),
            assistantMessage("Answer"),
            { ...assistantMessage("Another run"), runId: RunId.make("unrelated") },
            { ...assistantMessage("Child output"), nodeId: NodeId.make("child") },
          ],
          turnItems: [
            assistantItem("Progress", 1, "commentary"),
            { ...reply, text: "", textOmitted: true },
            { ...assistantItem("Async notice", 4, "final_answer"), delivery: "async" },
          ],
        },
        voiceMessageId,
      ),
    ).toEqual({ kind: "completed", text: "Answer" });
  });

  it("accepts phase-less provider answers and waits for a missing reply", () => {
    const projection = {
      ...v2Projection,
      runs: [run],
      messages: [],
      turnItems: [assistantItem("Earlier output", 1), assistantItem("Actual answer", 2)],
    };
    expect(readThreadVoiceReply(projection, voiceMessageId)).toEqual({
      kind: "completed",
      text: "Actual answer",
    });
    expect(readThreadVoiceReply({ ...projection, turnItems: [] }, voiceMessageId)).toEqual({
      kind: "pending",
    });
  });

  it.each(["failed", "cancelled", "interrupted", "rolled_back"] as const)(
    "ignores partial assistant output from a %s run",
    (status) => {
      expect(
        readThreadVoiceReply(
          {
            ...v2Projection,
            runs: [{ ...run, status }],
            messages: [assistantMessage("Partial text")],
            turnItems: [],
          },
          voiceMessageId,
        ),
      ).toEqual({ kind: "failed" });
    },
  );
});

describe("sendThreadVoiceTurn", () => {
  const state = (data = v2Projection): EnvironmentThreadState => ({
    status: "live",
    data: Option.some(data),
    error: Option.none(),
    sequence: 0,
    history: {
      historyCursor: null,
      hasMoreHistory: false,
      loading: false,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: null,
    },
  });
  const makeStateAtom = () => Atom.make(AsyncResult.success(state()));
  let atom = makeStateAtom();
  beforeEach(() => {
    atom = makeStateAtom();
    vi.mocked(environmentThreadStateAtom).mockReset().mockReturnValue(atom);
    vi.mocked(readEnvironmentScope).mockReset().mockReturnValue(true);
    vi.mocked(runAtomCommand)
      .mockReset()
      .mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  });

  it("queues on the pinned thread and observes the exact reply before the dispatch receipt", async () => {
    const unrelatedRun = {
      ...run,
      id: RunId.make("active-run"),
      userMessageId: MessageId.make("typed-message"),
      status: "running" as const,
    };
    appAtomRegistry.set(
      atom,
      AsyncResult.success(state({ ...v2Projection, runs: [unrelatedRun] })),
    );
    vi.mocked(runAtomCommand).mockImplementationOnce(async () => {
      appAtomRegistry.set(
        atom,
        AsyncResult.success(
          state({
            ...v2Projection,
            runs: [unrelatedRun, run],
            messages: [assistantMessage("Spoken reply")],
          }),
        ),
      );
      return AsyncResult.success({ sequence: 1 });
    });
    const input = {
      target,
      turnId: "capture",
      text: " transcript ",
      signal: new AbortController().signal,
    };
    const result = sendThreadVoiceTurn(input);
    await expect(sendThreadVoiceTurn(input)).resolves.toBe("");
    await expect(result).resolves.toBe("Spoken reply");
    expect(environmentThreadStateAtom).toHaveBeenCalledWith(environmentId, v2ThreadId);
    expect(readEnvironmentScope).toHaveBeenCalledWith(environmentId, AuthOrchestrationOperateScope);
    expect(runAtomCommand).toHaveBeenCalledExactlyOnceWith(
      appAtomRegistry,
      "start-turn",
      {
        environmentId,
        input: {
          threadId: v2ThreadId,
          commandId: `thread-voice:${v2ThreadId}:capture`,
          message: { messageId: voiceMessageId, role: "user", text: "transcript", attachments: [] },
          runtimeMode: v2Projection.thread.runtimeMode,
          interactionMode: v2Projection.thread.interactionMode,
          modelSelection: v2Projection.thread.modelSelection,
          dispatchMode: "queue",
          resendAfterSocketLoss: false,
        },
      },
      { signal: expect.any(AbortSignal), reportFailure: false },
    );
  });

  it("waits for the finished run's response body to arrive in a later projection update", async () => {
    const started = Promise.withResolvers<void>();
    vi.mocked(runAtomCommand).mockImplementationOnce(async () => {
      appAtomRegistry.set(atom, AsyncResult.success(state({ ...v2Projection, runs: [run] })));
      started.resolve();
      return AsyncResult.success({ sequence: 1 });
    });
    const reply = sendThreadVoiceTurn({
      target,
      turnId: "capture",
      text: "transcript",
      signal: new AbortController().signal,
    });
    await started.promise;
    appAtomRegistry.set(
      atom,
      AsyncResult.success(
        state({
          ...v2Projection,
          runs: [run],
          messages: [assistantMessage("Hydrated answer")],
        }),
      ),
    );
    await expect(reply).resolves.toBe("Hydrated answer");
  });

  it("returns a silent completed run without generating a placeholder", async () => {
    vi.useFakeTimers();
    try {
      const started = Promise.withResolvers<void>();
      vi.mocked(runAtomCommand).mockImplementationOnce(async () => {
        appAtomRegistry.set(atom, AsyncResult.success(state({ ...v2Projection, runs: [run] })));
        started.resolve();
        return AsyncResult.success({ sequence: 1 });
      });
      const reply = sendThreadVoiceTurn({
        target,
        turnId: "capture",
        text: "transcript",
        signal: new AbortController().signal,
      });
      await started.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(reply).resolves.toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires an operate grant even with live thread data", async () => {
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    await expect(
      sendThreadVoiceTurn({
        target,
        turnId: "capture",
        text: "transcript",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("cannot change threads");
    expect(runAtomCommand).not.toHaveBeenCalled();
  });

  it("stops awaiting the reply when the voice session ends", async () => {
    const started = Promise.withResolvers<void>();
    vi.mocked(runAtomCommand).mockImplementationOnce(async () => {
      started.resolve();
      return AsyncResult.success({ sequence: 1 });
    });
    const controller = new AbortController();
    const reply = sendThreadVoiceTurn({
      target,
      turnId: "capture",
      text: "transcript",
      signal: controller.signal,
    });
    const rejected = expect(reply).rejects.toMatchObject({ name: "AbortError" });
    await started.promise;
    controller.abort();
    await rejected;
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
  });
});
