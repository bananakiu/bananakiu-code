// @effect-diagnostics nodeBuiltinImport:off -- This native adapter owns child exit and private temporary files across IPC calls.
// @effect-diagnostics globalTimers:off -- The shared job deadline is tied to native process cancellation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { LOCAL_VOICE_APP_NAME } from "../app/localVoiceBuild.ts";

const headerBytes = 44;
const sampleRate = 48_000;
const maxDataBytes = sampleRate * 2 * 60 * 10;
const maxTranscriptBytes = 256 * 1024;
const jobTimeoutMs = 120_000;

export function validateReadAloudWav(wav: Uint8Array): void {
  const dataBytes = wav.byteLength - headerBytes;
  const invalid = () =>
    new Error("Expected a PCM16 mono 48 kHz read-aloud WAV of at most 10 minutes.");
  if (dataBytes < 2 || dataBytes > maxDataBytes || dataBytes % 2 !== 0) throw invalid();
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  // The renderer writes the canonical 44-byte WAV header with no auxiliary chunks.
  if (
    view.getUint32(0) !== 0x52494646 ||
    view.getUint32(4, true) !== wav.byteLength - 8 ||
    view.getUint32(8) !== 0x57415645 ||
    view.getUint32(12) !== 0x666d7420 ||
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(22, true) !== 1 ||
    view.getUint32(24, true) !== sampleRate ||
    view.getUint32(28, true) !== sampleRate * 2 ||
    view.getUint16(32, true) !== 2 ||
    view.getUint16(34, true) !== 16 ||
    view.getUint32(36) !== 0x64617461 ||
    view.getUint32(40, true) !== dataBytes
  )
    throw invalid();
}

type WhisperModel = { path: string; language: string };
type WhisperModelPlan =
  | { kind: "single"; model: WhisperModel }
  | { kind: "detect"; multilingual: string; english: string };

async function installedModel(path: string): Promise<boolean> {
  return (
    NodePath.isAbsolute(path) &&
    NodeFSP.stat(path).then(
      (info) => info.isFile(),
      () => false,
    )
  );
}

export async function findReadAloudWhisperModel({
  home,
  configuredModel,
}: {
  home: string;
  configuredModel: string | undefined;
}): Promise<WhisperModelPlan> {
  if (configuredModel !== undefined) {
    if (await installedModel(configuredModel)) {
      return { kind: "single", model: { path: configuredModel, language: "auto" } };
    }
  } else {
    const directory = NodePath.join(
      home,
      "Library",
      "Application Support",
      LOCAL_VOICE_APP_NAME,
      "whisper",
    );
    const multilingual = NodePath.join(directory, "ggml-small.bin");
    const editionEnglish = NodePath.join(directory, "ggml-small.en.bin");
    const legacyEnglish = NodePath.join(
      home,
      ".cache",
      "hyperframes",
      "whisper",
      "models",
      "ggml-small.en.bin",
    );
    const [hasMultilingual, hasEditionEnglish, hasLegacyEnglish] = await Promise.all([
      installedModel(multilingual),
      installedModel(editionEnglish),
      installedModel(legacyEnglish),
    ]);
    const english = hasEditionEnglish
      ? editionEnglish
      : hasLegacyEnglish
        ? legacyEnglish
        : undefined;
    if (hasMultilingual && english) return { kind: "detect", multilingual, english };
    if (hasMultilingual) return { kind: "single", model: { path: multilingual, language: "auto" } };
    if (english) return { kind: "single", model: { path: english, language: "en" } };
  }
  throw new Error(
    "Local read-aloud verification requires an installed Whisper model at an absolute path.",
  );
}

const languageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

export function selectReadAloudWhisperModel(
  plan: WhisperModelPlan,
  detection: unknown,
): WhisperModel {
  if (plan.kind === "single") return plan.model;
  const result =
    typeof detection === "object" && detection !== null && "result" in detection
      ? detection.result
      : undefined;
  const language =
    typeof result === "object" && result !== null && "language" in result
      ? result.language
      : undefined;
  if (language === "en") return { path: plan.english, language };
  if (
    typeof language !== "string" ||
    !/^[a-z]{2,3}$/.test(language) ||
    !languageNames.of(language)
  ) {
    return { path: plan.multilingual, language: "auto" };
  }
  return { path: plan.multilingual, language };
}

