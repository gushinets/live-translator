import { VAM_SAMPLE_INTERVAL_MS } from "../audio/VoiceActivityEstimator";
const US_PER_MS = 1000;
export interface SpeechSample { active: boolean; atMs: number; }
export interface SpeechHandoff { turnId: string; shared: boolean; }
/** Integrates estimator samples, not the delayed onActivity product edges. No audio/text is retained. */
export class SourceSpeechMetrics {
  private previous: (SpeechSample & { eligible: boolean; turnId?: string }) | undefined;
  private observed = false;
  private partial = false;
  private acceptedUs = 0;
  private completedUs = 0;
  private resumed: { us: number; earlierUs?: number } | undefined;
  private routed: { turnId: string; us: number; handoffId?: string } | undefined;
  private correction: { turnId: string; us: number } | undefined;
  private readonly turnUs = new Map<string, number>();
  private readonly completedTurns = new Set<string>();
  // VAD can resume a playing turn before ASR identifies a correction or a reply.
  // Count accepted time immediately, but wait for routing before assigning it.
  observeTurn(turnId: string | undefined, awaitingSpeaker: boolean, awaitingEarlierSpeaker = false, handoff?: SpeechHandoff): void {
    // Freeze the last correction through its caption window. A new VAD onset
    // has its own samples and cannot establish who spoke in the previous one.
    if (this.correction && (this.correction.turnId !== handoff?.turnId || handoff.shared)) {
      this.assign(this.correction.turnId === handoff?.turnId ? undefined : this.correction.turnId, this.correction.us);
      this.correction = undefined;
    }
    if (this.routed && this.routed.turnId === handoff?.turnId && !handoff.shared && !this.routed.handoffId) {
      this.correction = this.routed;
      this.routed = undefined;
    }
    if (this.routed) {
      // Only a new activation for the same reply can confirm a handoff observed during silence.
      if (this.routed.handoffId && this.routed.handoffId !== turnId) this.settleRoute();
      else if (awaitingSpeaker || !turnId) this.settleRoute(awaitingSpeaker);
      else if (turnId !== this.routed.turnId) {
        // A handoff inside the same activation is ambiguous even if ASR arrived
        // during silence. Only a later reply could precede its own VAD onset.
        this.routed.handoffId = turnId;
        if (this.previous?.active || this.routed.turnId === handoff?.turnId) this.settleRoute();
      }
    }
    const pending = this.resumed;
    if (pending && awaitingEarlierSpeaker && pending.earlierUs === undefined) {
      // Only the two adjacent bursts can still receive independent routing.
      pending.earlierUs = pending.us;
      pending.us = 0;
    } else if (pending?.earlierUs !== undefined && !awaitingEarlierSpeaker) {
      // Closing both intervals without a separate earlier route leaves the older one unassigned.
      this.assign(awaitingSpeaker ? turnId : undefined, pending.earlierUs);
      pending.earlierUs = undefined;
    }
    if (awaitingSpeaker) {
      // The playing turn can settle before the next speaker's transcript arrives.
      if (turnId) this.resumed ??= { us: 0 };
    } else if (this.resumed) {
      // The original audio may have completed while a possible reply awaited ASR.
      // Only this interval was withheld from that earlier completion.
      if (turnId && !this.completedTurns.has(turnId)) this.routed = { turnId, us: this.resumed.us };
      else this.assign(turnId, this.resumed.us);
      if (this.previous) this.previous.turnId = turnId;
      this.resumed = undefined;
    }
  }
  private settleRoute(newActivation = false): void {
    if (!this.routed) return;
    const confirmed = newActivation || !this.routed.handoffId;
    this.assign(confirmed ? this.routed.turnId : undefined, this.routed.us);
    if (!confirmed && this.previous) this.previous.turnId = undefined;
    this.routed = undefined;
  }
  private assign(turnId: string | undefined, us: number): void {
    if (turnId && this.completedTurns.has(turnId)) this.completedUs += us;
    else if (turnId) this.turnUs.set(turnId, (this.turnUs.get(turnId) ?? 0) + us);
    else if (us > 0) this.partial = true;
  }
  private advance(at: number): void {
    const prev = this.previous;
    if (!prev || !prev.eligible) return;
    const delta = at - prev.atMs;
    if (!Number.isFinite(delta) || delta < 0 || delta > 2 * VAM_SAMPLE_INTERVAL_MS) { this.partial = true; return; }
    if (prev.active) {
      // Integer microseconds keep totals exact when routing groups the same intervals differently.
      const deltaUs = Math.round(delta * US_PER_MS);
      this.acceptedUs += deltaUs;
      // A delayed handoff may change the displayed speaker before either burst is assigned.
      if (this.resumed) this.resumed.us += deltaUs;
      else if (this.routed) this.routed.us += deltaUs;
      else if (prev.turnId) this.assign(prev.turnId, deltaUs);
      else this.partial = true; // Speech observed but not attributable to a logical turn.
    }
  }
  sample(sample: SpeechSample, eligible: boolean, turnId?: string): void {
    if (this.previous && sample.atMs < this.previous.atMs) { this.partial = true; this.previous = undefined; return; }
    if (!Number.isFinite(sample.atMs)) { this.partial = true; this.previous = undefined; return; }
    this.advance(sample.atMs);
    // A transcript-first route with no measured samples belongs to this onset.
    if (sample.active && !this.previous?.active && this.routed?.us) this.settleRoute(true);
    if (eligible) this.observed = true;
    this.previous = { ...sample, eligible, turnId };
  }
  transition(eligible: boolean, atMs: number): void {
    if (!eligible) { this.advance(atMs); this.previous = undefined; }
  }
  reset(atMs: number): void {
    this.transition(false, atMs);
    // As on close, any measured time still awaiting a speaker remains accepted-only.
    this.observeTurn(undefined, false);
  }
  markPartial(): void { this.partial = true; }
  complete(turnId: string): void {
    if (this.completedTurns.has(turnId)) return;
    // A transcript-first handoff during silence can straddle completion. Its next
    // VAD onset confirms the earlier interval, while a reset or close leaves it partial.
    if (this.routed?.turnId === turnId && !this.routed.handoffId) this.settleRoute();
    this.completedTurns.add(turnId); this.completedUs += this.turnUs.get(turnId) ?? 0;
  }
  snapshot() {
    return { acceptedSourceSpeechMs: this.observed ? Math.floor(this.acceptedUs / US_PER_MS) : null,
      completedSourceSpeechMs: this.observed ? Math.floor(this.completedUs / US_PER_MS) : null,
      speechMeasurementStatus: !this.observed ? "unavailable" as const : this.partial ? "partial" as const : "complete" as const };
  }
}
