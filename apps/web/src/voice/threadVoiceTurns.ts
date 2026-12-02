import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { VoiceSessionTarget } from "@t3tools/client-runtime/voice-mode";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  MessageId,
  type NodeId,
  type OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadStateAtom, threadEnvironment } from "../state/threads";

type ThreadVoiceReply =
  | { readonly kind: "pending" }
  | { readonly kind: "completed"; readonly text: string }
  | { readonly kind: "failed" };

export function readThreadVoiceReply(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "nodes" | "messages" | "turnItems"
  >,
  messageId: MessageId,
): ThreadVoiceReply {
  const run = projection.runs.find((candidate) => candidate.userMessageId === messageId);
  switch (run?.status) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { kind: "failed" };
    case "completed":
      break;
    default:
      return { kind: "pending" };
  }

  const attempt = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId && candidate.runId === run.id,
  );
  const rootNodeId = attempt?.rootNodeId ?? run.rootNodeId;
  const providerThreadId = attempt?.providerThreadId ?? run.providerThreadId;
  const providerTurnId = attempt?.providerTurnId ?? null;
  const nodes = new Map(projection.nodes.map((node) => [node.id, node]));
  const ownsNode = (nodeId: NodeId | null) => {
    if (nodeId === null || nodeId === rootNodeId) return true;
    const node = nodes.get(nodeId);
    return (
      node?.kind === "assistant_message" &&
      node.runId === run.id &&
      node.threadId === run.threadId &&
      node.parentNodeId === rootNodeId &&
      node.rootNodeId === rootNodeId &&
      (providerThreadId === null ||
        node.providerThreadId === null ||
        node.providerThreadId === providerThreadId) &&
      (providerTurnId === null ||
        node.providerTurnId === null ||
        node.providerTurnId === providerTurnId)
    );
  };

  const messages = projection.messages.filter(
    (message) =>
      message.runId === run.id &&
      message.threadId === run.threadId &&
      message.role === "assistant" &&
      ownsNode(message.nodeId),
  );
  const messageById = new Map(messages.map((message) => [message.id, message]));
  const items = projection.turnItems
    .filter((item) => item.type === "assistant_message")
    .filter((item) => item.runId === run.id && item.threadId === run.threadId);
  const visible = items
    .filter(
      (item) =>
        ownsNode(item.nodeId) &&
        (providerThreadId === null ||
          item.providerThreadId === null ||
          item.providerThreadId === providerThreadId) &&
        (providerTurnId === null ||
          item.providerTurnId === null ||
          item.providerTurnId === providerTurnId) &&
        item.delivery !== "async" &&
        item.phase !== "commentary" &&
        (item.status === "completed" || item.streaming),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const finals = visible.filter((item) => item.phase === "final_answer");
  const candidates = finals.length > 0 ? finals : visible.slice(-1);

  if (candidates.length > 0) {
    const text: string[] = [];
    for (const item of candidates) {
      const message = messageById.get(item.messageId);
      if (item.streaming || message?.streaming === true) return { kind: "pending" };
      const body = item.text.trim() || message?.text.trim();
      if (!body) return { kind: "pending" };
      text.push(body);
    }
    return { kind: "completed", text: text.join("\n\n") };
  }

  const message = messages.findLast(({ id }) => !items.some((item) => item.messageId === id));
  const text = message?.streaming === false ? message.text.trim() : "";
  return text ? { kind: "completed", text } : { kind: "pending" };
}

