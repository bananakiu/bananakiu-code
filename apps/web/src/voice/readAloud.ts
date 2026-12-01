import * as Schema from "effect/Schema";
import { randomUUID } from "../lib/utils";
import { openReadAloud } from "../rpc/readAloud";
import {
  captureReadAloudTrack,
  joinReadAloudAudio,
  joinVerifiedReadAloudWavs,
} from "./readAloudCapture";
import {
  isTinyReadAloudSpan,
  matchesReadAloudRecording,
  matchesReadAloudText,
  splitReadAloudRetry,
  splitReadAloudText,
} from "./readAloudText";

export class ReadAloudFailure extends Schema.TaggedError<ReadAloudFailure>()("ReadAloudFailure", {
  reason: Schema.Literals([
    "unavailable",
    "unverified",
    "timeout",
    "account",
    "browser",
    "verifier",
    "unsupported_cli",
    "unavailable_guard",
    "busy",
    "permission",
  ]),
}) {}
const isFailure = Schema.is(ReadAloudFailure);

export class ReadAloudMismatch extends Schema.TaggedError<ReadAloudMismatch>()(
  "ReadAloudMismatch",
  {},
) {}
const isMismatch = Schema.is(ReadAloudMismatch);

function isRenderTimeout(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (typeof error === "object" && error !== null && "reason" in error && error.reason === "expired")
  );
}

async function gatherIce(peer: RTCPeerConnection, signal: AbortSignal) {
  await peer.setLocalDescription(await peer.createOffer());
  signal.throwIfAborted();
  if (peer.iceGatheringState === "complete") return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      peer.removeEventListener("icegatheringstatechange", changed);
      signal.removeEventListener("abort", finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const changed = () => {
      if (peer.iceGatheringState === "complete") finish();
    };
    signal.addEventListener("abort", finish, { once: true });
    peer.addEventListener("icegatheringstatechange", changed);
    changed();
  });
}

async function renderChunk(text: string, parent: AbortSignal): Promise<AudioBuffer> {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, parent, AbortSignal.timeout(80_000)]);
  signal.throwIfAborted();
  const peer = new RTCPeerConnection();
  const input = new AudioContext();
  const silence = input.createConstantSource();
  const destination = input.createMediaStreamDestination();
  const complete = Promise.withResolvers<void>();
  // Abort can arrive while WebRTC is still gathering ICE, before this promise is awaited.
  void complete.promise.catch(() => undefined);
  const cancel = () => complete.reject(signal.reason);
  let capture: ReturnType<typeof captureReadAloudTrack> | undefined;
  let terminal = false;
  let session: Promise<void> | undefined;

  try {
    signal.addEventListener("abort", cancel, { once: true });
    silence.offset.value = 0;
    silence.connect(destination);
    silence.start();
    await input.resume();
    const [silentTrack] = destination.stream.getAudioTracks();
    if (!silentTrack) throw new Error("Silent playback input could not be created");
    peer.addTransceiver(silentTrack, { direction: "sendrecv", streams: [destination.stream] });
    peer.ontrack = ({ track }) => {
      if (signal.aborted) return;
      try {
        if (capture) throw new Error("Unexpected second playback track");
        capture = captureReadAloudTrack(track);
      } catch (error) {
        complete.reject(error);
      }
    };
    const events = peer.createDataChannel("oai-events", { ordered: true });
    events.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== "string") return;
      try {
        const event = JSON.parse(data);
        if (event.type === "turn.created" && terminal)
          throw new ReadAloudFailure({ reason: "unverified" });
        if (event.type === "turn.done" && event.turn?.role === "assistant") {
          if (terminal || typeof event.turn.transcript !== "string")
            throw new ReadAloudFailure({ reason: "unverified" });
          if (!matchesReadAloudText(text, event.turn.transcript)) throw new ReadAloudMismatch();
          terminal = true;
          // Transcript completion precedes delivery from the receiver's audio jitter buffer.
          if (!capture) throw new ReadAloudFailure({ reason: "unverified" });
          void capture
            .waitForDrain(signal)
            .then(complete.resolve, () =>
              complete.reject(
                signal.aborted ? signal.reason : new ReadAloudFailure({ reason: "unverified" }),
              ),
            );
        }
        if (event.type === "error") throw new Error("Realtime playback failed");
      } catch (error) {
        complete.reject(error);
      }
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "failed")
        complete.reject(new Error("Playback connection failed"));
    };
    await gatherIce(peer, signal);
    const offerSdp = peer.localDescription?.sdp;
    if (!offerSdp) throw new Error("Playback offer could not be created");
    session = openReadAloud(
      { offerSdp, text },
      (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
      signal,
    ).then(() => {
      if (!terminal) complete.reject(new Error("The playback host closed the session"));
    }, complete.reject);
    await complete.promise;
    if (!capture) throw new ReadAloudFailure({ reason: "unverified" });
    return await capture.finish();
  } finally {
    signal.removeEventListener("abort", cancel);
    stop.abort();
    peer.close();
    for (const track of destination.stream.getTracks()) track.stop();
    silence.disconnect();
    capture?.dispose();
    await input.close();
    await session;
  }
}

