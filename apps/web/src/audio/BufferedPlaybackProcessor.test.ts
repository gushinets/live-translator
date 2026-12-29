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
  it("holds the first word when speech resumes during a fresh grant's silent preroll", () => {
    vi.stubGlobal("sampleRate", 48000);
    const processor = new ProcessorClass();
    const requests = () => processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value);
    const render = (input: Float32Array) => {
      const output = new Float32Array(input.length);
      for (let i = 0; i < input.length; i += 128) processor.process([[input.subarray(i, i + 128)]], [[output.subarray(i, i + 128)]]);
      return output;
    };
    let seed = 29;
    const noise = Float32Array.from({ length: 48000 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 0x100000000 - .5) * .006;
    });
    send(processor, "enabled"); send(processor, "audible");
    render(noise);
    const word = new Float32Array(225 * 128).fill(.5);
    render(word.subarray(0, 128));
    expect(requests()).toHaveLength(1);
    send(processor, "playback");
    // About 150 ms of the retained 250 ms of decoder noise have played.
    expect(render(word.subarray(128, 57 * 128)).includes(.5)).toBe(false);
    send(processor, "speaking");
    expect(render(word.subarray(57 * 128)).every(value => value === 0)).toBe(true);
    send(processor, "speaking", false);
    render(new Float32Array(112 * 128));
    expect(requests()).toHaveLength(1);
    render(new Float32Array(128));
    expect(requests()).toHaveLength(2);
    send(processor, "playback");
    expect(render(new Float32Array(48000)).filter(value => value === .5)).toHaveLength(word.length);
  });

  it.each(["fricative", "after noise", "steady noise", "silence"])(
    "keeps the next word intact when speech resumes in its broadband preroll (%s)", prefix => {
      vi.stubGlobal("sampleRate", 48000);
      const processor = new ProcessorClass();
      const turn = (turnId: string) => processor.port.onmessage!({ data: { type: "turn", turnId } } as MessageEvent);
      const requests = () => processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value);
      const render = (blocks: number | Float32Array) => {
        const input = typeof blocks === "number" ? new Float32Array(blocks * 128) : blocks;
        const output = new Float32Array(input.length);
        for (let i = 0; i < input.length; i += 128) processor.process([[input.subarray(i, i + 128)]], [[output.subarray(i, i + 128)]]);
        return output;
      };
      let seed = 29;
      const noise = (blocks: number, amplitude: number) => Float32Array.from({ length: blocks * 128 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed / 0x100000000 - .5) * 2 * amplitude;
      });
      const started = prefix === "fricative" || prefix === "after noise";
      const floor = prefix === "after noise" || prefix === "steady noise" ? .003 : 0;
      send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
      turn("A"); render(new Float32Array(225 * 128).fill(.5));
      render(floor ? noise(375, floor) : 188);
      turn("B");
      const onset = noise(75, started ? .008 : floor);
      render(onset);
      const vowel = new Float32Array(75 * 128).fill(.75);
      render(vowel);
      send(processor, "speaking", false); render(115); send(processor, "playback");
      // 600 ms of A, a 250 ms tail and 150 ms of the 250 ms retained prefix.
      const before = render(225 + (prefix === "silence" ? 100 : 150));
      expect(before.includes(.75)).toBe(false);
      send(processor, "speaking");
      const during = render(300);
      expect(requests()).toHaveLength(1);
      if (started) {
        const played = Float32Array.from([...before, ...during]);
        const start = played.indexOf(onset[0]!);
        expect(start).toBeLessThan(before.length);
        expect(start + onset.length).toBeGreaterThan(before.length);
        expect(onset.every((value, i) => played[start + i] === value)).toBe(true);
        expect(vowel.every((value, i) => played[start + onset.length + i] === value)).toBe(true);
      } else {
        expect(during.every(value => value === 0)).toBe(true);
        send(processor, "speaking", false); render(113);
        expect(requests()).toHaveLength(2);
        send(processor, "playback");
        expect(render(300).filter(value => value === .75)).toHaveLength(vowel.length);
      }
    });

  it.each([
    { gap: 100, floor: 0, started: false },
    { gap: 100, floor: .0002, started: false },
    { gap: 114, floor: 0, started: true }, // Within the first 10 ms detector frame.
    { gap: 125, floor: 0, started: true },
  ])("holds the next phrase only through silent preroll, gap=$gap blocks floor=$floor", ({ gap, floor, started }) => {
    vi.stubGlobal("sampleRate", 48000);
    const processor = new ProcessorClass();
    const turn = (turnId: string) => processor.port.onmessage!({ data: { type: "turn", turnId } } as MessageEvent);
    const requests = () => processor.port.postMessage.mock.calls.filter(([m]) => m.type === "playback" && m.value);
    const render = (blocks: number, input = new Float32Array(128)) => {
      const output = new Float32Array(blocks * 128);
      for (let i = 0; i < blocks; i++) processor.process([[input]], [[output.subarray(i * 128, (i + 1) * 128)]]);
      return output;
    };
    const noise = new Float32Array(128).fill(floor);
    const quiet = Float32Array.from({ length: 128 }, (_, i) => .004 * Math.cos(i * Math.PI / 64));
    send(processor, "audible"); send(processor, "enabled"); send(processor, "speaking");
    turn("A"); render(225, new Float32Array(128).fill(.5)); render(188, noise);
    turn("B"); render(75, quiet); render(75, new Float32Array(128).fill(.75));
    send(processor, "speaking", false); render(115); send(processor, "playback");
    // A ends after 600 ms. Its 250 ms tail is followed by B's silent preroll.
    const before = render(225 + gap);
    expect(before.some(value => value > .6)).toBe(false);
    expect(before.some(value => Math.abs(value) > .001 && Math.abs(value) < .01)).toBe(started);
    send(processor, "speaking");
    const during = render(300);
    expect(during.filter(value => value === .75)).toHaveLength(started ? 75 * 128 : 0);
    expect(requests()).toHaveLength(1);
    if (!started) {
      expect(during.every(value => value === 0)).toBe(true);
      send(processor, "speaking", false); render(112);
      expect(requests()).toHaveLength(1);
      render(1); expect(requests()).toHaveLength(2);
      send(processor, "playback");
      const after = render(300);
      expect(after.filter(value => value === .75)).toHaveLength(75 * 128);
      expect(after.filter(value => value !== 0 && value !== noise[0] && Math.abs(value) < .01)).toHaveLength(75 * 128);
    }
  });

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
