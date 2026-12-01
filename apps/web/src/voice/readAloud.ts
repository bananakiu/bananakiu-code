import * as Schema from "effect/Schema";
import { randomUUID } from "../lib/utils";
import { openReadAloud } from "../rpc/readAloud";
import {
  captureReadAloudTrack,
  joinReadAloudAudio,
  joinVerifiedReadAloudWavs,
} from "./readAloudCapture";
import {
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
          if (
            terminal ||
            typeof event.turn.transcript !== "string" ||
            !matchesReadAloudText(text, event.turn.transcript)
          )
            throw new ReadAloudFailure({ reason: "unverified" });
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
    if (!matchesReadAloudRecording(text, transcript))
      throw new ReadAloudFailure({ reason: "unverified" });
    return clip;
  } catch (error) {
    signal.throwIfAborted();
    if (isFailure(error)) throw error;
    throw new ReadAloudFailure({ reason: "verifier" });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type Progress = (completed: number, total: number) => void;

async function renderMessage(
  text: string,
  signal: AbortSignal,
  onProgress?: Progress,
): Promise<Blob> {
  if (!window.desktopBridge?.verifyReadAloudAudio)
    throw new ReadAloudFailure({ reason: "verifier" });
  const chunks = splitReadAloudText(text);
  const audio: Blob[] = [];
  const appendVerified = async (part: string) => {
    signal.throwIfAborted();
    const recording = await verifyRecording(part, await renderChunk(part, signal), signal);
    audio.push(recording);
  };
  onProgress?.(0, chunks.length);
  for (const [index, chunk] of chunks.entries()) {
    try {
      await appendVerified(chunk);
    } catch (error) {
      if (!isFailure(error) || error.reason !== "unverified") throw error;
      for (const part of splitReadAloudRetry(chunk)) await appendVerified(part);
    }
    onProgress?.(index + 1, chunks.length);
  }
  signal.throwIfAborted();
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
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new ReadAloudFailure({ reason: "timeout" });
    if (typeof error === "object" && error !== null && "reason" in error) {
      switch (error.reason) {
        case "busy":
        case "unsupported_cli":
        case "unavailable_guard":
        case "account":
          throw new ReadAloudFailure({ reason: error.reason });
        case "unsafe_route":
          throw new ReadAloudFailure({ reason: "unavailable_guard" });
        case "expired":
          throw new ReadAloudFailure({ reason: "timeout" });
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
