import { runtime } from "../config/runtime";
import {
  VAM_ACTIVE_FLOOR, VAM_ACTIVE_NOISE_MULTIPLIER, VAM_QUIET_FLOOR,
  VAM_QUIET_NOISE_MULTIPLIER, VAM_WARMUP_RMS_MAX,
} from "./VoiceActivityEstimator";

/** PCM stays in memory for this media generation only. No transcript-based timing. */
export class PlaybackQueue {
  onPlaybackTurn: ((turnId: string | undefined, active: boolean) => void) | null = null;
  private readonly owners: Array<{ turnId: string | undefined; count: number; span: number; leadingQuiet: number }> = [];
  private readonly captionTurns = new Set<string>();
  private inputTurnId: string | undefined;
  private inputSpan = 0;
  private captionState: "pending" | "possiblyLate" | "carried" | undefined;
  private incomingQuiet: number | undefined;
  private playedTurnId: string | undefined;
  private playing = false;
  private playedQuiet = 0;
  private readonly samples: Float32Array;
  private readonly preroll: Float32Array;
  private readonly prerollSamples: number;
  private readonly tailSamples: number;
  private readonly energyFrameSamples: number;
  private readonly noiseRiseAlpha: number;
  private energy = 0;
  private energySum = 0;
  private differenceEnergy = 0;
  private previousSample = 0;
  private energySamples = 0;
  private noiseFloor = VAM_WARMUP_RMS_MAX;
  private quietSpeech = false;
  private broadbandPrefix = false;
  private noiseRiseSamples = 0;
  private noiseRiseFloor = Infinity;
  private read = 0;
  private count = 0;
  private prerollWrite = 0;
  private prerollCount = 0;
  private prerollHold = 0;
  private broadbandOnsetSamples = 0;
  private tail = 0;
  private quiet = 0;
  private audible = false;
  private enabled = false;
  private playbackAllowed: boolean | undefined;
  private playbackSpan: number | undefined;
  private holdNextSpan = false;
  private speaking = false;
  private failed = false;

  constructor(private readonly sampleRate: number, capacity = sampleRate * 120) {
    this.samples = new Float32Array(capacity);
    this.prerollSamples = Math.ceil(sampleRate * .06);
    this.tailSamples = Math.ceil(sampleRate * .25);
    // Non-DC quiet onsets retain 250 ms provisionally (230 ms onset/closure plus up
    // to 20 ms frame confirmation). Silence/DC keep their 60 ms prefix.
    this.preroll = new Float32Array(this.tailSamples);
    this.energyFrameSamples = Math.ceil(sampleRate * .01);
    this.noiseRiseAlpha = 1 - Math.exp(-this.energyFrameSamples / (sampleRate * 5));
  }

