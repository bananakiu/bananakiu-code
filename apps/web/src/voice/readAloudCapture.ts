const sampleRate = 48_000;
const maxFrames = sampleRate * 60 * 10;
const wavHeaderBytes = 44;
const wavRiffOverhead = wavHeaderBytes - 8;
const maxWavDataBytes = 0xffff_ffff - wavRiffOverhead;
const wavMimeType = "audio/wav";
const drainSilenceSeconds = 1.1;
const drainTimeoutMs = 7_000;
const edgePaddingSeconds = 0.15;
// Remote codecs can produce low-level samples even when the sender is silent.
const silenceThreshold = 0.001;

export function captureReadAloudTrack(track: MediaStreamTrack): {
  waitForDrain(signal: AbortSignal): Promise<void>;
  finish(): Promise<AudioBuffer>;
  dispose(): void;
} {
  if (track.kind !== "audio" || track.readyState === "ended") {
    throw new Error("Read-aloud capture requires a live audio track");
  }

  const stream = new MediaStream([track]);
  const audio = new Audio();
  const context = new AudioContext({ sampleRate });
  const blocks: Float32Array[] = [];
  let frames = 0;
  let lastSoundFrame = -1;
  const drainListeners = new Set<() => void>();
  let closed = false;
  let failure: Error | undefined;
  let disconnect: (() => void) | undefined;
  let result: Promise<AudioBuffer> | undefined;

  function close() {
    if (closed) return;
    closed = true;
    for (const notify of drainListeners) notify();
    audio.pause();
    audio.srcObject = null;
    disconnect?.();
    disconnect = undefined;
    blocks.length = 0;
    void context.close().catch(() => undefined);
  }

  function fail(error: Error) {
    if (closed) return;
    failure = error;
    close();
  }

  try {
    const source = context.createMediaStreamSource(stream);
    // ScriptProcessor captures contiguous PCM without loading an AudioWorklet module.
    const processor = context.createScriptProcessor(2048, 1, 1);
    const mute = context.createGain();
    mute.gain.value = 0;
    disconnect = () => {
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      mute.disconnect();
    };
    processor.onaudioprocess = ({ inputBuffer }) => {
      if (closed) return;
      if (frames + inputBuffer.length > maxFrames) {
        fail(new Error("Read-aloud capture exceeded its duration limit"));
        return;
      }
      const block = inputBuffer.getChannelData(0).slice();
      for (let index = block.length - 1; index >= 0; index--) {
        if (Math.abs(block[index] ?? 0) <= silenceThreshold) continue;
        lastSoundFrame = frames + index;
        break;
      }
      blocks.push(block);
      frames += inputBuffer.length;
      for (const notify of drainListeners) notify();
    };
    source.connect(processor).connect(mute).connect(context.destination);
    // Chromium's remote track decoder needs an active media element sink.
    audio.muted = true;
    audio.srcObject = stream;
    void Promise.all([audio.play(), context.resume()]).catch((cause: unknown) => {
      fail(new Error("Could not start read-aloud audio capture", { cause }));
    });
  } catch (error) {
    close();
    throw error;
  }

  function waitForDrain(signal: AbortSignal): Promise<void> {
    const startFrame = frames;
    const earliestDrainTime = context.currentTime + drainSilenceSeconds;
    const silenceFrames = Math.ceil(context.sampleRate * drainSilenceSeconds);
    return new Promise((resolve, reject) => {
      function cleanup() {
        clearTimeout(timeout);
        signal.removeEventListener("abort", check);
        drainListeners.delete(check);
      }

      function check() {
        if (signal.aborted || closed) {
          cleanup();
          reject(
            signal.aborted
              ? signal.reason
              : (failure ?? new Error("Read-aloud capture was disposed")),
          );
        } else if (
          lastSoundFrame >= 0 &&
          frames - Math.max(startFrame, lastSoundFrame + 1) >= silenceFrames &&
          context.currentTime >= earliestDrainTime
        ) {
          cleanup();
          resolve();
        }
      }

      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for read-aloud audio to drain"));
      }, drainTimeoutMs);
      signal.addEventListener("abort", check, { once: true });
      drainListeners.add(check);
      check();
    });
  }

  async function finish() {
    if (failure) throw failure;
    if (closed) throw new Error("Read-aloud capture was disposed");
    try {
      return trimCapture(blocks, frames, context.sampleRate);
    } finally {
      close();
    }
  }

  return {
    waitForDrain,
    finish: () => (result ??= finish()),
    dispose: close,
  };
}

