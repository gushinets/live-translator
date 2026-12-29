import playbackWorkletUrl from "./BufferedPlaybackProcessor.ts?worker&url";
import { observe, type DiagnosticSink } from "../diagnostics/observe";
import { PlaybackActivityDetector } from "./PlaybackActivityDetector";
import { VoiceActivityEstimator, VAM_EXIT_QUIET_MS, VAM_SAMPLE_INTERVAL_MS } from "./VoiceActivityEstimator";
import { runtime } from "../config/runtime";
import {
  VoiceActivityMonitor,
  type AudioActivityEvent,
} from "./VoiceActivityMonitor";

/** `owned` events identify the PCM currently leaving the queue, including an unknown owner. */
export type PlaybackActivityEvent = AudioActivityEvent & { owned?: boolean; turnId?: string; retired?: boolean };
export type PlaybackInputState = "idle" | "playing" | "tail" | "waiting" | "repeat";

export interface MicrophoneSettingsDiagnostics {
  echoCancellation: boolean | undefined;
  noiseSuppression: boolean | undefined;
  autoGainControl: boolean | undefined;
  channelCount: number | undefined;
  sampleRate: number | undefined;
}

export interface AudioControllerOptions {
  /** Opt into microphone isolation for the duration of buffered playback and its echo tail. */
  blockInputDuringPlayback?: boolean;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  audioElement?: HTMLAudioElement;
  createAudioContext?: () => AudioContext;
  nowMs?: () => number;
  createPlaybackNode?: (context: AudioContext) => AudioWorkletNode;
}

function rmsFromAnalyser(analyser: AnalyserNode): number {
  const samples = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(samples);
  if (samples.length === 0) {
    throw new Error("Analyser time-domain buffer is empty");
  }
  let sumSquares = 0;
  for (const sample of samples) {
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples.length);
}

function cloneStream(stream: MediaStream): MediaStream {
  if (typeof stream.clone !== "function") {
    throw new Error("MediaStream.clone is required for analyser isolation");
  }
  return stream.clone();
}

