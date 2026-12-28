import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceActivityEstimator } from "./VoiceActivityEstimator";
import { AudioController } from "./AudioController";
import { runtime } from "../config/runtime";

class FakeAudioTrack {
  kind = "audio";
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  private readonly endedListeners = new Set<() => void>();
  addEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
    if (type === "ended" && typeof listener === "function") {
      this.endedListeners.add(listener as () => void);
    }
  });
  removeEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
    if (type === "ended" && typeof listener === "function") {
      this.endedListeners.delete(listener as () => void);
    }
  });
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  getSettings = vi.fn(
    (): MediaTrackSettings => ({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48_000,
    }),
  );

  end(): void {
    this.readyState = "ended";
    for (const listener of this.endedListeners) {
      listener();
    }
  }
}

class FakeAudioNode {
  readonly connections: unknown[] = [];

  connect(destination: unknown): FakeAudioNode {
    this.connections.push(destination);
    return this;
  }

  disconnect(): void {
    this.connections.length = 0;
  }
}

class FakeAnalyser extends FakeAudioNode {
  fftSize = 2048;
  readonly samples = new Float32Array(2048);

  fill(amplitude: number): void {
    this.samples.fill(amplitude);
  }

  getFloatTimeDomainData(output: Float32Array): void {
    output.set(this.samples.subarray(0, output.length));
  }
}

class FakeAudioContext {
  state: AudioContextState = "suspended";
  readonly destination = { id: "destination" };
  readonly analysers: FakeAnalyser[] = [];
  readonly sources: FakeAudioNode[] = [];
  readonly sourceStreams: MediaStream[] = [];
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  resume = vi.fn(async () => {
    this.state = "running";
  });
  close = vi.fn(async () => {
    this.state = "closed";
  });

  createAnalyser(): FakeAnalyser {
    const analyser = new FakeAnalyser();
    this.analysers.push(analyser);
    return analyser;
  }

  createMediaStreamSource(stream: MediaStream): FakeAudioNode {
    const source = new FakeAudioNode();
    this.sources.push(source);
    this.sourceStreams.push(stream);
    return source;
  }
}

