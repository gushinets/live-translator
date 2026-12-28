import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class TestProcessorBase {
  readonly port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    postMessage: vi.fn(), close: vi.fn(),
  };
}
type Processor = TestProcessorBase & { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };
let ProcessorClass: new () => Processor;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("AudioWorkletProcessor", TestProcessorBase);
  vi.stubGlobal("sampleRate", 1000);
  vi.stubGlobal("registerProcessor", (_name: string, constructor: new () => Processor) => { ProcessorClass = constructor; });
  await import("./BufferedPlaybackProcessor");
});
afterEach(() => { vi.unstubAllGlobals(); });
function send(processor: Processor, type: string, value = true) {
  const request = processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value).at(-1)?.[0];
  processor.port.onmessage?.({ data: { type, value, generation: 0, ...(type === "playback" ? { requestId: request?.requestId } : {}) } } as MessageEvent);
}

describe("buffered playback processor lifetime", () => {
  it.each(["none", "labelled", "unlabelled"])("drains continuous PCM and holds the next known owner during speech, caption in %s tail", priorTail => {
    const processor = new ProcessorClass();
    const turn = (turnId: string) => processor.port.onmessage!({ data: { type: "turn", turnId } } as MessageEvent);
    const played: number[] = [];
    const render = (ms: number, value = 0) => {
      const output = new Float32Array(ms);
      processor.process([[new Float32Array(ms).fill(value)]], [[output]]);
      played.push(...output.filter(sample => sample !== 0));
    };
    send(processor, "audible"); send(processor, "enabled"); turn("A");
    render(300, .5); send(processor, "playback");
    if (priorTail === "labelled") { render(96); turn("B"); } // A was labelled, so B is a known new owner.
    render(1000); render(128);
    if (priorTail === "unlabelled") {
      // The short phrase ended before its first caption. Its label could also
      // belong to the next phrase, so it cannot establish a mid-phrase cut.
      render(100, .5); send(processor, "playback"); render(300, .5);
      render(96); turn("short"); render(1100); render(128);
    }
    played.length = 0;
    render(100, .25); send(processor, "playback"); render(200, .25);
    send(processor, "speaking");
    turn("B"); // Delayed first caption or a continuation of an already known B.
    render(700, .25);
    turn("C"); render(100, .75); render(128); render(128);
    expect(played).toEqual(new Array(1000).fill(.25));
    send(processor, "speaking", false); render(300); send(processor, "playback"); render(500);
    expect(played.slice(1000)).toEqual(new Array(100).fill(.75));
  });

  it.each(["caption", "pause", "no overlap"])("keeps a queued second phrase behind a correction (%s)", boundary => {
    const processor = new ProcessorClass();
    const turn = (turnId: string) => processor.port.onmessage!({ data: { type: "turn", turnId } } as MessageEvent);
    const requests = () => processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value);
    const played: number[] = [];
    const render = (samples: number | Float32Array) => {
      const input = typeof samples === "number" ? new Float32Array(samples) : samples;
      const output = new Float32Array(input.length);
      processor.process([[input]], [[output]]);
      played.push(...output);
    };
    const first = Float32Array.from({ length: 817 }, (_, i) => .2 + i / 2000);
    const second = Float32Array.from({ length: 97 }, (_, i) => .7 + i / 1000);
    send(processor, "audible"); send(processor, "enabled"); turn("A");
    render(first.subarray(0, 400));
    const original = requests()[0]![0];
    expect(played.every(sample => sample === 0)).toBe(true);
    played.length = 0;
    send(processor, "playback");
    render(first.subarray(400, 528));
    if (boundary !== "no overlap") send(processor, "speaking");
    render(first.subarray(528)); // More of the already playing phrase.
    const expected = [...first];
    if (boundary === "pause") {
      const tail = new Float32Array(250);
      tail[249] = .000001;
      render(tail);
      expected.push(...tail);
    } else turn("B");
    render(second); // The first phrase is still backlogged.
    if (boundary === "caption") processor.port.onmessage!({ data: original } as MessageEvent); // Duplicate ACK.
    for (let i = 0; i < 10; i++) render(128);
    expect(requests()).toHaveLength(1);
    if (boundary !== "no overlap") {
      expect(played.slice(0, expected.length)).toEqual(expected);
      expect(played.slice(expected.length).every(sample => sample === 0)).toBe(true);
      send(processor, "speaking", false);
      render(299);
      expect(requests()).toHaveLength(1);
      render(1);
      expect(requests()).toHaveLength(2);
      processor.port.onmessage!({ data: original } as MessageEvent);
      render(128);
      expect(played.slice(expected.length).every(sample => sample === 0)).toBe(true);
      expected.length = played.length = 0;
      send(processor, "playback");
      for (let i = 0; i < 5; i++) render(128);
    }
    expect(played.slice(0, expected.length + second.length)).toEqual([...expected, ...second]);
    expect(played.slice(expected.length + second.length).every(sample => sample === 0)).toBe(true);
  });
  it("drains approved playback through speech and reauthorizes only after the next quiet interval", () => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
    const received = new Float32Array(400).fill(.5);
    const output = new Float32Array(100);
    processor.process([[received]], [[new Float32Array(400)]]);
    send(processor, "speaking", false);
    for (let i = 0; i < 10; i++) {
      processor.process([[]], [[output]]);
      expect(output.every(sample => sample === 0)).toBe(true);
    }
    expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "playback", value: true }));
    expect(processor.port.postMessage.mock.calls.filter(([message]) => message.type === "playback")).toHaveLength(1);
    send(processor, "playback");
    send(processor, "speaking");
    const played: number[] = [];
    for (let i = 0; i < 12; i++) { processor.process([[]], [[output]]); played.push(...output.filter(x => x !== 0)); }
    expect(played).toEqual([...received]);
    expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "playback", value: false }));
    processor.process([[new Float32Array(100).fill(.7)]], [[output]]);
    expect(output.every(x => x === 0)).toBe(true);
    expect(processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value)).toHaveLength(1);
    send(processor, "speaking", false);
    for (let i = 0; i < 3; i++) processor.process([[]], [[output]]);
    expect(processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value)).toHaveLength(2);
    send(processor, "playback");
    processor.process([[]], [[output]]);
    expect(output.some(x => x > .6)).toBe(true);
    for (let i = 0; i < 15; i++) processor.process([[]], [[output]]);
    expect(processor.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "playback", value: false }));
  });
  it("does not release a final nonzero block even after pending empties, then releases on silence", () => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled");
    processor.process([[new Float32Array(40).fill(.5)]], [[new Float32Array(40)]]);
    const tail = new Float32Array(300);
    tail[249] = .000001; // A quiet word tail is still PCM in the final queued block.
    processor.process([[tail]], [[new Float32Array(300)]]);
    send(processor, "playback");
    processor.port.postMessage.mockClear();
    const output = new Float32Array(128);
    for (let n = 0; n < 3; n++) processor.process([[]], [[output]]);
    expect(output.some(x => x !== 0)).toBe(true);
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: "pending", value: false, generation: 0 });
    expect(processor.port.postMessage.mock.calls.some(([m]) => m.type === "playback" && !m.value)).toBe(false);
    processor.process([[]], [[new Float32Array(128)]]);
    expect(processor.port.postMessage.mock.calls.some(([m]) => m.type === "playback" && !m.value)).toBe(true);
  });
  it("ignores an old ACK after denial and a new request in the same processor", () => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled");
    processor.process([[new Float32Array(400).fill(.5)]], [[new Float32Array(400)]]);
    const first = processor.port.postMessage.mock.calls.find(([m]) => m.type === "playback" && m.value)![0];
    processor.port.onmessage!({ data: { ...first, value: false } } as MessageEvent);
    processor.process([[]], [[new Float32Array(128)]]);
    const second = processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value).at(-1)![0];
    processor.port.onmessage!({ data: first } as MessageEvent);
    const output = new Float32Array(128);
    processor.process([[]], [[output]]);
    expect(output.every(x => x === 0)).toBe(true);
    processor.port.onmessage!({ data: second } as MessageEvent);
    processor.process([[]], [[output]]);
    expect(output.some(x => x !== 0)).toBe(true);
  });
  it.each([true, false])("terminates after disposal, with incoming audio=%s", incoming => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
    processor.process([[Float32Array.of(.5)]], [[new Float32Array(1)]]);
    send(processor, "dispose");
    const output = Float32Array.of(1);
    expect(processor.process(incoming ? [[Float32Array.of(.7)]] : [[]], [[output]])).toBe(false);
    expect(output[0]).toBe(0);
    expect(processor.process([], [])).toBe(false);
    expect(processor.port.close).toHaveBeenCalledOnce();
    expect(processor.port.onmessage).toBeNull();
  });
  it.each([false, true])("drains queued PCM without input channels, non-interrupting=%s", enabled => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
    const output = new Float32Array(128);
    processor.process([[new Float32Array(128).fill(.5)]], [[output]]);
    expect(output.every(sample => sample === 0)).toBe(true);
    expect(processor.port.postMessage.mock.calls.filter(([m]) => m.type === "pending").at(-1)).toEqual([{ type: "pending", value: true, generation: 0 }]);
    send(processor, "speaking", false); send(processor, "enabled", enabled);
    const played: number[] = [];
    for (let quantum = 0; quantum < 100; quantum++) {
      expect(processor.process([[]], [[output]])).toBe(true);
      played.push(...output.filter(sample => sample !== 0));
      if (processor.port.postMessage.mock.calls.some(([message]) => message.type === "playback" && message.value)) send(processor, "playback");
    }
    expect(played).toEqual(new Array(128).fill(.5));
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: "pending", value: false, generation: 0 });
    expect(processor.port.close).not.toHaveBeenCalled();
  });
  it.each([[false, 1000], [true, 1000], [false, 300], [true, 300]] as const)("sends conservative FIFO owner transitions despite caption continuation, second delayed=%s, gap=%s ms", (captionDelayed, gapMs) => {
    const processor = new ProcessorClass();
    const turn = (turnId: string) => processor.port.onmessage?.({ data: { type: "turn", turnId } } as MessageEvent);
    send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
    turn("A"); processor.process([[Float32Array.of(.5)]], [[new Float32Array(1)]]);
    processor.process([[new Float32Array(gapMs)]], [[new Float32Array(gapMs)]]);
    if (!captionDelayed) turn("B");
    processor.process([[Float32Array.of(.7)]], [[new Float32Array(1)]]);
    if (captionDelayed) { turn("A"); turn("A"); turn("B"); }
    expect(processor.port.postMessage.mock.calls.filter(([message]) => message.type === "turn")).toEqual([]);
    send(processor, "enabled", false);
    const output = new Float32Array(128);
    const played: number[] = [];
    for (let quantum = 0; quantum < 10; quantum++) {
      processor.process([[]], [[output]]);
      played.push(...output);
    }
    expect(played[0]).toBe(.5);
    expect(played.findIndex(sample => sample > .6)).toBe(gapMs === 300 ? 301 : 311);
    expect(played.filter(sample => sample > .1)).toEqual(Array.from(Float32Array.of(.5, .7)));
    expect(processor.port.postMessage.mock.calls.filter(([message]) => message.type === "turn").map(([message]) => message)).toEqual([
      { type: "turn", turnId: "A", value: true },
      { type: "turn", turnId: captionDelayed ? undefined : "B", value: true },
      { type: "turn", turnId: captionDelayed ? undefined : "B", value: false },
    ]);
  });
  it("stays alive during ordinary input silence and temporary muting", () => {
    const processor = new ProcessorClass();
    const output = new Float32Array(1);
    expect(processor.process([[]], [[output]])).toBe(true);
    send(processor, "audible", false); send(processor, "clear");
    expect(processor.process([[]], [[output]])).toBe(true);
    send(processor, "audible");
    expect(processor.process([[Float32Array.of(.5)]], [[output]])).toBe(true);
    expect(output[0]).toBe(.5);
    expect(processor.port.close).not.toHaveBeenCalled();
  });
  it("discards a delayed playback permission after output closure", () => {
    const processor = new ProcessorClass();
    send(processor, "audible"); send(processor, "enabled");
    const output = new Float32Array(500);
    processor.process([[new Float32Array(500).fill(.5)]], [[output]]);
    expect(output.every(x => x === 0)).toBe(true);
    send(processor, "audible", false); send(processor, "playback"); send(processor, "audible");
    processor.process([[new Float32Array(500).fill(.7)]], [[output]]);
    expect(output.every(x => x === 0)).toBe(true);
    send(processor, "playback");
    processor.process([[]], [[output]]);
    expect(output.some(x => x > .6)).toBe(true);
  });
});
