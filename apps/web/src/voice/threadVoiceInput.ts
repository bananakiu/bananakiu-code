import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import { requestMicrophone } from "../speech/requestMicrophone";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { joinReadAloudAudio } from "./readAloudCapture";

type ThreadVoiceInputOptions = {
  readonly onSpeechStart: (sequence: number) => void;
  readonly onTranscript: (text: string, sequence: number) => void;
  readonly onReady: () => void;
  readonly onLevel?: (level: number) => void;
  readonly onError: (message: string) => void;
};

const frameSamples = 800;
const onsetFrames = 3;
const leadFrames = 5;
const silenceFrames = 13;
const maxFrames = 90 * 20;

export function createThreadVoiceActivity(input: {
  readonly onSpeechStart: (sequence: number) => void;
  readonly onUtterance: (pcm: Float32Array<ArrayBuffer>, sequence: number) => void;
  readonly onDurationLimit: () => void;
  readonly onLevel?: ((level: number) => void) | undefined;
}) {
  let preRoll: Float32Array<ArrayBuffer>[] = [];
  let utterance: Float32Array<ArrayBuffer>[] | null = null;
  let sequence = 0;
  let voiced = 0;
  let silent = 0;
  let noise = 0.003;

  const push = (frame: Float32Array<ArrayBuffer>) => {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const level = Math.sqrt(energy / frame.length);
    input.onLevel?.(Math.min(1, level * 4));
    const speech = level >= Math.max(0.012, noise * 3);
    if (!utterance) {
      if (!speech) noise = noise * 0.95 + level * 0.05;
      voiced = speech ? voiced + 1 : 0;
      preRoll.push(frame);
      if (preRoll.length > leadFrames) preRoll.shift();
      if (voiced === onsetFrames) {
        utterance = preRoll;
        preRoll = [];
        silent = 0;
        input.onSpeechStart(++sequence);
      }
      return;
    }
    utterance.push(frame);
    silent = speech ? 0 : silent + 1;
    if (silent < silenceFrames) {
      if (utterance.length === maxFrames) {
        utterance = null;
        voiced = 0;
        input.onDurationLimit();
      }
      return;
    }

    const frames = utterance;
    const length = frames.length - Math.max(0, silent - 3);
    utterance = null;
    voiced = 0;
    const samples = new Float32Array(length * frameSamples);
    for (let i = 0; i < length; i++) samples.set(frames[i]!, i * frameSamples);
    input.onUtterance(samples, sequence);
  };
  return {
    push,
    reset() {
      preRoll = [];
      utterance = null;
      voiced = 0;
      silent = 0;
      noise = 0.003;
    },
  };
}