  get pending(): boolean { return this.count > 0; }
  private get sourceQuiet(): boolean { return !this.speaking && this.quiet >= this.sampleRate * .3; }
  get readyForPlayback(): boolean {
    return this.audible && !this.failed && this.pending && this.sourceQuiet;
  }
  get waitingForNextGrant(): boolean {
    return this.holdNextSpan && this.playbackSpan !== (this.owners[0]?.span ?? this.inputSpan);
  }
  setPlaybackAllowed(allowed: boolean): void {
    this.playbackAllowed = allowed;
    // A grant can start with decoder noise. Only shift() can claim that word once its onset plays.
    const first = this.owners[0];
    this.playbackSpan = first?.leadingQuiet === 0 ? first.span : undefined;
    this.holdNextSpan = false;
  }
  setTurn(turnId: string | undefined): void {
    if (turnId !== undefined) {
      // Caption continuations and historical corrections never claim another PCM span.
      if (this.captionTurns.has(turnId)) return;
      this.captionTurns.add(turnId);
    }
    // Only the initial span can be recovered from a delayed first caption. After a
    // pause, PCM may be this turn continuing OR the next turn arriving early.
    // ponytail: keep that ambiguity unknown until provider audio boundaries exist.
    const pending = turnId !== undefined && this.captionTurns.size === 1
      ? this.owners.find(owner => owner.span === 0 && owner.turnId === undefined) : undefined;
    if (pending) {
      // Never relabel a post-pause span using a later caption.
      for (const owner of this.owners) if (owner.span === pending.span) owner.turnId = turnId;
      if (pending.span === this.inputSpan) this.inputTurnId = turnId;
      return;
    }
    if (this.inputTurnId !== turnId) {
      // A late first label changes ownership only for future samples, not the
      // playback grant for continuous audio. A known owner change is a boundary.
      if (this.inputTurnId !== undefined && this.captionState !== "carried") this.inputSpan++;
      // A caption on unlabelled PCM can be its late label or the next owner.
      this.captionState = turnId === undefined ? undefined :
        this.inputTurnId === undefined && this.incomingQuiet !== undefined ? "possiblyLate" : "pending";
      this.inputTurnId = turnId;
    }
  }
  setEnabled(enabled: boolean): void { this.enabled = enabled; }
  setSpeaking(speaking: boolean): void {
    this.speaking = speaking;
    if (speaking) {
      this.quiet = 0;
      // Finish the current phrase, even if a separate one is already queued behind it.
      if (this.enabled && this.playbackAllowed) this.holdNextSpan = true;
    }
  }
  setAudible(audible: boolean): void {
    this.audible = audible;
    if (!audible) this.clear();
  }
  clear(): void {
    this.read = this.count = this.prerollWrite = this.prerollCount = this.prerollHold = this.tail = this.quiet = 0;
    this.owners.length = 0;
    this.captionTurns.clear();
    this.inputTurnId = this.playedTurnId = undefined;
    this.playing = false;
    this.holdNextSpan = false;
    this.playbackSpan = undefined;
    this.playedQuiet = this.inputSpan = 0;
    this.incomingQuiet = undefined;
    this.captionState = undefined;
    this.energy = this.energySum = this.differenceEnergy = this.previousSample = this.energySamples = 0;
    this.noiseFloor = VAM_WARMUP_RMS_MAX;
    this.quietSpeech = this.broadbandPrefix = false;
    this.broadbandOnsetSamples = 0;
    this.noiseRiseSamples = 0;
    this.noiseRiseFloor = Infinity;
  }

  process(input: Float32Array | undefined, output: Float32Array = new Float32Array(input?.length ?? 0)): Float32Array {
    output.fill(0);
    if (!this.audible || this.failed) return output;
    for (let i = 0; i < output.length; i++) {
      const value = input?.[i] ?? 0;
      const voiced = this.observeEnergy(value);
      if (this.prerollHold > 0) this.prerollHold--;
      const held = this.enabled && (!(this.playbackAllowed ?? this.sourceQuiet) || this.waitingForNextGrant);
      if (!this.speaking) this.quiet++;
      if (!this.enabled && this.count === 0) {
        // Default streaming path: no noise gate or added delay.
        this.observeIncoming(voiced);
        output[i] = value;
        this.observePlayed(value, this.inputTurnId);
        this.prerollCount = this.prerollHold = this.broadbandOnsetSamples = this.tail = 0;
        continue;
      }
      // Free the outgoing slot before receiving another sample, including a synthetic silent tail.
      let dequeued = false;
      if (!held && this.count > 0) {
        output[i] = this.shift();
        dequeued = true;
      }
      // Keep quiet phonemes around speech, but don't queue minutes of dead air.
      if (voiced) {
        for (let n = this.prerollCount; n > 0; n--) {
          const sample = this.preroll[(this.prerollWrite - n + this.preroll.length) % this.preroll.length]!;
          // A confirmed word may start with a quiet vowel or an earlier unvoiced consonant.
          const consonant = n <= this.broadbandOnsetSamples && Math.abs(sample) > this.noiseFloor * VAM_ACTIVE_NOISE_MULTIPLIER;
          this.push(sample, consonant || (this.quietSpeech && n < this.energyFrameSamples && sample !== 0));
        }
        this.prerollCount = this.prerollHold = this.broadbandOnsetSamples = 0;
        this.tail = this.tailSamples;
        this.push(value, true);
      } else if (this.tail > 0) {
        this.tail--;
        this.push(value);
      } else {
        this.preroll[this.prerollWrite] = value;
        this.prerollWrite = (this.prerollWrite + 1) % this.preroll.length;
        // A brief closure must not erase an onset still inside the finite ring.
        if (this.broadbandPrefix) this.prerollHold = this.tailSamples;
        if (this.broadbandOnsetSamples && ++this.broadbandOnsetSamples > this.preroll.length) this.broadbandOnsetSamples = 0;
        this.prerollCount = Math.min(this.prerollCount + 1, this.prerollHold > 0 ? this.preroll.length : this.prerollSamples);
      }
      // Keep the final captured tail sample in its original span.
      this.observeIncoming(voiced);
      if (!held && !dequeued && this.count > 0) {
        output[i] = this.shift();
        dequeued = true;
      }
      if (!dequeued) this.observePlayed(0, undefined);
    }
    return output;
  }