function fakeStream(track: FakeAudioTrack): MediaStream {
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
    clone: vi.fn(() => fakeStream(new FakeAudioTrack())),
  } as unknown as MediaStream;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe("AudioController with explicit direct playback", () => {
  let track: FakeAudioTrack;
  let audioContext: FakeAudioContext;
  let audioElement: HTMLAudioElement;
  let getUserMedia: ReturnType<typeof vi.fn<MediaDevices["getUserMedia"]>>;
  let nowMs: number;
  let controller: AudioController;

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    track = new FakeAudioTrack();
    audioContext = new FakeAudioContext();
    audioElement = document.createElement("audio");
    audioElement.play = vi.fn().mockResolvedValue(undefined);
    audioElement.load = vi.fn();
    audioElement.pause = vi.fn();
    getUserMedia = vi.fn(async () => fakeStream(track));
    nowMs = 0;
    controller = new AudioController({
      getUserMedia,
      audioElement,
      createAudioContext: () => audioContext as unknown as AudioContext,
      nowMs: () => nowMs,
    });
    controller.setNonInterrupting(false);
  });

  afterEach(() => {
    controller.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([false, true])("keeps pending microphone observations on the requesting stream, failure=%s", async failure => {
    const first = vi.fn(), replacement = vi.fn();
    controller.diagnostics = { emit: first };
    let resolve!: (stream: MediaStream) => void, reject!: (error: Error) => void;
    getUserMedia.mockImplementationOnce(() => new Promise((ok, fail) => { resolve = ok; reject = fail; }));
    const capturing = controller.startCapture();
    controller.diagnostics = { emit: replacement };
    if (failure) { reject(new Error("microphone unavailable")); await expect(capturing).rejects.toThrow("microphone unavailable"); }
    else { resolve(fakeStream(track)); await capturing; }
    expect(first).toHaveBeenCalledWith("audio.state", expect.objectContaining({ phase: failure ? "capture_failed" : "capture_ready" }), undefined);
    expect(replacement.mock.calls.some(([, data]) => ["capture_failed", "capture_ready"].includes(data.phase))).toBe(false);
  });

  it("requests the microphone with echo cancellation and without noise suppression", async () => {
    await controller.startCapture();

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
      },
    });
    const constraints = getUserMedia.mock.calls[0]?.[0] as MediaStreamConstraints;
    expect(constraints.audio).not.toHaveProperty("autoGainControl");
  });
  it("flushes partial microphone levels to the original stream before transport replacement", async () => {
    vi.useFakeTimers();
    const first = vi.fn(), replacement = vi.fn();
    controller.diagnostics = { emit: first };
    await controller.startCapture();
    audioContext.analysers[0]!.fill(.01);
    nowMs = 50; await vi.advanceTimersByTimeAsync(50);
    controller.setCaptureEnabled(false);
    controller.diagnostics = { emit: replacement };
    controller.setCaptureEnabled(true);
    audioContext.analysers[0]!.fill(.04);
    nowMs = 1100; await vi.advanceTimersByTimeAsync(50);
    controller.diagnostics = undefined;
    const oldLevels = first.mock.calls.filter(([type]) => type === "audio.level").map(([, data]) => data);
    const newLevels = replacement.mock.calls.filter(([type]) => type === "audio.level").map(([, data]) => data);
    expect(oldLevels).toEqual([expect.objectContaining({ fromMs: 50, toMs: 50, samples: 1, meanRms: expect.closeTo(.01) })]);
    expect(newLevels).toEqual([expect.objectContaining({ fromMs: 1100, toMs: 1100, samples: 1, meanRms: expect.closeTo(.04) })]);
  });
  it("does not report playback when priming without remote media", async () => {
    const emit = vi.fn(); controller.diagnostics = { emit };
    audioElement.srcObject = null;
    await controller.primeOutput();
    expect(audioContext.resume).toHaveBeenCalled();
    expect(audioElement.play).not.toHaveBeenCalled();
    expect(emit.mock.calls.some(([, data]) => ["play_requested", "play_started"].includes(data.phase))).toBe(false);
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    await controller.playOutput();
    expect(emit).toHaveBeenCalledWith("audio.state", { phase: "play_started" }, undefined);
  });
  it.each(["resume", "audio_less", "ended", "source"])("records a terminal microphone startup failure and releases tracks: %s", async failure => {
    const emit = vi.fn(); controller.diagnostics = { emit };
    if (failure === "resume") audioContext.resume.mockRejectedValueOnce(new Error("resume failed"));
    if (failure === "ended") track.readyState = "ended";
    if (failure === "audio_less") getUserMedia.mockResolvedValueOnce({ getAudioTracks: () => [], getTracks: () => [track] } as unknown as MediaStream);
    if (failure === "source") vi.spyOn(audioContext, "createMediaStreamSource").mockImplementationOnce(() => { throw new Error("source failed"); });
    await expect(controller.startCapture()).rejects.toThrow();
    expect(emit).toHaveBeenCalledWith("audio.state", { phase: "capture_failed" }, undefined);
    expect(emit.mock.calls.some(([, data]) => data.phase === "capture_ready")).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce(); expect(controller.getCaptureStream()).toBeNull();
  });
  it("releases a permission result arriving after AudioContext resume already failed", async () => {
    let resolve!: (stream: MediaStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>(ok => { resolve = ok; }));
    audioContext.resume.mockRejectedValueOnce(new Error("resume failed"));
    await expect(controller.startCapture()).rejects.toThrow("resume failed");
    resolve(fakeStream(track)); await Promise.resolve();
    expect(track.stop).toHaveBeenCalledOnce(); expect(controller.getCaptureStream()).toBeNull();
  });

  it("retires late permission results without disturbing a newer capture", async () => {
    const permission = deferred<MediaStream>();
    getUserMedia.mockReturnValueOnce(permission.promise);
    const stale = controller.startCapture().catch(error => error);
    controller.cancelPendingMedia();
    const replacement = new FakeAudioTrack(), replacementStream = fakeStream(replacement);
    getUserMedia.mockResolvedValueOnce(replacementStream);
    await controller.startCapture();
    permission.resolve(fakeStream(track));
    expect(await stale).toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(controller.getCaptureStream()).toBe(replacementStream);
    expect(audioContext.sources).toHaveLength(1);
  });

  it("stops an acquired microphone immediately when its context resume is still pending", async () => {
    const resume = deferred<void>();
    audioContext.resume.mockReturnValueOnce(resume.promise);
    const capture = controller.startCapture().catch(error => error);
    await Promise.resolve();
    controller.cancelPendingMedia();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(controller.getCaptureStream()).toBeNull();
    expect(audioContext.sources).toHaveLength(0);
    resume.resolve();
    expect(await capture).toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(audioContext.sources).toHaveLength(0);
  });

  it("rejects a concurrent capture start without acquiring a second microphone", async () => {
    const permission = deferred<MediaStream>();
    getUserMedia.mockReturnValueOnce(permission.promise);
    const first = controller.startCapture();
    await expect(controller.startCapture()).rejects.toThrow("already started");
    expect(getUserMedia).toHaveBeenCalledOnce();
    permission.resolve(fakeStream(track));
    await first;
  });

  it("records only non-content microphone settings diagnostics", async () => {
    await controller.startCapture();

    expect(controller.getMicrophoneSettings()).toEqual({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48_000,
    });
  });

  it("does not invent microphone settings the track omitted", async () => {
    track.getSettings.mockReturnValue({ echoCancellation: true });

    await controller.startCapture();

    expect(controller.getMicrophoneSettings()).toEqual({
      echoCancellation: true,
      noiseSuppression: undefined,
      autoGainControl: undefined,
      channelCount: undefined,
      sampleRate: undefined,
    });
  });

  it("closes Gate C without disabling the microphone track", async () => {
    await controller.startCapture();
    controller.setOutputAudible(true);
    expect(audioElement.muted).toBe(false);
    expect(track.enabled).toBe(true);

    controller.setOutputAudible(false);

    expect(audioElement.muted).toBe(true);
    expect(track.enabled).toBe(true);
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("disabling Gate A stops capture without releasing the track", async () => {
    await controller.startCapture();

    controller.setCaptureEnabled(false);

    expect(track.enabled).toBe(false);
    expect(track.stop).not.toHaveBeenCalled();
    expect(track.readyState).toBe("live");
  });

  it("stopCapture releases the microphone track", async () => {
    await controller.startCapture();

    controller.stopCapture();

    expect(track.stop).toHaveBeenCalledOnce();
    expect(track.readyState).toBe("ended");
  });

  it("mutes local output immediately", async () => {
    await controller.startCapture();
    controller.setOutputAudible(true);

    controller.setOutputAudible(false);

    expect(audioElement.muted).toBe(true);
    expect(audioElement.autoplay).toBe(true);
  });

  it("resumes AudioContext before getUserMedia resolves", async () => {
    let resolveGum: ((stream: MediaStream) => void) | undefined;
    getUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveGum = resolve;
        }),
    );

    const pending = controller.startCapture();
    expect(audioContext.resume).toHaveBeenCalled();
    expect(resolveGum).toBeDefined();

    resolveGum?.(fakeStream(track));
    await pending;
  });

  it("rejects and releases capture when getUserMedia returns an already-ended track", async () => {
    track.readyState = "ended";

    await expect(controller.startCapture()).rejects.toThrow(/microphone/i);

    expect(controller.getCaptureStream()).toBeNull();
    expect(track.removeEventListener).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("treats leaving interrupted for suspended as restore", async () => {
    const onAudioInterruption = vi.fn();
    const onAudioRestored = vi.fn();
    controller.onAudioInterruption = onAudioInterruption;
    controller.onAudioRestored = onAudioRestored;
    await controller.startCapture();
    const listener = audioContext.addEventListener.mock.calls.find(
      (call) => call[0] === "statechange",
    )?.[1] as (() => void) | undefined;
    if (listener === undefined) {
      throw new Error("AudioContext statechange listener was not installed");
    }

    (audioContext as { state: string }).state = "interrupted";
    listener();
    expect(onAudioInterruption).toHaveBeenCalledOnce();
    expect(onAudioRestored).not.toHaveBeenCalled();

    audioContext.state = "suspended";
    listener();
    expect(onAudioRestored).toHaveBeenCalledOnce();
  });

  it("reports a capture-ended failure without faking AudioContext restoration", async () => {
    const onAudioInterruption = vi.fn();
    const onAudioRestored = vi.fn();
    const onCaptureEnded = vi.fn();
    controller.onAudioInterruption = onAudioInterruption;
    controller.onAudioRestored = onAudioRestored;
    controller.onCaptureEnded = onCaptureEnded;
    await controller.startCapture();

    track.end();

    expect(onCaptureEnded).toHaveBeenCalledOnce();
    expect(onAudioInterruption).not.toHaveBeenCalled();
    expect(onAudioRestored).not.toHaveBeenCalled();
  });

  it("does not report capture-ended after stopCapture removed the track listener", async () => {
    const onCaptureEnded = vi.fn();
    controller.onCaptureEnded = onCaptureEnded;
    await controller.startCapture();
    const stoppedTrack = track;

    controller.stopCapture();
    stoppedTrack.end();

    expect(onCaptureEnded).not.toHaveBeenCalled();
  });

  it("resumes the analyser AudioContext from a user-gesture prime", async () => {
    await controller.startCapture();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));

    await controller.primeOutput();

    expect(audioContext.resume).toHaveBeenCalled();
    expect(audioElement.play).toHaveBeenCalledOnce();
  });

  it.each(["new stream", "same stream"])("recovers a decoder error when resuming with a %s", async mode => {
    const first = fakeStream(new FakeAudioTrack());
    controller.attachRemoteStream(first);
    let error: MediaError | null = { code: 3 } as MediaError;
    Object.defineProperty(audioElement, "error", { get: () => error, configurable: true });
    audioElement.load = vi.fn(() => { error = null; });
    audioElement.play = vi.fn(async () => { if (error) throw new DOMException("Decoder stopped", "NotSupportedError"); });
    const resumed = mode === "new stream" ? fakeStream(new FakeAudioTrack()) : first;
    if (mode === "new stream") controller.attachRemoteStream(resumed);
    await expect(controller.primeOutput()).resolves.toBeUndefined();
    expect(audioElement.error).toBeNull();
    expect(audioElement.srcObject).toBe(resumed);
    expect(audioElement.muted).toBe(true);
  });

  it("clones the capture stream for analysis so Live can consume the original", async () => {
    const original = fakeStream(track);
    const cloned = fakeStream(new FakeAudioTrack());
    vi.mocked(original.clone).mockReturnValue(cloned);
    getUserMedia.mockResolvedValue(original);

    await controller.startCapture();

    expect(controller.getCaptureStream()).toBe(original);
    expect(original.clone).toHaveBeenCalledOnce();
    expect(audioContext.sourceStreams[0]).toBe(cloned);
  });

  it("clones the remote stream for analysis and keeps the original on the audio element", async () => {
    await controller.startCapture();
    const original = fakeStream(new FakeAudioTrack());
    const cloned = fakeStream(new FakeAudioTrack());
    vi.mocked(original.clone).mockReturnValue(cloned);

    controller.attachRemoteStream(original);

    expect(audioElement.srcObject).toBe(original);
    expect(original.clone).toHaveBeenCalledOnce();
    expect(audioContext.sourceStreams[1]).toBe(cloned);
  });

  it("connects analysers only to their sources, never to destination", async () => {
    await controller.startCapture();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));

    expect(audioContext.analysers).toHaveLength(2);
    expect(audioContext.sources).toHaveLength(2);
    expect(audioContext.sources[0]?.connections).toEqual([audioContext.analysers[0]]);
    expect(audioContext.sources[1]?.connections).toEqual([audioContext.analysers[1]]);
    for (const analyser of audioContext.analysers) {
      expect(analyser.connections).toEqual([]);
    }
  });

  it("logs and rethrows getUserMedia failure", async () => {
    const error = new DOMException("Permission denied", "NotAllowedError");
    getUserMedia.mockRejectedValueOnce(error);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(controller.startCapture()).rejects.toBe(error);
    expect(logged).toHaveBeenCalled();
  });

  it("passes playback-active into the VAM estimator when Gate C is audible", async () => {
    vi.useFakeTimers();
    const pushRms = vi.spyOn(VoiceActivityEstimator.prototype, "pushRms");
    await controller.startCapture();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.setOutputAudible(true);
    audioContext.analysers[0]?.fill(0.01);
    audioContext.analysers[1]?.fill(0.08);

    nowMs = 50;
    await vi.advanceTimersByTimeAsync(50);

    expect(pushRms).toHaveBeenCalledWith(expect.any(Number), true, 50);
  });

  it("does not pass playback-active into VAM while Gate C is muted", async () => {
    vi.useFakeTimers();
    const pushRms = vi.spyOn(VoiceActivityEstimator.prototype, "pushRms");
    await controller.startCapture();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    audioContext.analysers[0]?.fill(0.01);
    audioContext.analysers[1]?.fill(0.08);

    nowMs = 50;
    await vi.advanceTimersByTimeAsync(50);

    expect(pushRms).toHaveBeenCalledWith(expect.any(Number), false, 50);
  });

  it("emits playback activity events from remote analyser energy", async () => {
    vi.useFakeTimers();
    const onPlaybackActivity = vi.fn();
    controller.onPlaybackActivity = onPlaybackActivity;
    await controller.startCapture();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    audioContext.analysers[1]?.fill(0.08);

    nowMs = 50;
    await vi.advanceTimersByTimeAsync(50);

    expect(onPlaybackActivity).toHaveBeenCalledWith({ active: true, atMs: 50 });
  });

  it.each(["end", "reconnect"])("starts a fresh playback activity edge after %s during active output", async boundary => {
    vi.useFakeTimers();
    const observed = vi.fn();
    controller.onPlaybackActivity = observed;
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    audioContext.analysers[0]!.fill(.08);
    nowMs = 50;
    await vi.advanceTimersByTimeAsync(50);
    expect(observed).toHaveBeenCalledExactlyOnceWith({ active: true, atMs: 50 });
    if (boundary === "end") {
      controller.detachRemoteStream();
      expect(vi.getTimerCount()).toBe(0);
    }
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(observed).toHaveBeenCalledOnce(); // Retirement must not emit into the previous session.
    audioContext.analysers[1]!.fill(.08);
    nowMs = 100;
    await vi.advanceTimersByTimeAsync(50);
    expect(observed).toHaveBeenCalledTimes(2);
    expect(observed).toHaveBeenLastCalledWith({ active: true, atMs: 100 });
  });

  it("emits VAM activity events from microphone analyser energy", async () => {
    vi.useFakeTimers();
    const onVoiceActivity = vi.fn();
    controller.onVoiceActivity = onVoiceActivity;
    await controller.startCapture();
    audioContext.analysers[0]?.fill(0.01);

    for (let i = 1; i <= 100; i++) {
      nowMs = i * 50;
      await vi.advanceTimersByTimeAsync(50);
    }

    audioContext.analysers[0]?.fill(0.08);
    nowMs = 5_050;
    await vi.advanceTimersByTimeAsync(50);
    nowMs = 5_100;
    await vi.advanceTimersByTimeAsync(50);

    expect(onVoiceActivity).toHaveBeenCalledWith({ active: true, atMs: 5_100 });
  });
});