async function waitForVerifier(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, 150);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function startThreadVoiceInput(input: ThreadVoiceInputOptions): {
  stop: () => void;
  setMuted: (muted: boolean) => void;
} {
  const cancellation = new AbortController();
  const { signal } = cancellation;
  let activeTranscription: AbortController | undefined;
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let pending: { pcm: Float32Array<ArrayBuffer>; sequence: number }[] = [];
  let muted = false;

  const stop = () => {
    if (signal.aborted) return;
    cancellation.abort();
    activeTranscription?.abort();
    pending = [];
    activity.reset();
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void context?.close().catch(() => {});
    context = undefined;
  };
  const fail = (message: string) => {
    if (signal.aborted) return;
    stop();
    input.onError(message);
  };
  const setWorkletRecording = () => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    worklet?.port.postMessage(muted ? "pause" : "start");
  };
  const setMuted = (next: boolean) => {
    if (signal.aborted || muted === next) return;
    muted = next;
    stream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    setWorkletRecording();
    if (muted) {
      pending = [];
      activity.reset();
      activeTranscription?.abort();
      input.onLevel?.(0);
    }
  };
  const transcribe = async (pcm: Float32Array<ArrayBuffer>, jobSignal: AbortSignal) => {
    const verify = window.desktopBridge?.verifyReadAloudAudio;
    if (!verify) throw new Error(m(msg("Local voice transcription is unavailable.")));
    const audio = new AudioBuffer({ length: pcm.length, numberOfChannels: 1, sampleRate: 16_000 });
    audio.copyToChannel(pcm, 0);
    const wav = new Uint8Array(await joinReadAloudAudio([audio]).arrayBuffer());
    const requestId = randomUUID();
    const cancel = () => {
      void window.desktopBridge?.cancelReadAloudAudioVerification?.(requestId).catch(() => {});
    };
    jobSignal.throwIfAborted();
    jobSignal.addEventListener("abort", cancel, { once: true });
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const text = (await verify({ wav, requestId })).trim();
          jobSignal.throwIfAborted();
          return text;
        } catch (error) {
          jobSignal.throwIfAborted();
          const message = error instanceof Error ? error.message : "";
          if (message.includes("did not recognize speech")) return "";
          if (attempt === 10 || !message.includes("already running")) throw error;
          await waitForVerifier(jobSignal);
        }
      }
    } finally {
      jobSignal.removeEventListener("abort", cancel);
    }
  };
  const drain = async () => {
    while (pending.length > 0) {
      if (signal.aborted || muted) return;
      const utterance = pending.shift();
      if (!utterance) return;
      const job = new AbortController();
      activeTranscription = job;
      try {
        const text = await transcribe(utterance.pcm, job.signal);
        if (
          !job.signal.aborted &&
          text &&
          !/^\[(?:BLANK_AUDIO|MUSIC|SILENCE|NOISE|INAUDIBLE)\]$/i.test(text)
        )
          input.onTranscript(text, utterance.sequence);
      } catch (error) {
        if (!job.signal.aborted)
          fail(error instanceof Error ? error.message : m(msg("Voice transcription failed.")));
      } finally {
        activeTranscription = undefined;
      }
    }
  };
  const activity = createThreadVoiceActivity({
    onLevel: input.onLevel,
    onSpeechStart: input.onSpeechStart,
    onDurationLimit: () =>
      fail(
        m(
          msg(
            "Voice input exceeded 90 seconds. Start the conversation again and pause between messages.",
          ),
        ),
      ),
    onUtterance: (pcm, sequence) => {
      if (pending.length === 2) {
        fail(m(msg("Voice transcription could not keep up. Start the conversation again.")));
        return;
      }
      pending.push({ pcm, sequence });
      if (!activeTranscription) void drain();
    },
  });
  const setup = async () => {
    if (!window.desktopBridge?.verifyReadAloudAudio)
      throw new Error(m(msg("Local voice transcription is unavailable.")));
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error(
        m(msg("Voice needs microphone access, which requires HTTPS when connecting remotely.")),
      );
    const microphoneId = await chooseRecordingMicrophone();
    signal.throwIfAborted();
    const captured = await requestMicrophone(microphoneId, signal, {
      echoCancellation: true,
      noiseSuppression: true,
    });
    if (signal.aborted) {
      captured.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = captured;
    for (const track of captured.getAudioTracks()) {
      track.enabled = !muted;
      track.addEventListener("ended", () => fail(m(msg("The microphone disconnected."))), {
        once: true,
      });
    }
    const audio = new AudioContext();
    context = audio;
    await audio.audioWorklet.addModule(workletUrl);
    signal.throwIfAborted();
    const node = new AudioWorkletNode(audio, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: { continuous: true },
    });
    worklet = node;
    node.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (
        signal.aborted ||
        muted ||
        !(data instanceof Float32Array) ||
        !(data.buffer instanceof ArrayBuffer) ||
        data.length !== frameSamples
      )
        return;
      activity.push(new Float32Array(data.buffer, data.byteOffset, data.length));
    };
    node.onprocessorerror = () => fail(m(msg("Microphone processing failed.")));
    audio.createMediaStreamSource(captured).connect(node);
    node.connect(audio.destination);
    await audio.resume();
    signal.throwIfAborted();
    setWorkletRecording();
    input.onReady();
  };
  void setup().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : m(msg("Could not start voice input")));
  });
  return { stop, setMuted };
}