  private observeEnergy(value: number): boolean {
    this.energy += value * value;
    this.energySum += value;
    this.differenceEnergy += (value - this.previousSample) ** 2;
    this.previousSample = value;
    if (++this.energySamples === this.energyFrameSamples) {
      const rms = Math.sqrt(this.energy / this.energySamples);
      const centeredEnergy = this.energy - this.energySum ** 2 / this.energySamples;
      // Voiced quiet audio has strong adjacent-sample correlation; DC and
      // broadband/alternating decoder noise must not open the gate for seconds.
      const quietVoice = centeredEnergy > this.energy * .1 && this.differenceEnergy < centeredEnergy;
      this.broadbandPrefix = rms > VAM_WARMUP_RMS_MAX && rms < VAM_ACTIVE_FLOOR &&
        centeredEnergy > this.energy * .1 && !quietVoice;
      if (!this.broadbandPrefix || this.tail > 0) {
        this.noiseRiseSamples = 0;
        this.noiseRiseFloor = Infinity;
      }
      this.energy = this.energySum = this.differenceEnergy = this.energySamples = 0;
      if (rms < VAM_ACTIVE_FLOOR) {
        const floor = Math.max(VAM_WARMUP_RMS_MAX, Math.min(rms, VAM_QUIET_FLOOR));
        if (floor < this.noiseFloor) this.noiseFloor = floor;
        else if (quietVoice) this.noiseFloor += this.noiseRiseAlpha * (floor - this.noiseFloor);
        // Leave the adaptive entry threshold at this observed noise level. Do not
        // recalibrate during the captured tail: quiet consonants belong to speech.
        else if (this.tail === 0) {
          const candidate = Math.max(VAM_WARMUP_RMS_MAX, floor / VAM_ACTIVE_NOISE_MULTIPLIER);
          // One DC frame must not poison the following quiet vowel.
          if (!this.broadbandPrefix) this.noiseFloor = candidate < this.noiseFloor ? candidate
            : this.noiseFloor + this.noiseRiseAlpha * (candidate - this.noiseFloor);
          else {
            // Remember a rise above the learned broadband floor only within preroll.
            // Steady decoder noise ages out without ever opening the playback gate.
            if (!this.broadbandOnsetSamples && candidate > this.noiseFloor * VAM_QUIET_NOISE_MULTIPLIER) {
              this.broadbandOnsetSamples = this.energyFrameSamples - 1;
            }
            // Keep rising broadband levels provisional for the 250 ms prefix.
            // Its minimum retains the earlier floor when a louder consonant
            // starts during an established noise interval; falls apply at once.
            this.noiseFloor = Math.min(this.noiseFloor, candidate);
            this.noiseRiseFloor = Math.min(this.noiseRiseFloor, candidate);
            this.noiseRiseSamples += this.energyFrameSamples;
            if (this.noiseRiseSamples >= this.tailSamples) {
              this.noiseFloor = this.noiseRiseFloor;
              this.noiseRiseSamples = 0;
              this.noiseRiseFloor = Infinity;
            }
          }
        }
        // ponytail: correlated noise and equally quiet sustained tones still share
        // the slow EMA; isolated broadband speech also needs provider/semantic VAD.
      }
      const multiplier = this.quietSpeech ? VAM_QUIET_NOISE_MULTIPLIER : VAM_ACTIVE_NOISE_MULTIPLIER;
      this.quietSpeech = quietVoice && rms < VAM_ACTIVE_FLOOR && rms > this.noiseFloor * multiplier;
    }
    // Strong samples retain their immediate path. Quiet speech is frame-based;
    // preroll recovers its onset and the tail keeps low-energy phonemes intact.
    return Math.abs(value) >= VAM_ACTIVE_FLOOR || this.quietSpeech;
  }

