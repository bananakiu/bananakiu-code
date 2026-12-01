// @effect-diagnostics nodeBuiltinImport:off -- The discovery test uses isolated temporary model files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, test } from "vite-plus/test";

import {
  cancelReadAloudAudioVerification,
  findReadAloudWhisperModel,
  selectReadAloudWhisperModel,
  validateReadAloudWav,
  verifyReadAloudAudio,
} from "./ReadAloudVerification.ts";

function wav(): Buffer {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(38, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(48_000, 24);
  bytes.writeUInt32LE(96_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(2, 40);
  return bytes;
}

describe("read-aloud WAV validation", () => {
  test("accepts the renderer's PCM format in a byte-offset view", () => {
    const buffer = Buffer.concat([Buffer.alloc(3), wav(), Buffer.alloc(1)]);
    expect(() => validateReadAloudWav(buffer.subarray(3, -1))).not.toThrow();
  });

  test("rejects truncated, oversized, and incompatible WAV data", () => {
    const stereo = wav();
    stereo.writeUInt16LE(2, 22);
    const wrongRate = wav();
    wrongRate.writeUInt32LE(16_000, 24);
    for (const input of [wav().subarray(0, -1), Buffer.alloc(57_600_046), stereo, wrongRate]) {
      expect(() => validateReadAloudWav(input)).toThrow("Expected a PCM16 mono 48 kHz");
    }
  });

  test("rejects concurrent jobs and cancels only the matching request", async () => {
    const job = verifyReadAloudAudio({ wav: wav(), requestId: "first" });
    const cancelled = expect(job).rejects.toThrow("was cancelled");
    cancelReadAloudAudioVerification("other");
    await expect(verifyReadAloudAudio({ wav: wav() })).rejects.toThrow("already running");
    cancelReadAloudAudioVerification("first");
    await cancelled;
    await expect(verifyReadAloudAudio({ wav: new Uint8Array() })).rejects.toThrow("Expected");
  });
});

test("selects installed models, prefers the edition English model, and honors an explicit path", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-read-aloud-model-"));
  try {
    const legacy = NodePath.join(home, ".cache/hyperframes/whisper/models/ggml-small.en.bin");
    const directory = NodePath.join(home, "Library/Application Support/Bananakiu Code/whisper");
    const multilingual = NodePath.join(directory, "ggml-small.bin");
    const english = NodePath.join(directory, "ggml-small.en.bin");
    const custom = NodePath.join(home, "configured.bin");
    const discover = () => findReadAloudWhisperModel({ home, configuredModel: undefined });
    await NodeFSP.mkdir(directory, { recursive: true });
    await NodeFSP.mkdir(NodePath.dirname(legacy), { recursive: true });
    await NodeFSP.writeFile(legacy, "");
    await expect(discover()).resolves.toEqual({
      kind: "single",
      model: { path: legacy, language: "en" },
    });
    await NodeFSP.writeFile(multilingual, "");
    await expect(discover()).resolves.toEqual({ kind: "detect", multilingual, english: legacy });
    await NodeFSP.writeFile(english, "");
    await expect(discover()).resolves.toEqual({ kind: "detect", multilingual, english });
    await NodeFSP.writeFile(custom, "");
    await expect(findReadAloudWhisperModel({ home, configuredModel: custom })).resolves.toEqual({
      kind: "single",
      model: { path: custom, language: "auto" },
    });
    await expect(
      findReadAloudWhisperModel({ home, configuredModel: "relative.bin" }),
    ).rejects.toThrow("absolute path");
    await expect(
      findReadAloudWhisperModel({ home, configuredModel: NodePath.join(home, "missing.bin") }),
    ).rejects.toThrow("installed Whisper model");
    await NodeFSP.rm(legacy);
    await NodeFSP.rm(english);
    await expect(discover()).resolves.toEqual({
      kind: "single",
      model: { path: multilingual, language: "auto" },
    });
    await NodeFSP.rm(multilingual);
    await NodeFSP.writeFile(english, "");
    await expect(discover()).resolves.toEqual({
      kind: "single",
      model: { path: english, language: "en" },
    });
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});

describe("local speech language selection", () => {
  const plan = {
    kind: "detect",
    multilingual: "/multilingual.bin",
    english: "/english.bin",
  } satisfies Parameters<typeof selectReadAloudWhisperModel>[0];

  test.each([
    [{ result: { language: "en" } }, "/english.bin", "en"],
    [{ result: { language: "fr" } }, "/multilingual.bin", "fr"],
    [{ result: { language: "yue" } }, "/multilingual.bin", "yue"],
    [{ result: { language: "zz" } }, "/multilingual.bin", "auto"],
    [{ result: { language: "--output-file" } }, "/multilingual.bin", "auto"],
    [{ result: { language: 1 } }, "/multilingual.bin", "auto"],
    [{ language: "en" }, "/multilingual.bin", "auto"],
    [undefined, "/multilingual.bin", "auto"],
  ])("selects one transcription model for %j", (detection, path, language) => {
    expect(selectReadAloudWhisperModel(plan, detection)).toEqual({ path, language });
  });

  test("does not reinterpret a single or explicit model", () => {
    expect(
      selectReadAloudWhisperModel(
        { kind: "single", model: { path: "/custom.bin", language: "auto" } },
        { result: { language: "en" } },
      ),
    ).toEqual({ path: "/custom.bin", language: "auto" });
  });
});