function trimCapture(blocks: readonly Float32Array[], frames: number, rate: number): AudioBuffer {
  let first = frames;
  let last = -1;
  let offset = 0;
  for (const block of blocks) {
    for (let index = 0; index < block.length; index++) {
      if (Math.abs(block[index] ?? 0) <= silenceThreshold) continue;
      first = Math.min(first, offset + index);
      last = offset + index;
    }
    offset += block.length;
  }
  if (last < 0) throw new Error("Read-aloud capture contained only silence");

  const padding = Math.ceil(rate * edgePaddingSeconds);
  const start = Math.max(0, first - padding);
  const end = Math.min(frames, last + padding + 1);
  const output = new AudioBuffer({ length: end - start, numberOfChannels: 1, sampleRate: rate });
  const samples = output.getChannelData(0);
  offset = 0;
  for (const block of blocks) {
    const from = Math.max(start, offset);
    const to = Math.min(end, offset + block.length);
    if (from < to) samples.set(block.subarray(from - offset, to - offset), from - start);
    offset += block.length;
  }
  return output;
}

export function joinReadAloudAudio(chunks: readonly AudioBuffer[]): Blob {
  const lengths: number[] = [];
  let frames = 0;
  for (const chunk of chunks) {
    const length = Math.round((chunk.length / chunk.sampleRate) * sampleRate);
    if (!Number.isSafeInteger(length) || length <= 0 || length > maxFrames - frames) {
      throw new RangeError("Read-aloud audio exceeds the WAV size limit or has an invalid length");
    }
    lengths.push(length);
    frames += length;
  }
  if (frames === 0) throw new Error("Read-aloud audio has no chunks");

  const dataBytes = frames * 2;
  const wav = new ArrayBuffer(wavHeaderBytes + dataBytes);
  const header = new DataView(wav);
  writeWavHeader(header, dataBytes);

  let byteOffset = wavHeaderBytes;
  for (const [index, chunk] of chunks.entries()) {
    const channels = Array.from({ length: chunk.numberOfChannels }, (_, channel) =>
      chunk.getChannelData(channel),
    );
    const length = lengths[index] ?? 0;
    for (let frame = 0; frame < length; frame++) {
      const position = Math.min((frame * chunk.sampleRate) / sampleRate, chunk.length - 1);
      const left = Math.floor(position);
      const right = Math.min(left + 1, chunk.length - 1);
      let mixed = 0;
      for (const channel of channels) {
        const start = channel[left] ?? 0;
        mixed += start + ((channel[right] ?? 0) - start) * (position - left);
      }
      const mono = Math.max(-1, Math.min(1, mixed / channels.length));
      header.setInt16(byteOffset, Math.round(mono * (mono < 0 ? 32_768 : 32_767)), true);
      byteOffset += 2;
    }
  }
  return new Blob([wav], { type: wavMimeType });
}

// Chunks must come from the internal encoder. Validate Blob metadata without reading PCM.
export function joinVerifiedReadAloudWavs(chunks: readonly Blob[]): Blob {
  if (chunks.length === 0) throw new Error("Read-aloud audio has no chunks");

  const header = new ArrayBuffer(wavHeaderBytes);
  const parts: BlobPart[] = [header];
  let dataBytes = 0;
  for (const chunk of chunks) {
    const chunkBytes = chunk.size - wavHeaderBytes;
    if (
      chunk.type !== wavMimeType ||
      !Number.isSafeInteger(chunkBytes) ||
      chunkBytes <= 0 ||
      chunkBytes % 2 !== 0 ||
      chunkBytes > maxFrames * 2
    ) {
      throw new RangeError("Read-aloud WAV chunk has an invalid type or size");
    }
    if (chunkBytes > maxWavDataBytes - dataBytes) {
      throw new RangeError("Read-aloud audio exceeds the WAV size limit");
    }
    dataBytes += chunkBytes;
    parts.push(chunk.slice(wavHeaderBytes));
  }
  writeWavHeader(new DataView(header), dataBytes);
  return new Blob(parts, { type: wavMimeType });
}

function writeWavHeader(header: DataView, dataBytes: number): void {
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, wavRiffOverhead + dataBytes, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, dataBytes, true);
}