function waitForThreadValue<A>(
  atom: ReturnType<typeof environmentThreadStateAtom>,
  signal: AbortSignal,
  read: (state: EnvironmentThreadState) => A | undefined,
): Promise<A> {
  let unsubscribe: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  return new Promise<A>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });

    const onState = (result: AsyncResult.AsyncResult<EnvironmentThreadState, unknown>) => {
      try {
        signal.throwIfAborted();
        if (result._tag === "Failure") throw new Error(m(msg("Couldn't read the voice thread.")));
        if (result._tag === "Success") {
          const state = result.value;
          if (state.status === "deleted" || Option.isSome(state.error)) {
            throw new Error(m(msg("The voice thread is unavailable.")));
          }
          if (state.status === "live") {
            const value = read(state);
            if (value !== undefined) resolve(value);
          }
        }
      } catch (error) {
        reject(error);
      }
    };

    unsubscribe = appAtomRegistry.subscribe(atom, onState, { immediate: true });
  }).finally(() => {
    unsubscribe?.();
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

type ThreadVoiceTurnInput = {
  readonly target: VoiceSessionTarget;
  readonly turnId: string;
  readonly text: string;
  readonly signal: AbortSignal;
};

async function dispatchThreadVoiceTurn(input: ThreadVoiceTurnInput): Promise<string> {
  const environmentId = EnvironmentId.make(input.target.environmentId);
  const threadId = ThreadId.make(input.target.threadId);
  const messageId = MessageId.make(`thread-voice:${input.turnId}`);
  const commandId = CommandId.make(`thread-voice:${threadId}:${input.turnId}`);
  const atom = environmentThreadStateAtom(environmentId, threadId);
  const cancel = new AbortController();
  const signal = AbortSignal.any([input.signal, cancel.signal]);
  const unmount = appAtomRegistry.mount(atom);
  let emptyReplyTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const projection = await waitForThreadValue(atom, signal, (state) => {
      const current = Option.getOrUndefined(state.data);
      if (!current || current.thread.archivedAt !== null || current.thread.deletedAt !== null) {
        throw new Error(m(msg("The voice thread is unavailable.")));
      }
      return current;
    });
    signal.throwIfAborted();
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      throw new Error(m(msg("This connection cannot change threads or projects.")));
    }
    if (
      projection.messages.some((message) => message.id === messageId) ||
      projection.runs.some((run) => run.userMessageId === messageId)
    )
      return "";

    const emptyReply = Promise.withResolvers<string>();
    const reply = waitForThreadValue(atom, signal, ({ data }) => {
      const current = Option.getOrUndefined(data);
      if (!current) return undefined;
      const result = readThreadVoiceReply(current, messageId);
      if (result.kind === "pending") {
        if (
          emptyReplyTimer === undefined &&
          current.runs.some((run) => run.userMessageId === messageId && run.status === "completed")
        ) {
          emptyReplyTimer = setTimeout(() => emptyReply.resolve(""), 5_000);
        }
        return undefined;
      }
      if (result.kind === "failed") throw new Error(m(msg("The spoken turn did not complete.")));
      return result.text;
    });
    const dispatch = runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId,
        input: {
          threadId,
          commandId,
          message: { messageId, role: "user", text: input.text.trim(), attachments: [] },
          runtimeMode: projection.thread.runtimeMode,
          interactionMode: projection.thread.interactionMode,
          modelSelection: projection.thread.modelSelection,
          dispatchMode: "queue",
          resendAfterSocketLoss: false,
        },
      },
      { signal, reportFailure: false },
    ).then((result) => {
      if (result._tag === "Success") return;
      const cause = squashAtomCommandFailure(result);
      throw cause instanceof Error ? cause : new Error(m(msg("Couldn't send the spoken turn.")));
    });

    const [text] = await Promise.all([Promise.race([reply, emptyReply.promise]), dispatch]);
    signal.throwIfAborted();
    return text;
  } finally {
    clearTimeout(emptyReplyTimer);
    cancel.abort();
    unmount();
  }
}

const spokenTurns = new WeakMap<AbortSignal, Set<string>>();

export function sendThreadVoiceTurn(input: ThreadVoiceTurnInput): Promise<string> {
  if (input.signal.aborted) return Promise.reject(input.signal.reason);
  if (input.text.trim() === "") return Promise.resolve("");
  const key = JSON.stringify([input.target.environmentId, input.target.threadId, input.turnId]);
  const turns = spokenTurns.get(input.signal) ?? new Set<string>();
  if (turns.has(key)) return Promise.resolve("");
  turns.add(key);
  spokenTurns.set(input.signal, turns);
  return dispatchThreadVoiceTurn(input);
}