function stopTracks(stream: MediaStream | null): void {
  if (stream === null) {
    return;
  }
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function readMicrophoneSettings(track: MediaStreamTrack): MicrophoneSettingsDiagnostics {
  const settings = track.getSettings();
  return {
    echoCancellation: settings.echoCancellation,
    noiseSuppression: settings.noiseSuppression,
    autoGainControl: settings.autoGainControl,
    channelCount: settings.channelCount,
    sampleRate: settings.sampleRate,
  };
}

/**
 * Owns microphone capture (Gate A), the HTMLAudioElement playback gate (Gate C),
 * local PCM buffering, source/playback analysers, and user-gesture output priming.
 * Does not mute Live model input (Gate B).
 */
export class AudioController {
  private diagnosticSink: DiagnosticSink | undefined;
  get diagnostics(): DiagnosticSink | undefined { return this.diagnosticSink; }
  set diagnostics(sink: DiagnosticSink | undefined) {
    if (sink === this.diagnosticSink) return;
    this.flushLevelSummary();
    this.diagnosticSink = sink;
  }
  get diagnosticContextState(): AudioContextState | "interrupted" | null { return this.audioContext?.state ?? null; }
  private levelSummary: { fromMs: number; toMs: number; samples: number; sum: number; minRms: number; maxRms: number } | undefined;
  onSourceSample: ((event: AudioActivityEvent & { reset?: boolean }) => void) | null = null;
  onVoiceActivity: ((event: AudioActivityEvent) => void) | null = null;
  onPlaybackActivity: ((event: PlaybackActivityEvent) => void) | null = null;
  onPcmReceived: ((atMs: number) => void) | null = null;
  onPlaybackInputBlocked: (() => void) | null = null;
  onRemoteAudioSample: ((event: AudioActivityEvent) => void) | null = null;
  onAudioInterruption: (() => void) | null = null;
  onAudioRestored: (() => void) | null = null;
  onCaptureEnded: (() => void) | null = null;
  onPlaybackBufferError: (() => void) | null = null;
  onPlaybackDecoderError: ((error: MediaError) => void) | null = null;

  readonly audioElement: HTMLAudioElement;

  private readonly getUserMedia: (
    constraints: MediaStreamConstraints,
  ) => Promise<MediaStream>;
  private readonly createAudioContext: () => AudioContext;
  private readonly nowMs: () => number;
  private readonly blockInputDuringPlayback: boolean;
  private readonly voiceActivityMonitor = new VoiceActivityMonitor();
  private readonly inputReopenEstimator = new VoiceActivityEstimator();
  private readonly playbackDetector = new PlaybackActivityDetector();
  private readonly rawPlaybackDetector = new PlaybackActivityDetector();

  private audioContext: AudioContext | null = null;
  private mediaGeneration = 0;
  private pendingCaptureCleanup: (() => void) | null = null;
  private captureStream: MediaStream | null = null;
  private captureTrack: MediaStreamTrack | null = null;
  private microphoneSettings: MicrophoneSettingsDiagnostics | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micAnalysisStream: MediaStream | null = null;
  private remoteSource: MediaStreamAudioSourceNode | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private playedAnalyser: AnalyserNode | null = null;
  private remoteAnalysisStream: MediaStream | null = null;
  private sampleTimer: number | null = null;
  private readonly createPlaybackNode: (context: AudioContext) => AudioWorkletNode;
  private workletPreparation: Promise<void> | null = null;
  private workletReady = false;
  private playbackNode: AudioWorkletNode | null = null;
  private playbackDestination: MediaStreamAudioDestinationNode | null = null;
  private remoteDecoder: HTMLAudioElement | null = null;
  private queuedPlayback = false;
  private nonInterrupting = true;
  private sourceSpeaking = false;
  private lastSourceSpeaking: boolean | null = null;
  private captureEnabled = false;
  private inputBlocked = false;
  private playbackReleaseTimer: number | null = null;
  private lastBlockedSpeechAtMs = 0;
  private inputRepeatNeeded = false;
  private playbackGeneration = 0;
  private playbackRequestId: number | null = null;
  private playbackResetPending = false;
  private outputAudible = false;
  get playbackInputBlocked(): boolean { return this.inputBlocked; }
  get playbackInputState(): PlaybackInputState {
    if (!this.inputBlocked) return this.inputRepeatNeeded ? "repeat" : "idle";
    return this.playbackReleaseTimer === null ? "playing" : this.inputRepeatNeeded ? "waiting" : "tail";
  }
  get bufferedPlaybackEnabled(): boolean { return this.nonInterrupting && this.playbackNode !== null; }
  get hasPendingPlayback(): boolean { return this.queuedPlayback; }
  get rawPlaybackActive(): boolean | undefined {
    return this.remoteAnalyser === null ? undefined : this.rawPlaybackDetector.active;
  }


  constructor(options: AudioControllerOptions = {}) {
    this.blockInputDuringPlayback = options.blockInputDuringPlayback ?? false;
    this.getUserMedia =
      options.getUserMedia ??
      ((constraints) => navigator.mediaDevices.getUserMedia(constraints));
    this.audioElement = options.audioElement ?? document.createElement("audio");
    this.audioElement.autoplay = true;
    this.audioElement.muted = true;
    this.createAudioContext =
      options.createAudioContext ?? (() => new AudioContext());
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.createPlaybackNode = options.createPlaybackNode ?? (context =>
      new AudioWorkletNode(context, "buffered-playback", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
        channelCount: 1, channelCountMode: "explicit",
      }));


    this.voiceActivityMonitor.onActivity = (event) => {
      this.onVoiceActivity?.(event);
    };
    this.voiceActivityMonitor.onSample = event => {
      if (event.active && this.inputRepeatNeeded) {
        this.inputRepeatNeeded = false;
        this.onPlaybackInputBlocked?.();
      }
      // Playback must wait through the same sentence-pause grace as source bookkeeping.
      this.sourceSpeaking = this.voiceActivityMonitor.active;
      this.sendSourceActivity();
      this.onSourceSample?.({ active: event.active, atMs: performance.now() });
    };
    this.playbackDetector.onActivity = (event) => {
      observe(this.diagnostics, "audio.state", { phase: "playback_activity", active: event.active });
      // The worklet reports played activity and FIFO ownership, including phrases shorter than a sampler tick.
      if (this.playbackNode && !this.audioElement.muted) return;
      this.onPlaybackActivity?.(event);
    };
    this.installE2eAudioHooks();
  }

  /**
   * Playwright-only: when the e2e init script sets `__LIVE_TRANSLATOR_E2E`,
   * expose direct VAM/playback edges so tests do not drive real RMS.
   */
  private installE2eAudioHooks(): void {
    const e2eWindow = window as Window & {
      __LIVE_TRANSLATOR_E2E?: boolean;
      __liveTranslatorTestAudio?: {
        emitVoiceActivity(active: boolean, atMs: number): void;
        emitPlaybackActivity(active: boolean, atMs: number): void;
        isOutputMuted(): boolean;
      };
    };
    if (e2eWindow.__LIVE_TRANSLATOR_E2E !== true) {
      return;
    }
    e2eWindow.__liveTranslatorTestAudio = {
      emitVoiceActivity: (active, atMs) => {
        this.onVoiceActivity?.({ active, atMs });
      },
      emitPlaybackActivity: (active, atMs) => {
        this.onPlaybackActivity?.({ active, atMs });
      },
      isOutputMuted: () => this.audioElement.muted,
    };
  }

  getMicrophoneSettings(): MicrophoneSettingsDiagnostics | null {
    if (this.microphoneSettings === null) {
      return null;
    }
    return { ...this.microphoneSettings };
  }

  get meteringMediaReady(): boolean { return this.audioContext?.state === "running" && this.captureTrack?.readyState === "live"; }
  private notifyMeteringBoundary(): void {
    try { this.onSourceSample?.({ active: false, atMs: performance.now(), reset: true }); }
    catch { console.error("Audio metadata boundary observer failed"); }
  }
  getCaptureStream(): MediaStream | null {
    return this.captureStream;
  }

  resetVoiceActivityBaseline(): void {
    observe(this.diagnostics, "audio.state", { phase: "baseline_reset" });
    this.voiceActivityMonitor.resetBaseline();
    this.sourceSpeaking = false;
    this.lastSourceSpeaking = null;
    this.sendSourceActivity();
    try { this.onSourceSample?.({ active: false, atMs: performance.now(), reset: true }); }
    catch { console.error("Source reset metadata observer failed"); }
  }

  /** Retire pending native work; its late results must not attach to the next conversation. */
  cancelPendingMedia(): void {
    this.mediaGeneration++;
    const cleanup = this.pendingCaptureCleanup;
    this.pendingCaptureCleanup = null;
    if (!this.workletReady) this.workletPreparation = null;
    try { cleanup?.(); }
    catch { console.error("Microphone startup cleanup incomplete"); }
  }

  private assertMediaCurrent(generation: number, context: AudioContext | null): void {
    if (generation !== this.mediaGeneration || context !== this.audioContext) {
      throw new DOMException("Audio operation cancelled", "AbortError");
    }
  }

  async startCapture(): Promise<void> {
    if (this.captureTrack !== null || this.pendingCaptureCleanup !== null) {
      throw new Error("Microphone capture has already started");
    }

    const diagnostics = this.diagnostics, generation = this.mediaGeneration;
    let stream: MediaStream | null = null, analysisStream: MediaStream | null = null, micSource: MediaStreamAudioSourceNode | null = null;
    let failed = false;
    const cleanup = () => {
      failed = true;
      const captured = stream, analysed = analysisStream, source = micSource;
      stream = analysisStream = null; micSource = null;
      if (captured && this.captureStream === captured && this.captureTrack && this.micSource) this.stopCapture();
      else {
        for (const track of captured?.getAudioTracks() ?? []) {
          track.removeEventListener("ended", this.handleCaptureEnded);
          track.removeEventListener("mute", this.handleCaptureMute);
          track.removeEventListener("unmute", this.handleCaptureUnmute);
        }
        source?.disconnect(); stopTracks(analysed); stopTracks(captured);
      }
    };
    this.pendingCaptureCleanup = cleanup;
    observe(diagnostics, "audio.state", { phase: "capture_requested" });
    try {
      this.assertMediaCurrent(generation, this.audioContext);
      const context = this.ensureAudioContext(), resumeStarted = context.resume();
      void resumeStarted.catch(() => undefined);
      const mediaStarted = this.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
        },
      });
      void mediaStarted.then(value => { if (failed) stopTracks(value); else stream = value; }, () => undefined)
        .catch(() => console.error("Microphone startup cleanup incomplete"));
      const [, captured] = await Promise.all([resumeStarted, mediaStarted]);
      this.assertMediaCurrent(generation, context);
      stream = captured;

      const track = stream.getAudioTracks()[0];
      if (track === undefined) throw new Error("Microphone stream has no audio track");
      if (track.readyState !== "live") throw new Error(`Microphone track is not live (readyState "${track.readyState}")`);

      analysisStream = cloneStream(stream);
      micSource = context.createMediaStreamSource(analysisStream);
      const micAnalyser = context.createAnalyser();
      micSource.connect(micAnalyser);

      track.addEventListener("ended", this.handleCaptureEnded);
      track.addEventListener("mute", this.handleCaptureMute);
      track.addEventListener("unmute", this.handleCaptureUnmute);
      this.captureStream = stream;
      this.captureTrack = track;
      this.micAnalysisStream = analysisStream;
      this.micSource = micSource;
      this.micAnalyser = micAnalyser;
      this.microphoneSettings = readMicrophoneSettings(track);
      this.captureEnabled = true;
      this.applyCaptureGate();
      console.info("Microphone track settings", this.microphoneSettings);
      this.syncSampler();
      observe(diagnostics, "audio.state", { phase: "capture_ready", ...this.microphoneSettings });
    } catch (error) {
      observe(diagnostics, "audio.state", { phase: "capture_failed" });
      try { cleanup(); } catch { console.error("Microphone startup cleanup incomplete"); }
      console.error("Microphone capture failed", { error });
      throw error;
    } finally {
      if (this.pendingCaptureCleanup === cleanup) this.pendingCaptureCleanup = null;
    }
  }

  stopCapture(): void {
    if (this.captureTrack === null || this.captureStream === null || this.micSource === null) {
      throw new Error("Microphone capture has not started");
    }
    this.captureEnabled = false;
    this.inputRepeatNeeded = false;
    this.inputReopenEstimator.resetBaseline();
    this.captureTrack.removeEventListener("ended", this.handleCaptureEnded);
    this.captureTrack.removeEventListener("mute", this.handleCaptureMute);
    this.captureTrack.removeEventListener("unmute", this.handleCaptureUnmute);
    observe(this.diagnostics, "audio.state", { phase: "capture_stopped" });
    this.flushLevelSummary();
    for (const track of this.captureStream.getTracks()) {
      track.stop();
    }
    this.micSource.disconnect();
    stopTracks(this.micAnalysisStream);
    this.micSource = null;
    this.micAnalyser = null;
    this.micAnalysisStream = null;
    this.captureTrack = null;
    this.captureStream = null;
    this.notifyMeteringBoundary();
    this.syncSampler();
  }

  setCaptureEnabled(enabled: boolean): void {
    if (this.captureTrack === null || this.micAnalysisStream === null) {
      throw new Error("Microphone capture has not started");
    }
    if (enabled !== this.captureEnabled) this.flushLevelSummary();
    this.captureEnabled = enabled;
    observe(this.diagnostics, "audio.state", { phase: "capture_gate", enabled, reason: "controller" });
    if (!enabled) {
      this.inputRepeatNeeded = false;
      this.inputReopenEstimator.resetBaseline();
    }
    this.applyCaptureGate();
    this.notifyMeteringBoundary();
  }

  private applyCaptureGate(): void {
    const enabled = this.captureEnabled && !this.inputBlocked;
    if (this.captureTrack) this.captureTrack.enabled = enabled;
    // Observe the release window locally; only the capture track is sent to the provider.
    for (const track of this.micAnalysisStream?.getAudioTracks() ?? []) {
      track.enabled = this.captureEnabled && (!this.inputBlocked || this.playbackReleaseTimer !== null);
    }
  }

  private blockPlaybackInput(blocked: boolean): void {
    if (this.inputBlocked === blocked) return;
    this.flushLevelSummary();
    // Deliver the pending idle edge before consumers start ignoring gated microphone events.
    if (blocked && this.voiceActivityMonitor.active) this.onVoiceActivity?.({ active: false, atMs: this.nowMs() });
    this.inputBlocked = blocked;
    observe(this.diagnostics, "audio.state", { phase: "playback_input", enabled: !blocked, reason: blocked ? "playback" : "echo_tail" });
    this.applyCaptureGate();
    this.resetVoiceActivityBaseline();
    this.onPlaybackInputBlocked?.();
  }

  private cancelPlaybackRelease(): void {
    if (this.playbackReleaseTimer !== null) window.clearTimeout(this.playbackReleaseTimer);
    this.playbackReleaseTimer = null;
    for (const track of this.micAnalysisStream?.getAudioTracks() ?? []) track.enabled = this.captureEnabled && !this.inputBlocked;
  }

  private observeBlockedSpeech(rms: number): void {
    if (this.inputReopenEstimator.isQuiet(rms)) return;
    this.lastBlockedSpeechAtMs = this.nowMs();
    if (!this.inputRepeatNeeded) {
      this.inputRepeatNeeded = true;
      this.onPlaybackInputBlocked?.();
    }
  }

  private releasePlaybackInput(): void {
    this.cancelPlaybackRelease();
    if (!this.inputBlocked || this.playbackResetPending) return;
    if (!this.captureEnabled) {
      this.blockPlaybackInput(false);
      return;
    }
    this.lastBlockedSpeechAtMs = this.nowMs();
    const reopen = () => {
      if (this.captureEnabled && this.micAnalyser !== null) {
        const fresh = this.audioContext?.state === "running";
        if (fresh) this.observeBlockedSpeech(rmsFromAnalyser(this.micAnalyser));
        // Use the full source-idle window so a pause between sentences cannot release a gated suffix.
        if (!fresh || (this.inputRepeatNeeded && this.nowMs() - this.lastBlockedSpeechAtMs < VAM_EXIT_QUIET_MS + runtime.sourceTailGraceMs)) {
          this.playbackReleaseTimer = window.setTimeout(reopen, VAM_SAMPLE_INTERVAL_MS);
          return;
        }
      }
      this.playbackReleaseTimer = null;
      this.blockPlaybackInput(false);
    };
    this.playbackReleaseTimer = window.setTimeout(reopen, runtime.playbackEchoTailMs);
    this.applyCaptureGate();
    this.onPlaybackInputBlocked?.();
  }

  /** Gate C: mute local GPT playback. Never uses Live input mute. */
  setOutputAudible(audible: boolean): void {
    observe(this.diagnostics, "audio.state", { phase: "output_gate", enabled: audible, reason: "controller" });
    this.outputAudible = audible;
    if (!audible) {
      this.playbackGeneration++;
      this.playbackRequestId = null;
      this.playbackResetPending = this.playbackNode !== null;
    }
    // A prior render task packet can still contain an ACK until reset is confirmed.
    this.audioElement.muted = !audible || this.playbackResetPending;
    this.playbackNode?.port.postMessage({ type: "audible", value: audible, generation: this.playbackGeneration });
    if (!audible) {
      this.releasePlaybackInput();
      this.queuedPlayback = false;
      this.playbackDetector.reset();
      // Retire worklet activity even if sampled RMS stayed quiet; this is not normal playback completion.
      this.onPlaybackActivity?.({ active: false, atMs: this.nowMs(), retired: true });
    }
  }

  setPlaybackTurn(turnId: string | undefined): void {
    this.playbackNode?.port.postMessage({ type: "turn", turnId });
  }

  setNonInterrupting(enabled: boolean): void {
    if (enabled && !this.playbackNode) throw new Error("Buffered playback unavailable");
    this.nonInterrupting = enabled;
    this.playbackGeneration++;
    this.playbackRequestId = null;
    this.playbackResetPending = this.playbackNode !== null;
    this.playbackNode?.port.postMessage({ type: "enabled", value: enabled, generation: this.playbackGeneration });
    this.sendSourceActivity();
    this.releasePlaybackInput();
  }

  private sendSourceActivity(): void {
    if (!this.playbackNode || this.lastSourceSpeaking === this.sourceSpeaking) return;
    this.lastSourceSpeaking = this.sourceSpeaking;
    this.playbackNode.port.postMessage({ type: "speaking", value: this.sourceSpeaking });
  }

  private async preparePlayback(context: AudioContext, generation: number): Promise<void> {
    if (this.workletPreparation) return this.workletPreparation;
    if (!context.audioWorklet) return;
    const current = () => this.audioContext === context && this.mediaGeneration === generation && this.workletPreparation === preparation;
    const preparation: Promise<void> = context.audioWorklet.addModule(playbackWorkletUrl)
      .then(() => { if (current()) this.workletReady = true; })
      .catch(() => {
        if (current()) {
          this.workletPreparation = null;
          console.warn("Buffered playback is unavailable in this browser");
        }
      });
    this.workletPreparation = preparation;
    return preparation;
  }

  private releasePlayback(): void {
    if (this.remoteDecoder) {
      this.remoteDecoder.onerror = null;
      this.remoteDecoder.pause();
      this.remoteDecoder.srcObject = null;
      this.remoteDecoder = null;
    }
    if (this.playbackNode) {
      this.playbackNode.port.postMessage({ type: "dispose" });
      this.playbackNode.port.close();
      this.playbackNode.port.onmessage = null;
      this.playbackNode.onprocessorerror = null;
      this.playbackNode.disconnect();
      this.playbackNode = null;
    }
    stopTracks(this.playbackDestination?.stream ?? null);
    this.playbackDestination = null;
    this.playedAnalyser = null;
    this.queuedPlayback = false;
    this.lastSourceSpeaking = null;
    this.playbackResetPending = false;
    this.audioElement.muted = !this.outputAudible;
    this.releasePlaybackInput();
  }

  private connectPlayback(context: AudioContext, remoteStream: MediaStream): void {
    const diagnostics = this.diagnostics, node = this.createPlaybackNode(context);
    this.playbackNode = node;
    this.playbackGeneration++;
    this.playbackRequestId = null;
    let lastRequestId = 0;
    this.playbackDestination = context.createMediaStreamDestination();
    const fail = () => {
      if (this.playbackNode !== node) return;
      observe(diagnostics, "audio.state", { phase: "buffer_error" });
      this.setOutputAudible(false);
      this.onPlaybackBufferError?.();
    };
    node.onprocessorerror = fail;
    node.port.onmessage = ({ data }: MessageEvent<{ type: string; value?: boolean; turnId?: string; requestId?: number; generation?: number }>) => {
      if (this.playbackNode !== node) return;
      if (data.type === "reset" && this.playbackResetPending && data.generation === this.playbackGeneration) {
        observe(diagnostics, "audio.state", { phase: "playback_reset", generation: data.generation });
        this.playbackResetPending = false;
        this.audioElement.muted = !this.outputAudible;
        this.releasePlaybackInput();
      }
      if (data.type === "playback" && !this.audioElement.muted && this.nonInterrupting) {
        observe(diagnostics, "audio.state", { phase: "playback_request", active: data.value === true, requestId: data.requestId, generation: data.generation });
        if (data.generation !== this.playbackGeneration || !Number.isSafeInteger(data.requestId) || data.requestId! <= 0) return;
        const requestId = data.requestId!;
        const generation = data.generation;
        if (data.value === true) {
          if (requestId <= lastRequestId) return;
          lastRequestId = requestId;
          try {
            // A voice can resume between sampler ticks, before VAD confirms its second frame.
            if (!this.inputBlocked && (this.sourceSpeaking || (this.captureEnabled && this.micAnalyser !== null &&
                (this.audioContext?.state !== "running" || !this.inputReopenEstimator.isQuiet(rmsFromAnalyser(this.micAnalyser)))))) {
              node.port.postMessage({ type: "playback", value: false, requestId, generation });
              observe(diagnostics, "audio.state", { phase: "playback_permission", enabled: false, requestId, generation,
                reason: this.audioContext?.state !== "running" ? "not_running" : "speech" });
              return;
            }
            // Keep the speaker's corrections on the outgoing track even after playback starts.
            if (this.blockInputDuringPlayback) {
              const wasTail = this.playbackReleaseTimer !== null;
              this.cancelPlaybackRelease();
              this.blockPlaybackInput(true);
              if (wasTail) this.onPlaybackInputBlocked?.();
            }
            if (this.playbackNode === node && !this.audioElement.muted && this.playbackGeneration === generation) {
              this.playbackRequestId = requestId;
              node.port.postMessage({ type: "playback", value: true, requestId, generation });
              observe(diagnostics, "audio.state", { phase: "playback_permission", enabled: true, requestId, generation, reason: "playback" });
            }
          } catch { fail(); }
        } else if (requestId === this.playbackRequestId) {
          this.playbackRequestId = null;
          this.releasePlaybackInput();
        }
      }
      if (data.type === "pending" && data.generation === this.playbackGeneration) {
        observe(diagnostics, "audio.state", { phase: "pcm_pending", active: data.value === true, generation: data.generation });
        // A reset barrier mutes output temporarily; fresh held PCM still prevents logical completion.
        const received = this.outputAudible && data.value === true && !this.queuedPlayback;
        this.queuedPlayback = this.outputAudible && data.value === true;
        if (received) this.onPcmReceived?.(this.nowMs());
      }
      if (data.type === "turn" && !this.audioElement.muted) {
        observe(diagnostics, "audio.state", { phase: "playback_activity", active: data.value === true, turnId: data.turnId });
        this.onPlaybackActivity?.({ active: data.value === true, atMs: this.nowMs(), owned: true,
          turnId: typeof data.turnId === "string" ? data.turnId : undefined });
      }
      if (data.type === "error") fail();
    };
    node.port.postMessage({ type: "enabled", value: this.nonInterrupting, generation: this.playbackGeneration });
    node.port.postMessage({ type: "audible", value: !this.audioElement.muted, generation: this.playbackGeneration });
    this.sendSourceActivity();
    this.remoteSource!.connect(node);
    this.playedAnalyser = context.createAnalyser();
    node.connect(this.playedAnalyser);
    node.connect(this.playbackDestination);
    // Chrome does not pull/decode remote WebRTC audio through the cloned Web Audio
    // source alone. Keep the original stream playing silently; only queued PCM is audible.
    const decoder = document.createElement("audio");
    this.remoteDecoder = decoder;
    decoder.onerror = () => {
      const error = decoder.error;
      observe(diagnostics, "audio.state", { phase: "decoder_error", code: error?.code });
      if (this.remoteDecoder === decoder && error) this.onPlaybackDecoderError?.(error);
    };
    decoder.muted = decoder.defaultMuted = true;
    decoder.volume = 0;
    decoder.autoplay = true;
    decoder.srcObject = remoteStream;
    this.audioElement.srcObject = this.playbackDestination.stream;
  }

  /** Retire remote resources while keeping the primed context for a new conversation. */
  detachRemoteStream(): void {
    this.releasePlayback();
    this.remoteSource?.disconnect();
    stopTracks(this.remoteAnalysisStream);
    this.remoteSource = null;
    this.remoteAnalyser = null;
    this.remoteAnalysisStream = null;
    this.playbackDetector.reset();
    this.rawPlaybackDetector.reset();
    this.audioElement.pause();
    this.audioElement.srcObject = null;
    this.syncSampler();
  }

  attachRemoteStream(stream: MediaStream): void {
    // Recreate the media pipeline after Android backgrounding or a replaced WebRTC stream.
    this.detachRemoteStream();
    const context = this.ensureAudioContext();
    const analysisStream = cloneStream(stream);
    this.remoteAnalysisStream = analysisStream;
    this.remoteSource = context.createMediaStreamSource(analysisStream);
    this.remoteAnalyser = context.createAnalyser();
    this.remoteSource.connect(this.remoteAnalyser);
    try {
      if (!this.workletReady) throw new Error("Buffered playback unavailable");
      this.connectPlayback(context, stream);
    } catch {
      this.releasePlayback();
      // Buffered playback must never silently become direct playback.
      if (this.nonInterrupting) {
        this.setOutputAudible(false);
        this.onPlaybackBufferError?.();
      } else {
        this.audioElement.srcObject = stream;
      }
    }
    this.audioElement.load();
    this.syncSampler();
  }

  async primeOutput(): Promise<void> {
    const context = this.ensureAudioContext(), generation = this.mediaGeneration;
    await context.resume();
    this.assertMediaCurrent(generation, context);
    await this.preparePlayback(context, generation);
    this.assertMediaCurrent(generation, context);
    await this.playOutput();
    this.assertMediaCurrent(generation, context);
  }

  async playOutput(): Promise<void> {
    const diagnostics = this.diagnostics, decoder = this.remoteDecoder, stream = this.audioElement.srcObject;
    const generation = this.mediaGeneration, context = this.audioContext;
    if (decoder === null && stream === null) return;
    const current = () => diagnostics === this.diagnostics && decoder === this.remoteDecoder && stream === this.audioElement.srcObject;
    observe(diagnostics, "audio.state", { phase: "play_requested" });
    try {
      if (decoder) {
        if (decoder.error !== null) decoder.load();
        await decoder.play();
        this.assertMediaCurrent(generation, context);
        if (!current()) return;
      }
      if (stream !== null) {
        if (this.audioElement.error !== null) this.audioElement.load();
        await this.audioElement.play();
        this.assertMediaCurrent(generation, context);
      }
      if (current()) observe(diagnostics, "audio.state", { phase: "play_started" });
    } catch (error) { observe(diagnostics, "audio.state", { phase: "play_failed" }); throw error; }
  }

  dispose(): void {
    this.cancelPendingMedia();
    this.captureEnabled = false;
    if (this.captureTrack !== null) {
      this.stopCapture();
    }
    this.detachRemoteStream();
    this.workletReady = false;
    this.workletPreparation = null;
    this.cancelPlaybackRelease();
    this.blockPlaybackInput(false);
    this.stopSampler();
    if (this.audioContext !== null) {
      const context = this.audioContext;
      this.audioContext = null;
      context.removeEventListener("statechange", this.handleContextStateChange);
      void context.close();
    }
  }

  private contextWasInterrupted = false;

  private readonly handleCaptureEnded = (): void => {
    observe(this.diagnostics, "audio.state", { phase: "capture_ended" });
    if (this.captureTrack?.readyState !== "ended") {
      return;
    }
    this.notifyMeteringBoundary();
    this.onCaptureEnded?.();
  };

  private readonly handleContextStateChange = (): void => {
    if (this.audioContext === null) {
      return;
    }
    observe(this.diagnostics, "audio.state", { phase: "context", contextState: this.audioContext.state });
    this.notifyMeteringBoundary();
    if ((this.audioContext.state as string) === "interrupted") {
      this.contextWasInterrupted = true;
      this.onAudioInterruption?.();
      return;
    }
    if (this.contextWasInterrupted) {
      this.contextWasInterrupted = false;
      this.onAudioRestored?.();
    }
  };

  private ensureAudioContext(): AudioContext {
    if (this.audioContext === null) {
      this.audioContext = this.createAudioContext();
      this.audioContext.addEventListener("statechange", this.handleContextStateChange);
    }
    return this.audioContext;
  }

  private syncSampler(): void {
    if (this.micAnalyser !== null || this.remoteAnalyser !== null) {
      this.startSampler();
      return;
    }
    this.stopSampler();
  }

  private startSampler(): void {
    if (this.sampleTimer !== null) {
      return;
    }
    this.sampleTimer = window.setInterval(() => {
      this.sample();
    }, VAM_SAMPLE_INTERVAL_MS);
  }

  private stopSampler(): void {
    if (this.sampleTimer === null) {
      return;
    }
    window.clearInterval(this.sampleTimer);
    this.sampleTimer = null;
  }

  private sample(): void {
    const atMs = this.nowMs();
    if (this.remoteAnalyser !== null) {
      const rawRms = rmsFromAnalyser(this.remoteAnalyser);
      const fresh = this.audioContext?.state === "running";
      if (fresh) this.rawPlaybackDetector.pushRms(rawRms, atMs);
      // Turn completion observes played PCM; lifecycle draining also observes incoming audio.
      const playedRms = !this.audioElement.muted && this.playedAnalyser ? rmsFromAnalyser(this.playedAnalyser) : rawRms;
      this.playbackDetector.pushRms(playedRms, atMs);
      if (fresh) this.onRemoteAudioSample?.({ active: this.rawPlaybackDetector.active, atMs });
    }
    if (this.micAnalyser !== null && this.captureEnabled && this.audioContext?.state === "running") {
      const rms = rmsFromAnalyser(this.micAnalyser);
      this.summarizeLevel(rms, atMs);
      if (this.playbackReleaseTimer !== null) {
        this.inputReopenEstimator.pushRms(rms, false, atMs);
        this.observeBlockedSpeech(rms);
      }
      if (!this.captureTrack?.enabled) return;
      this.inputReopenEstimator.pushRms(rms, !this.audioElement.muted && this.playbackDetector.active, atMs);
      this.voiceActivityMonitor.diagnostics = this.diagnostics;
      this.voiceActivityMonitor.pushRms(
        rms,
        !this.audioElement.muted && this.playbackDetector.active,
        atMs,
      );
    }
  }
  private readonly handleCaptureMute = () => observe(this.diagnostics, "audio.state", { phase: "track_muted" });
  private readonly handleCaptureUnmute = () => observe(this.diagnostics, "audio.state", { phase: "track_unmuted" });
  private summarizeLevel(rms: number, atMs: number): void {
    if (!this.diagnostics) return;
    if (this.levelSummary && atMs - this.levelSummary.fromMs >= 1000) this.flushLevelSummary();
    const summary = this.levelSummary ??= { fromMs: atMs, toMs: atMs, samples: 0, sum: 0, minRms: rms, maxRms: rms };
    summary.toMs = atMs; summary.samples++; summary.sum += rms;
    summary.minRms = Math.min(summary.minRms, rms); summary.maxRms = Math.max(summary.maxRms, rms);
  }
  private flushLevelSummary(): void {
    const summary = this.levelSummary; this.levelSummary = undefined;
    if (summary) observe(this.diagnostics, "audio.level", { fromMs: summary.fromMs, toMs: summary.toMs, samples: summary.samples,
      minRms: summary.minRms, maxRms: summary.maxRms, meanRms: summary.sum / summary.samples, blocked: this.inputBlocked });
  }
}
