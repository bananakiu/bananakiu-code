import { useGT } from "gt-react";
import { LoaderCircleIcon, RotateCcwIcon, SquareIcon, Volume2Icon } from "lucide-react";
import { useSyncExternalStore } from "react";

import type { ReadAloudFailure } from "~/voice/readAloud";
import { readAloudPlayback } from "~/voice/readAloudPlayback";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function MessageReadAloudControls({
  messageKey,
  conversationKey,
  readText,
}: {
  messageKey: string;
  conversationKey: string;
  readText: () => string;
}) {
  const gt = useGT();
  const playback = useSyncExternalStore(
    readAloudPlayback.subscribe,
    () => {
      const current = readAloudPlayback.getSnapshot();
      return current?.messageKey === messageKey ? current : null;
    },
    () => null,
  );
  const phase = playback?.phase;
  const busy = phase === "rendering" || phase === "playing";
  const buffered = phase === "ready" || phase === "playing" || phase === "play-error";
  const playLabel = buffered ? gt("Replay read aloud") : gt("Read aloud");
  const stopLabel = gt("Stop read aloud");
  const speedLabel = gt("Change playback speed");
  const progress = playback?.progress;
  const status =
    phase === "rendering"
      ? progress
        ? gt("Preparing audio… {completed} of {total} parts verified", {
            completed: progress.completed,
            total: progress.total,
          })
        : gt("Preparing audio…")
      : phase === "play-error"
        ? gt("Audio playback could not start. Try replaying it.")
        : phase === "render-error"
          ? readAloudFailureText(gt, playback?.failure)
          : null;

  return (
    <span
      className="inline-flex items-center gap-1"
      data-read-aloud-active={playback ? "" : undefined}
    >
      <SharedTooltipTrigger
        render={
          <Button
            aria-label={busy ? stopLabel : playLabel}
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => {
              if (busy) readAloudPlayback.stop(messageKey);
              else void readAloudPlayback.start(messageKey, readText(), conversationKey);
            }}
          />
        }
        label={busy ? stopLabel : playLabel}
      >
        {phase === "rendering" ? (
          <LoaderCircleIcon />
        ) : phase === "playing" ? (
          <SquareIcon />
        ) : buffered ? (
          <RotateCcwIcon />
        ) : (
          <Volume2Icon />
        )}
      </SharedTooltipTrigger>
      {buffered && playback ? (
        <SharedTooltipTrigger
          render={
            <Button
              aria-label={speedLabel}
              aria-description={`${playback.rate}×`}
              size="xs"
              variant="ghost-muted"
              onClick={() => readAloudPlayback.changeRate(messageKey)}
            />
          }
          label={speedLabel}
        >
          {playback.rate}×
        </SharedTooltipTrigger>
      ) : null}
      {status ? <span role="status">{status}</span> : null}
    </span>
  );
}

function readAloudFailureText(gt: ReturnType<typeof useGT>, reason?: ReadAloudFailure["reason"]) {
  switch (reason) {
    case "unsupported_cli":
      return gt("This build requires Codex CLI 0.172.0 for Read Aloud.");
    case "unavailable_guard":
      return gt("Read Aloud could not isolate playback from coding tools.");
    case "busy":
      return gt("Another Read Aloud playback is in progress. Stop it or wait for it to finish.");
    case "permission":
      return gt("Allow Operate tasks on the playback host to use Read Aloud.");
    case "account":
      return gt("Sign in to Codex with ChatGPT on the playback host, then try again.");
    case "unverified":
      return gt("The generated speech did not match the message. Try reading it again.");
    case "timeout":
      return gt("Read aloud timed out. Try again.");
    case "browser":
      return gt(
        "Read aloud needs audio and WebRTC support. Try the desktop app or another browser.",
      );
    case "verifier":
      return gt("Use the desktop app with its offline speech verifier to read messages aloud.");
    default:
      return gt("Read aloud is unavailable on this host.");
  }
}