async function findExecutable(name: string): Promise<string> {
  for (const directory of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    const path = NodePath.join(directory, name);
    if (
      await NodeFSP.access(path, NodeFS.constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  throw new Error(`Local read-aloud verification requires Homebrew ${name}.`);
}

function runLocalTool(path: string, args: string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(path, args, { stdio: "ignore", shell: false });
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () =>
      reject(new Error("Could not launch a local read-aloud verification tool.")),
    );
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error("A local read-aloud verification tool failed."));
    });
  });
}

async function detectReadAloudLanguage(
  whisper: string,
  model: string,
  audio: string,
  output: string,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    await runLocalTool(
      whisper,
      ["-m", model, "-f", audio, "-dl", "-l", "auto", "-oj", "-of", output],
      signal,
    );
    const detectionPath = output + ".json";
    if ((await NodeFSP.stat(detectionPath)).size > maxTranscriptBytes) return undefined;
    return JSON.parse(await NodeFSP.readFile(detectionPath, { encoding: "utf8", signal }));
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

let activeJob: { requestId: string | undefined; controller: AbortController } | undefined;

export function cancelReadAloudAudioVerification(requestId: string): void {
  if (activeJob?.requestId === requestId) {
    activeJob.controller.abort(new Error("Read-aloud verification was cancelled."));
  }
}

export async function verifyReadAloudAudio({
  wav,
  requestId,
}: {
  wav: Uint8Array;
  requestId?: string | undefined;
}): Promise<string> {
  if (activeJob) throw new Error("A read-aloud verification is already running.");
  validateReadAloudWav(wav);

  const controller = new AbortController();
  const signal = controller.signal;
  activeJob = { requestId, controller };
  const timeout = setTimeout(() => {
    controller.abort(new Error("Local read-aloud verification timed out."));
  }, jobTimeoutMs);
  let directory: string | undefined;
  try {
    const plan = await findReadAloudWhisperModel({
      home: NodeOS.homedir(),
      configuredModel: process.env.T3_READ_ALOUD_WHISPER_MODEL,
    });
    const ffmpeg = await findExecutable("ffmpeg");
    const whisper = await findExecutable("whisper-cli");
    signal.throwIfAborted();
    directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-read-aloud-"));
    const source = NodePath.join(directory, "capture.wav");
    const audio = NodePath.join(directory, "speech.wav");
    const output = NodePath.join(directory, "transcript");
    await NodeFSP.writeFile(source, wav, { signal, mode: 0o600 });
    await runLocalTool(
      ffmpeg,
      [
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-f",
        "wav",
        "-i",
        source,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        audio,
      ],
      signal,
    );
    const detection =
      plan.kind === "detect"
        ? await detectReadAloudLanguage(
            whisper,
            plan.multilingual,
            audio,
            NodePath.join(directory, "language"),
            signal,
          )
        : undefined;
    const { path: model, language } = selectReadAloudWhisperModel(plan, detection);
    await runLocalTool(
      whisper,
      ["-m", model, "-f", audio, "-l", language, "-otxt", "-of", output],
      signal,
    );
    const transcriptPath = output + ".txt";
    if ((await NodeFSP.stat(transcriptPath)).size > maxTranscriptBytes) {
      throw new Error("The local read-aloud transcript exceeded the size limit.");
    }
    const transcript = (
      await NodeFSP.readFile(transcriptPath, { encoding: "utf8", signal })
    ).trim();
    if (!transcript)
      throw new Error("The local verifier did not recognize speech in the read-aloud audio.");
    return transcript;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "code" in error) {
      throw new Error(
        "Local read-aloud verification could not access its audio, model, or transcript.",
        { cause: error },
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    try {
      if (directory) await NodeFSP.rm(directory, { recursive: true, force: true });
    } finally {
      activeJob = undefined;
    }
  }
}