  private observeIncoming(voiced: boolean): void {
    if (voiced) {
      this.incomingQuiet = 0;
      if (this.captionState !== "carried") this.captionState = undefined;
    } else if (this.incomingQuiet !== undefined && ++this.incomingQuiet === this.tailSamples) {
      // The captured tail ends here; played-idle timing must not join the next phrase to this owner.
      // ponytail: raw gaps shorter than the capture tail need provider turn IDs for exact ownership.
      this.inputSpan++;
      this.incomingQuiet = undefined;
      // Keep caption-first ownership, but a label carried across an unlabelled
      // tail cannot prove a second boundary inside the next continuous phrase.
      if (this.captionState === "possiblyLate") this.captionState = "carried";
      else if (this.captionState !== "pending") {
        this.inputTurnId = undefined;
        this.captionState = undefined;
      }
    }
  }

  private shift(): number {
    const value = this.samples[this.read]!;
    this.read = (this.read + 1) % this.samples.length;
    this.count--;
    const owner = this.owners[0]!;
    // Silent preroll cannot claim the current grant for the next phrase.
    // Use the capture detector so even speech below the playback VAD floor qualifies.
    if (owner.leadingQuiet > 0) owner.leadingQuiet--;
    else this.playbackSpan = owner.span;
    if (--owner.count === 0) this.owners.shift();
    this.observePlayed(value, owner.turnId);
    return value;
  }

  private observePlayed(value: number, turnId: string | undefined): void {
    if (Math.abs(value) >= VAM_ACTIVE_FLOOR) {
      this.playedQuiet = 0;
      if (!this.playing || this.playedTurnId !== turnId) {
        this.playing = true;
        this.playedTurnId = turnId;
        this.onPlaybackTurn?.(turnId, true);
      }
    } else if (this.playing && ++this.playedQuiet >= this.sampleRate * runtime.playbackIdleMs / 1000) {
      this.playing = false;
      this.onPlaybackTurn?.(this.playedTurnId, false);
    }
  }

  private push(value: number, voiced = false): void {
    if (this.count === this.samples.length) {
      this.clear();
      this.failed = true;
      throw new Error("Playback buffer full");
    }
    this.samples[(this.read + this.count) % this.samples.length] = value;
    this.count++;
    const owner = this.owners.at(-1);
    if (owner && owner.span === this.inputSpan && owner.turnId === this.inputTurnId) {
      if (!voiced && owner.leadingQuiet === owner.count) owner.leadingQuiet++;
      owner.count++;
    } else this.owners.push({ turnId: this.inputTurnId, count: 1, span: this.inputSpan, leadingQuiet: voiced ? 0 : 1 });
  }
}
