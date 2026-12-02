import { expect, it, vi } from "vite-plus/test";

it("keeps dictation, microphone metering, and continuous capture distinct", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions: { meterOnly?: boolean; continuous?: boolean };
  }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  await import("./pcmWorklet");
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  const conversation = new Processor({ processorOptions: { continuous: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  conversation.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
    conversation.process([[samples]]);
  };
  const levels = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  const conversationFrames = conversation.port.postMessage.mock.calls.map(([frame]) => frame);
  expect(conversationFrames).toHaveLength(22);
  expect(
    conversationFrames.every((frame) => frame instanceof Float32Array && frame.length === 800),
  ).toBe(true);
  conversation.port.postMessage.mockClear();
  conversation.process([[new Float32Array(1_200).fill(0.1)]]);
  conversation.port.onmessage?.({ data: "pause" });
  conversation.process([[new Float32Array(2_400).fill(0.1)]]);
  conversation.port.onmessage?.({ data: "start" });
  conversation.process([[new Float32Array(2_399)]]);
  expect(conversation.port.postMessage).not.toHaveBeenCalled();
  conversation.process([[new Float32Array(1)]]);
  expect(conversation.port.postMessage).toHaveBeenCalledOnce();
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});