describe("buffered audio output", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });
  function setup(options: { blockInputDuringPlayback?: boolean } = {}) {
    const context = new FakeAudioContext();
    const destinationStream = fakeStream(new FakeAudioTrack());
    const nodes: Array<FakeAudioNode & { port: { postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; onmessage: ((event: MessageEvent) => void) | null }; onprocessorerror: (() => void) | null }> = [];
    Object.assign(context, {
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaStreamDestination: () => ({ stream: destinationStream }),
    });
    const element = document.createElement("audio");
    element.srcObject = null;
    element.load = vi.fn(); element.play = vi.fn(async () => {}); element.pause = vi.fn();
    const controller = new AudioController({
      ...options,
      audioElement: element, createAudioContext: () => context as unknown as AudioContext,
      getUserMedia: async () => fakeStream(new FakeAudioTrack()),
      createPlaybackNode: () => {
        const node = Object.assign(new FakeAudioNode(), {
          port: { postMessage: vi.fn(), close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null },
          onprocessorerror: null as (() => void) | null,
        });
        nodes.push(node);
        return node as unknown as AudioWorkletNode;
      },
    });
    return { context, controller, element, nodes, destinationStream };
  }
  const requestIds = new WeakMap<object, number>();

  it.each(["cancel", "dispose"] as const)("does not prepare or revive output after pending resume is retired by %s", async boundary => {
    const { controller, context, element } = setup(), resume = deferred<void>();
    const addModule = vi.fn(async () => {});
    Object.assign(context, { audioWorklet: { addModule } });
    context.resume.mockReturnValueOnce(resume.promise);
    const prime = controller.primeOutput().catch(error => error);
    if (boundary === "dispose") controller.dispose(); else controller.cancelPendingMedia();
    resume.resolve();
    expect(await prime).toMatchObject({ name: "AbortError" });
    expect(addModule).not.toHaveBeenCalled();
    expect(element.play).not.toHaveBeenCalled();
    expect(context.addEventListener).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it.each([false, true])("keeps late worklet preparation from changing its replacement, rejection=%s", async rejection => {
    const { controller, context, nodes } = setup(), oldModule = deferred<void>(), nextModule = deferred<void>();
    const addModule = vi.fn().mockReturnValueOnce(oldModule.promise).mockReturnValueOnce(nextModule.promise);
    Object.assign(context, { audioWorklet: { addModule } });
    const stale = controller.primeOutput().catch(error => error);
    await Promise.resolve();
    expect(addModule).toHaveBeenCalledOnce();
    controller.cancelPendingMedia();
    const next = controller.primeOutput();
    await Promise.resolve();
    expect(addModule).toHaveBeenCalledTimes(2);
    if (rejection) oldModule.reject(new Error("retired worklet fetch")); else oldModule.resolve();
    expect(await stale).toMatchObject({ name: "AbortError" });
    const failed = vi.fn(); controller.onPlaybackBufferError = failed;
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(nodes).toHaveLength(0); // The old module cannot make the new pending operation ready.
    expect(failed).toHaveBeenCalledOnce();
    nextModule.resolve(); await next;
    await controller.primeOutput();
    expect(addModule).toHaveBeenCalledTimes(2); // The old rejection cannot clear the new preparation.
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(nodes).toHaveLength(1);
    controller.dispose();
  });

  it("does not play current output from a cancelled decoder startup", async () => {
    const { controller, element } = setup(), decoderPlay = deferred<void>();
    await controller.primeOutput(); controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(decoderPlay.promise);
    const stale = controller.playOutput().catch(error => error);
    controller.cancelPendingMedia();
    decoderPlay.resolve();
    expect(await stale).toMatchObject({ name: "AbortError" });
    expect(element.play).not.toHaveBeenCalled();
    await controller.playOutput();
    expect(element.play).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("does not report cancelled audible playback as ready after the next operation succeeds", async () => {
    const { controller, element } = setup(), audiblePlay = deferred<void>(), emit = vi.fn();
    await controller.primeOutput(); controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.diagnostics = { emit };
    vi.mocked(element.play).mockReturnValueOnce(audiblePlay.promise);
    const stale = controller.playOutput().catch(error => error);
    await Promise.resolve();
    expect(element.play).toHaveBeenCalledOnce();
    controller.cancelPendingMedia();
    await controller.playOutput();
    audiblePlay.resolve();
    expect(await stale).toMatchObject({ name: "AbortError" });
    expect(element.play).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls.filter(([, data]) => data.phase === "play_started")).toHaveLength(1);
    expect(element.pause).toHaveBeenCalledOnce(); // Only initial attachment, never the stale continuation.
    controller.dispose();
  });

  function sendReset(node: ReturnType<typeof setup>["nodes"][number]) {
    const generation = node.port.postMessage.mock.calls.filter(([m]) => m.generation !== undefined).at(-1)![0].generation;
    node.port.onmessage!({ data: { type: "reset", generation } } as MessageEvent);
  }
  function sendPlayback(node: ReturnType<typeof setup>["nodes"][number], value: boolean) {
    const requestId = (requestIds.get(node) ?? 0) + (value ? 1 : 0);
    requestIds.set(node, requestId);
    const generation = node.port.postMessage.mock.calls.filter(([m]) => m.generation !== undefined).at(-1)![0].generation;
    node.port.onmessage!({ data: { type: "playback", value, requestId, generation } } as MessageEvent);
  }
  it("keeps capture and voice detection live across playback but respects explicit mute", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup();
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      const analysis = context.sourceStreams[0]!.getAudioTracks()[0]!;
      const voice = vi.fn(); controller.onVoiceActivity = voice;
      const blocked = vi.fn(); controller.onPlaybackInputBlocked = blocked;
      await vi.advanceTimersByTimeAsync(100);
      sendPlayback(nodes[0]!, true);
      expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "playback", value: true }));
      expect(track.enabled).toBe(true);
      expect(analysis.enabled).toBe(true);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(150);
      expect(voice).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
      sendPlayback(nodes[0]!, false);
      expect(track.enabled).toBe(true);
      expect(controller.playbackInputState).toBe("idle");
      expect(blocked).not.toHaveBeenCalled();
      controller.setCaptureEnabled(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 1);
      expect(track.enabled).toBe(false);
      expect(analysis.enabled).toBe(false);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("splits microphone levels at both playback-input gate transitions", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true }), emit = vi.fn();
    controller.diagnostics = { emit };
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      await vi.advanceTimersByTimeAsync(100);
      sendPlayback(nodes[0]!, true);
      await vi.advanceTimersByTimeAsync(100);
      sendPlayback(nodes[0]!, false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs);
      await vi.advanceTimersByTimeAsync(100);
      controller.setCaptureEnabled(false);
      const levels = emit.mock.calls.filter(([type]) => type === "audio.level").map(([, data]) => data);
      expect(levels.map(data => data.blocked)).toEqual([false, true, false]);
      expect(levels[0]!.toMs).toBeLessThanOrEqual(levels[1]!.fromMs);
      expect(levels[1]!.toMs).toBeLessThanOrEqual(levels[2]!.fromMs);
      expect(context.state).toBe("running");
    } finally { controller.dispose(); }
  });
  it.each([0, 250, 299])("does not transmit the tail of speech starting %s ms into microphone release", async startMs => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      const observed = vi.fn(); controller.onVoiceActivity = observed;
      sendPlayback(nodes[0]!, true); sendPlayback(nodes[0]!, false);
      await vi.advanceTimersByTimeAsync(startMs);
      context.analysers[0]!.fill(.08); // The beginning (e.g. "No") is already gated.
      await vi.advanceTimersByTimeAsync(1500);
      expect(track.enabled).toBe(false);
      expect(controller.playbackInputState).toBe("waiting");
      expect(observed).not.toHaveBeenCalled();
      context.analysers[0]!.fill(0);
      await vi.advanceTimersByTimeAsync(600); // Real ES recording pauses ~550 ms between its sentences.
      expect(track.enabled).toBe(false);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(500);
      expect(track.enabled).toBe(false);
      context.analysers[0]!.fill(0);
      await vi.advanceTimersByTimeAsync(800);
      expect(track.enabled).toBe(true);
      expect(controller.playbackInputState).toBe("repeat");
      expect(observed).not.toHaveBeenCalled();
      context.analysers[0]!.fill(.08); // Entire repeated utterance is admitted from its onset.
      expect(track.enabled).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
      expect(controller.playbackInputState).toBe("idle");
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("uses the learned ambient level when checking whether microphone release is quiet", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      context.analysers[0]!.fill(.02);
      await vi.advanceTimersByTimeAsync(10_000);
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      sendPlayback(nodes[0]!, true); sendPlayback(nodes[0]!, false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs);
      expect(controller.playbackInputState).toBe("idle");
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(true);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("can adapt to a changed quiet background during release instead of waiting forever", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      sendPlayback(nodes[0]!, true); sendPlayback(nodes[0]!, false);
      context.analysers[0]!.fill(.02);
      await vi.advanceTimersByTimeAsync(3000);
      expect(controller.playbackInputBlocked).toBe(false);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(true);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it.each(["playback", "suspend", "stop", "dispose"])("keeps release polling safe across %s while waiting for speech to end", async boundary => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      sendPlayback(nodes[0]!, true); sendPlayback(nodes[0]!, false);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(500);
      expect(controller.playbackInputState).toBe("waiting");
      if (boundary === "playback") sendPlayback(nodes[0]!, true);
      if (boundary === "suspend") { controller.setCaptureEnabled(false); controller.setOutputAudible(false); }
      if (boundary === "stop") controller.stopCapture();
      if (boundary === "dispose") controller.dispose();
      context.analysers[0]!.fill(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(track.enabled && track.readyState === "live").toBe(false);
      if (boundary === "playback") {
        expect(controller.playbackInputState).toBe("playing");
        sendPlayback(nodes[0]!, false);
        await vi.advanceTimersByTimeAsync(800);
        expect(controller.playbackInputState).toBe("repeat");
        expect(track.enabled).toBe(true);
      }
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("closes microphone and analysis before permitting PCM, ignores speech, then restores capture after the echo tail", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      const analysis = context.sourceStreams[0]!.getAudioTracks()[0]!;
      const observed = vi.fn(); controller.onVoiceActivity = observed;
      const inputStates: string[] = [];
      controller.onPlaybackInputBlocked = () => inputStates.push(controller.playbackInputState);
      const send = (value: boolean) => sendPlayback(nodes[0]!, value);
      nodes[0]!.port.postMessage.mockImplementation((message: { type: string }) => {
        if (message.type === "playback") {
          expect(track.enabled).toBe(false); expect(analysis.enabled).toBe(false);
        }
      });
      send(true);
      expect(nodes[0]!.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "playback", value: true }));
      expect(controller.playbackInputBlocked).toBe(true);
      expect(inputStates).toEqual(["playing"]);
      context.analysers[0]!.fill(.8);
      controller.setCaptureEnabled(true); // Other lifecycle callers cannot bypass playback protection.
      await vi.advanceTimersByTimeAsync(1000);
      expect(track.enabled).toBe(false); expect(observed).not.toHaveBeenCalled();
      context.analysers[0]!.fill(0);
      send(false);
      expect(inputStates).toEqual(["playing", "tail"]);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs - 1);
      expect(track.enabled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(track.enabled).toBe(true); expect(analysis.enabled).toBe(true);
      expect(controller.playbackInputBlocked).toBe(false);
      expect(inputStates).toEqual(["playing", "tail", "idle"]);
      context.analysers[0]!.fill(.8);
      await vi.advanceTimersByTimeAsync(150);
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("waits for the full source-idle edge before granting playback, even with delayed sampling", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const observed = vi.fn();
      controller.onVoiceActivity = event => {
        observed(event);
        expect(controller.playbackInputBlocked).toBe(false);
      };
      context.analysers[0]!.fill(.01);
      await vi.advanceTimersByTimeAsync(50);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(100);
      context.analysers[0]!.fill(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(observed.mock.calls).toEqual([[{ active: true, atMs: 150 }]]);
      expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith({ type: "speaking", value: true });
      // Worklet time advances independently while main-thread sampling is delayed.
      vi.setSystemTime(950);
      sendPlayback(nodes[0]!, true);
      expect(controller.playbackInputBlocked).toBe(false);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(observed.mock.calls).toEqual([[{ active: true, atMs: 150 }], [{ active: false, atMs: 1000 }]]);
      sendPlayback(nodes[0]!, true);
      expect(controller.playbackInputBlocked).toBe(true);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(false);
      expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "playback", value: true }));
      sendPlayback(nodes[0]!, false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 150);
      expect(controller.playbackInputBlocked).toBe(false);
      expect(observed).toHaveBeenCalledTimes(2);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(150);
      expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ active: true }));
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it.each([0, 1])("rechecks a resumed voice before permitting PCM with %s sampled onset frames", async frames => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      context.analysers[0]!.fill(.001);
      await vi.advanceTimersByTimeAsync(100);
      context.analysers[0]!.fill(.08);
      await vi.advanceTimersByTimeAsync(frames * 50);
      const voice = vi.fn(); controller.onVoiceActivity = voice;
      sendPlayback(nodes[0]!, true);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(true);
      expect(context.sourceStreams[0]!.getAudioTracks()[0]!.enabled).toBe(true);
      expect(nodes[0]!.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: "playback", value: false }));
      await vi.advanceTimersByTimeAsync(150);
      expect(voice).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
      context.analysers[0]!.fill(0);
      await vi.advanceTimersByTimeAsync(800);
      sendPlayback(nodes[0]!, true);
      expect(controller.playbackInputBlocked).toBe(true);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("reports resumed playback during the echo tail without reopening the microphone", async () => {
    vi.useFakeTimers();
    const { controller, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const states: string[] = [];
      controller.onPlaybackInputBlocked = () => states.push(controller.playbackInputState);
      const send = (value: boolean) => sendPlayback(nodes[0]!, value);
      send(true); send(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs - 1);
      send(true);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs);
      expect(states).toEqual(["playing", "tail", "playing"]);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(false);
      send(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs);
      expect(states).toEqual(["playing", "tail", "playing", "tail", "idle"]);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it.each(["active", "echo-tail"])("waits for cancellation confirmation and the echo tail before reopening after %s playback", async phase => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      const analysis = context.sourceStreams[0]!.getAudioTracks()[0]!;
      const send = (value: boolean) => sendPlayback(nodes[0]!, value);
      send(true);
      if (phase === "echo-tail") send(false);
      controller.setCaptureEnabled(false); controller.setOutputAudible(false);
      expect(track.enabled).toBe(false); expect(analysis.enabled).toBe(false);
      controller.setCaptureEnabled(true); controller.setOutputAudible(true);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 1);
      expect(track.enabled).toBe(false); expect(analysis.enabled).toBe(false);
      expect(controller.audioElement.muted).toBe(true);
      sendReset(nodes[0]!);
      expect(controller.audioElement.muted).toBe(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs - 1);
      expect(track.enabled).toBe(false); expect(analysis.enabled).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(track.enabled).toBe(true); expect(analysis.enabled).toBe(true);
      expect(controller.playbackInputBlocked).toBe(false);
      send(true);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 1);
      expect(track.enabled).toBe(false); expect(analysis.enabled).toBe(false);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it.each(["suspend", "stop", "replace", "dispose"])("never lets an old playback timer reopen capture after %s", async boundary => {
    vi.useFakeTimers();
    const { controller, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const track = controller.getCaptureStream()!.getAudioTracks()[0]!;
      const stale = nodes[0]!.port.onmessage!;
      sendPlayback(nodes[0]!, true);
      sendPlayback(nodes[0]!, false);
      const staleRelease = { ...nodes[0]!.port.postMessage.mock.calls.filter(([m]) => m.type === "playback").at(-1)![0], value: false };
      if (boundary === "suspend") { controller.setCaptureEnabled(false); controller.setOutputAudible(false); }
      if (boundary === "stop") controller.stopCapture();
      if (boundary === "dispose") controller.dispose();
      if (boundary === "replace") {
        controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
        sendPlayback(nodes[1]!, true);
        stale({ data: staleRelease } as MessageEvent);
      }
      await vi.advanceTimersByTimeAsync(1500);
      expect(track.enabled && track.readyState === "live").toBe(false);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("cancels reopening when another output chunk starts during the echo tail", async () => {
    vi.useFakeTimers();
    const { controller, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const send = (value: boolean) => sendPlayback(nodes[0]!, value);
      send(true); send(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs - 1);
      send(true);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 1);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(false);
      send(false);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs);
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(true);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it.each(["request", "generation"])("ignores a stale release from an earlier %s", async staleKind => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      sendPlayback(nodes[0]!, true);
      const firstAck = nodes[0]!.port.postMessage.mock.calls.filter(([m]) => m.type === "playback").at(-1)![0];
      if (staleKind === "generation") {
        controller.setCaptureEnabled(false); controller.setOutputAudible(false);
        controller.setCaptureEnabled(true); controller.setOutputAudible(true);
        sendReset(nodes[0]!);
      } else sendPlayback(nodes[0]!, false);
      sendPlayback(nodes[0]!, true);
      nodes[0]!.port.onmessage!({ data: { ...firstAck, value: false } } as MessageEvent);
      await vi.advanceTimersByTimeAsync(runtime.playbackEchoTailMs + 1);
      expect(controller.playbackInputState).toBe("playing");
      expect(controller.getCaptureStream()!.getAudioTracks()[0]!.enabled).toBe(false);
      expect(context.sourceStreams[0]!.getAudioTracks()[0]!.enabled).toBe(false);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("never permits queued PCM when closing the microphone fails", async () => {
    const { controller, nodes, element } = setup({ blockInputDuringPlayback: true });
    try {
      await controller.primeOutput(); await controller.startCapture();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      const failed = vi.fn(); controller.onPlaybackBufferError = failed;
      Object.defineProperty(controller.getCaptureStream()!.getAudioTracks()[0]!, "enabled", {
        configurable: true, get: () => true,
        set: value => { if (!value) throw new Error("Microphone closure failed"); },
      });
      sendPlayback(nodes[0]!, true);
      expect(nodes[0]!.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "playback", value: true }));
      expect(element.muted).toBe(true); expect(failed).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });
  it("awaits original decoder playback before declaring processed playback ready", async () => {
    const { controller, element } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    let ready!: () => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
    const playback = controller.playOutput();
    expect(element.play).not.toHaveBeenCalled();
    ready();
    await playback;
    expect(element.play).toHaveBeenCalledOnce();
    controller.dispose();
  });
  it.each([false, true])("keeps pending audible playback on the initiating stream, failure=%s", async failure => {
    const { controller, element } = setup(), first = vi.fn(), replacement = vi.fn();
    try {
      await controller.primeOutput(); controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      controller.diagnostics = { emit: first };
      let resolve!: () => void, reject!: (error: Error) => void;
      vi.mocked(element.play).mockImplementationOnce(() => new Promise<void>((ok, fail) => { resolve = ok; reject = fail; }));
      const playing = controller.playOutput();
      await vi.waitFor(() => expect(element.play).toHaveBeenCalledOnce());
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.diagnostics = { emit: replacement };
      if (failure) { reject(new Error("old playback failed")); await expect(playing).rejects.toThrow("old playback failed"); }
      else { resolve(); await playing; }
      expect(replacement).not.toHaveBeenCalled();
      if (failure) expect(first).toHaveBeenCalledWith("audio.state", { phase: "play_failed" }, undefined);
      else expect(first.mock.calls.some(([, data]) => data.phase === "play_started")).toBe(false);
    } finally { controller.dispose(); }
  });
  it("does not play a replacement stream from a retired decoder's pending startup", async () => {
    const { controller, element } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    let ready!: () => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
    const stalePlayback = controller.playOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    ready(); await stalePlayback;
    expect(element.play).not.toHaveBeenCalled();
    await controller.playOutput();
    expect(element.play).toHaveBeenCalledOnce();
    controller.dispose();
  });
  it("forwards hidden decoder errors and removes retired decoder handlers", async () => {
    const { controller } = setup(), first = vi.fn(), replacementDiagnostics = vi.fn();
    try {
      await controller.primeOutput();
      controller.diagnostics = { emit: first };
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      await controller.playOutput();
      const decoder = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLAudioElement;
      const observed = vi.fn();
      controller.onPlaybackDecoderError = observed;
      const error = { code: 3 } as MediaError;
      Object.defineProperty(decoder, "error", { configurable: true, value: error });
      decoder.dispatchEvent(new Event("error"));
      expect(observed).toHaveBeenCalledExactlyOnceWith(error);
      const stale = decoder.onerror!;
      controller.diagnostics = { emit: replacementDiagnostics };
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      expect(decoder.onerror).toBeNull();
      decoder.dispatchEvent(new Event("error"));
      stale.call(decoder, new Event("error"));
      expect(observed).toHaveBeenCalledOnce();
      expect(first.mock.calls.filter(([, data]) => data.phase === "decoder_error")).toHaveLength(2);
      expect(replacementDiagnostics.mock.calls.some(([, data]) => data.phase === "decoder_error")).toBe(false);
      await controller.playOutput();
      const replacement = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[1] as HTMLAudioElement;
      Object.defineProperty(replacement, "error", { configurable: true, value: error });
      replacement.dispatchEvent(new Event("error"));
      expect(observed).toHaveBeenCalledTimes(2);
      controller.detachRemoteStream();
      expect(replacement.onerror).toBeNull();
    } finally { controller.dispose(); }
  });
  it("rejects decoder startup failure before audible playback starts", async () => {
    const { controller, element } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("Decoder refused"));
    await expect(controller.playOutput()).rejects.toThrow("Decoder refused");
    expect(element.play).not.toHaveBeenCalled();
    controller.dispose();
  });
  it("detaches terminal media, stops sampling and never primes a stale decoder in the next conversation", async () => {
    vi.useFakeTimers();
    const { controller, element, context, nodes, destinationStream } = setup();
    try {
      await controller.primeOutput();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      await controller.primeOutput();
      const decoder = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLMediaElement;
      controller.detachRemoteStream();
      expect(decoder.srcObject).toBeNull();
      expect(element.srcObject).toBeNull();
      expect(context.sources[0]!.connections).toEqual([]);
      expect(destinationStream.getAudioTracks()[0]!.readyState).toBe("ended");
      expect(nodes[0]!.port.postMessage).toHaveBeenCalledWith({ type: "dispose" });
      expect(nodes[0]!.port.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await controller.primeOutput();
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
      expect(element.play).toHaveBeenCalledOnce();
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("terminates a retired worklet on stream replacement", async () => {
    const { controller, nodes } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(nodes[0]!.port.postMessage).toHaveBeenCalledWith({ type: "dispose" });
    expect(nodes[0]!.port.close).toHaveBeenCalledOnce();
    expect(nodes[1]!.port.close).not.toHaveBeenCalled();
    controller.dispose();
  });
  it("buffers received PCM by default through the primed element and analyses played audio", async () => {
    const { controller, element, context, nodes, destinationStream } = setup();
    await controller.primeOutput();
    const remote = fakeStream(new FakeAudioTrack());
    controller.attachRemoteStream(remote);
    expect(element.srcObject).toBe(destinationStream);
    expect(context.sources[0]?.connections).toContain(context.analysers[0]);
    expect(nodes[0]?.connections).toContain(context.analysers[1]);
    controller.setOutputAudible(true);
    expect(element.muted).toBe(false);
    expect(nodes[0]?.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "enabled", value: true }));
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(nodes[1]?.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "enabled", value: true }));
    controller.dispose();
  });
  it("retries a transient worklet load failure when priming the next conversation", async () => {
    const { controller, context, element, nodes, destinationStream } = setup();
    const addModule = vi.fn().mockRejectedValueOnce(new Error("Transient module fetch failure")).mockResolvedValue(undefined);
    Object.assign(context, { audioWorklet: { addModule } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failed = vi.fn(); controller.onPlaybackBufferError = failed;
      await controller.primeOutput();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      expect(element.muted).toBe(true); expect(element.srcObject).toBeNull();
      expect(failed).toHaveBeenCalledOnce();
      controller.detachRemoteStream();
      await controller.primeOutput();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack())); controller.setOutputAudible(true);
      expect(element.srcObject).toBe(destinationStream); expect(element.muted).toBe(false);
      expect(nodes).toHaveLength(1); expect(failed).toHaveBeenCalledOnce();
      expect(addModule).toHaveBeenCalledTimes(2);
    } finally { controller.dispose(); }
  });
  it("fails closed when buffering is unavailable instead of playing directly", async () => {
    const { controller, context, element } = setup();
    Object.assign(context, { audioWorklet: undefined });
    await controller.primeOutput();
    const failed = vi.fn();
    controller.onPlaybackBufferError = failed;
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(failed).toHaveBeenCalledOnce();
    expect(element.muted).toBe(true);
    expect(element.srcObject).toBeNull();
    controller.dispose();
  });
  it("keeps the original WebRTC decoder silent and releases it on replacement and disposal", async () => {
    const { controller, element } = setup();
    await controller.primeOutput();
    const remoteTrack = new FakeAudioTrack();
    const remote = fakeStream(remoteTrack);
    controller.attachRemoteStream(remote);
    await controller.primeOutput();
    const decoder = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[0] as HTMLMediaElement;
    expect(decoder).not.toBe(element);
    expect(decoder.srcObject).toBe(remote);
    expect(decoder.muted).toBe(true);
    expect(decoder.volume).toBe(0);
    controller.setOutputAudible(true);
    controller.setNonInterrupting(true);
    controller.setNonInterrupting(false);
    expect(decoder.muted).toBe(true);
    controller.setOutputAudible(false);
    expect(decoder.srcObject).toBe(remote); // still decode for lifecycle draining
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    expect(decoder.srcObject).toBeNull();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
    expect(remoteTrack.stop).not.toHaveBeenCalled();
    await controller.primeOutput();
    const replacement = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts[1] as HTMLMediaElement;
    controller.dispose();
    expect(replacement.srcObject).toBeNull();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);
  });
  it("clears the queue on gate closure and ignores a retired stream's messages", async () => {
    const { controller, nodes } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.setOutputAudible(true);
    const stale = nodes[0]!.port.onmessage!;
    stale({ data: { type: "pending", value: true, generation: 1 } } as MessageEvent);
    expect(controller.hasPendingPlayback).toBe(true);
    controller.setOutputAudible(false);
    expect(controller.hasPendingPlayback).toBe(false);
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    stale({ data: { type: "pending", value: true, generation: 1 } } as MessageEvent);
    expect(controller.hasPendingPlayback).toBe(false);
    controller.dispose();
  });
  it("ignores obsolete or unversioned pending observations and intentional mute", async () => {
    const { controller, nodes, element } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.setOutputAudible(true);
    const deliver = (value: boolean, generation?: number) =>
      nodes[0]!.port.onmessage!({ data: { type: "pending", value, generation } } as MessageEvent);
    controller.setOutputAudible(false); controller.setOutputAudible(true);
    nodes[0]!.port.onmessage!({ data: { type: "reset", generation: 2 } } as MessageEvent);
    expect(element.muted).toBe(false);
    deliver(true, 1); deliver(true);
    expect(controller.hasPendingPlayback).toBe(false);
    deliver(true, 2);
    expect(controller.hasPendingPlayback).toBe(true);
    deliver(false, 1); deliver(false);
    expect(controller.hasPendingPlayback).toBe(true);
    controller.setOutputAudible(false);
    deliver(true, 3);
    expect(controller.hasPendingPlayback).toBe(false);
    expect(element.muted).toBe(true);
    controller.dispose();
  });
  it("observes incoming audio while muted and played audio after reopening", async () => {
    vi.useFakeTimers();
    const { controller, context, nodes } = setup();
    try {
      await controller.primeOutput();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      const observed = vi.fn();
      controller.onPlaybackActivity = observed;
      context.analysers[0]!.fill(.2); // incoming provider audio
      context.analysers[1]!.fill(0); // held/cleared output
      await vi.advanceTimersByTimeAsync(100);
      expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ active: true }));
      controller.setOutputAudible(true);
      await vi.advanceTimersByTimeAsync(600);
      nodes[0]!.port.onmessage!({ data: { type: "turn", value: false } } as MessageEvent);
      expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });
  it("forwards queued playback ownership and ignores muted or retired owner messages", async () => {
    const { controller, nodes } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    const activity = vi.fn();
    controller.onPlaybackActivity = activity;
    controller.setOutputAudible(true);
    controller.setPlaybackTurn("A");
    expect(nodes[0]!.port.postMessage).toHaveBeenCalledWith({ type: "turn", turnId: "A" });
    const stale = nodes[0]!.port.onmessage!;
    stale({ data: { type: "turn", turnId: "A", value: true } } as MessageEvent);
    stale({ data: { type: "turn", turnId: "B", value: true } } as MessageEvent);
    stale({ data: { type: "turn", turnId: "B", value: false } } as MessageEvent);
    expect(activity.mock.calls.map(([event]) => [event.turnId, event.active, event.owned])).toEqual([
      ["A", true, true], ["B", true, true], ["B", false, true],
    ]);
    controller.setOutputAudible(false);
    stale({ data: { type: "turn", turnId: "discarded", value: true } } as MessageEvent);
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.setOutputAudible(true);
    stale({ data: { type: "turn", turnId: "retired", value: true } } as MessageEvent);
    expect(activity).toHaveBeenCalledTimes(4); // Gate closure explicitly retires played activity.
    expect(activity).toHaveBeenLastCalledWith(expect.objectContaining({ active: false, retired: true }));
    controller.dispose();
  });
  it("reports raw audio samples independently of held playback and only from a running context", async () => {
    vi.useFakeTimers();
    const { controller, context } = setup();
    try {
      await controller.primeOutput();
      controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
      controller.setOutputAudible(true);
      controller.setNonInterrupting(true);
      const raw = vi.fn(), played = vi.fn();
      controller.onRemoteAudioSample = raw;
      controller.onPlaybackActivity = played;
      context.analysers[0]!.fill(.2);
      context.analysers[1]!.fill(0);
      await vi.advanceTimersByTimeAsync(50);
      expect(controller.rawPlaybackActive).toBe(true);
      expect(raw).toHaveBeenLastCalledWith(expect.objectContaining({ active: true }));
      expect(played).not.toHaveBeenCalled();
      controller.setOutputAudible(false);
      context.analysers[0]!.fill(0);
      context.state = "suspended";
      raw.mockClear();
      await vi.advanceTimersByTimeAsync(600);
      expect(raw).not.toHaveBeenCalled();
      expect(controller.rawPlaybackActive).toBe(true);
      await controller.primeOutput();
      await vi.advanceTimersByTimeAsync(100);
      expect(controller.rawPlaybackActive).toBe(false);
      expect(raw).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
      expect(raw).toHaveBeenCalledTimes(2); // Fresh idle is reported even without another activity edge.
      controller.detachRemoteStream();
      expect(controller.rawPlaybackActive).toBeUndefined();
    } finally { controller.dispose(); vi.useRealTimers(); }
  });
  it("fails closed when the worklet fails instead of switching to overlapping speech", async () => {
    const { controller, nodes, element } = setup();
    await controller.primeOutput();
    controller.attachRemoteStream(fakeStream(new FakeAudioTrack()));
    controller.setOutputAudible(true);
    const failed = vi.fn(); controller.onPlaybackBufferError = failed;
    nodes[0]!.onprocessorerror!();
    expect(element.muted).toBe(true);
    expect(failed).toHaveBeenCalledOnce();
    controller.dispose();
  });
});
