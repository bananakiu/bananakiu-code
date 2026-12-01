// @effect-diagnostics nodeBuiltinImport:off -- The discovery test uses isolated temporary model files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, test } from "vite-plus/test";

import {
  cancelReadAloudAudioVerification,
  findReadAloudWhisperModel,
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

test("selects the explicit model, the edition's multilingual model, then the legacy fallback", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-read-aloud-model-"));
  try {
    const legacy = NodePath.join(home, ".cache/hyperframes/whisper/models/ggml-small.en.bin");
    const standard = NodePath.join(
      home,
      "Library/Application Support/Bananakiu Code/whisper/ggml-small.bin",
    );
    const custom = NodePath.join(home, "configured.bin");
    await NodeFSP.mkdir(NodePath.dirname(legacy), { recursive: true });
    await NodeFSP.writeFile(legacy, "");
    await expect(findReadAloudWhisperModel({ home, configuredModel: undefined })).resolves.toEqual({
      path: legacy,
      language: "en",
    });
    await NodeFSP.mkdir(NodePath.dirname(standard), { recursive: true });
    await NodeFSP.writeFile(standard, "");
    await expect(findReadAloudWhisperModel({ home, configuredModel: undefined })).resolves.toEqual({
      path: standard,
      language: "auto",
    });
    await NodeFSP.writeFile(custom, "");
    await expect(findReadAloudWhisperModel({ home, configuredModel: custom })).resolves.toEqual({
      path: custom,
      language: "auto",
    });
    await expect(
      findReadAloudWhisperModel({ home, configuredModel: "relative.bin" }),
    ).rejects.toThrow("absolute path");
    await expect(
      findReadAloudWhisperModel({ home, configuredModel: NodePath.join(home, "missing.bin") }),
    ).rejects.toThrow("installed Whisper model");
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});