async function verifyRecording(text: string, recording: AudioBuffer, signal: AbortSignal) {
  const bridge = window.desktopBridge;
  if (!bridge?.verifyReadAloudAudio) throw new ReadAloudFailure({ reason: "verifier" });
  const requestId = randomUUID();
  const clip = joinReadAloudAudio([recording]);
  const wav = new Uint8Array(await clip.arrayBuffer());
  signal.throwIfAborted();
  const cancel = () => {
    void bridge.cancelReadAloudAudioVerification?.(requestId).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const transcript = await bridge.verifyReadAloudAudio({ requestId, wav });
    signal.throwIfAborted();
    if (!matchesReadAloudRecording(text, transcript)) throw new ReadAloudMismatch();
    return clip;
  } catch (error) {
    signal.throwIfAborted();
    if (isFailure(error) || isMismatch(error)) throw error;
    throw new ReadAloudFailure({ reason: "verifier" });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type Progress = (completed: number, total: number) => void;

const MAX_SPLIT_DEPTH = 2;
// A full two-level split visits seven spans. Retries share the same budget.
const MAX_CHUNK_ATTEMPTS = 8;

export async function renderVerifiedReadAloudChunks(
  chunks: ReadonlyArray<string>,
  signal: AbortSignal,
  renderVerified: (text: string, signal: AbortSignal) => Promise<Blob>,
  onProgress?: Progress,
): Promise<ReadonlyArray<Blob>> {
  const audio: Blob[] = [];
  onProgress?.(0, chunks.length);
  for (const [index, chunk] of chunks.entries()) {
    let remaining = MAX_CHUNK_ATTEMPTS;
    let timeoutRetried = false;
    const appendPart = async (part: string, depth: number): Promise<void> => {
      let repeated = false;
      for (;;) {
        signal.throwIfAborted();
        if (remaining === 0) throw new ReadAloudMismatch();
        remaining--;
        try {
          const recording = await renderVerified(part, signal);
          signal.throwIfAborted();
          audio.push(recording);
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (remaining === 0) throw error;
          if (isRenderTimeout(error) && !repeated && !timeoutRetried) {
            repeated = true;
            timeoutRetried = true;
            continue;
          }
          if (!isMismatch(error)) throw error;
          if (isTinyReadAloudSpan(part)) {
            if (repeated) throw error;
            repeated = true;
            continue;
          }
          if (depth === MAX_SPLIT_DEPTH) throw error;
          const pieces = splitReadAloudRetry(part);
          if (pieces.length < 2 || remaining < pieces.length) throw error;
          for (const piece of pieces) await appendPart(piece, depth + 1);
          return;
        }
      }
    };

    await appendPart(chunk, 0);
    onProgress?.(index + 1, chunks.length);
  }
  signal.throwIfAborted();
  return audio;
}

async function renderMessage(
  text: string,
  signal: AbortSignal,
  onProgress?: Progress,
): Promise<Blob> {
  if (!window.desktopBridge?.verifyReadAloudAudio)
    throw new ReadAloudFailure({ reason: "verifier" });
  const audio = await renderVerifiedReadAloudChunks(
    splitReadAloudText(text),
    signal,
    async (part, signal) => verifyRecording(part, await renderChunk(part, signal), signal),
    onProgress,
  );
  return joinVerifiedReadAloudWavs(audio);
}

export async function renderReadAloud(
  text: string,
  signal: AbortSignal,
  onProgress?: Progress,
): Promise<Blob> {
  if (typeof RTCPeerConnection === "undefined" || typeof AudioContext === "undefined")
    throw new ReadAloudFailure({ reason: "browser" });
  try {
    return await renderMessage(text, signal, onProgress);
  } catch (error) {
    signal.throwIfAborted();
    if (isFailure(error)) throw error;
    if (isRenderTimeout(error)) throw new ReadAloudFailure({ reason: "timeout" });
    if (isMismatch(error)) throw new ReadAloudFailure({ reason: "unverified" });
    if (typeof error === "object" && error !== null && "reason" in error) {
      switch (error.reason) {
        case "busy":
        case "unsupported_cli":
        case "unavailable_guard":
        case "account":
          throw new ReadAloudFailure({ reason: error.reason });
        case "unsafe_route":
          throw new ReadAloudFailure({ reason: "unavailable_guard" });
      }
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "EnvironmentAuthorizationError"
    )
      throw new ReadAloudFailure({ reason: "permission" });
    if (error instanceof Error && /chatgpt sign.in|sign in to codex/i.test(error.message))
      throw new ReadAloudFailure({ reason: "account" });
    throw new ReadAloudFailure({ reason: "unavailable" });
  }
}
