import { describe, expect, it, vi } from "vitest";
import { appMetricsSchema } from "../../../api/src/accounting/mergeUsage";
import { UsageReporter, type ProductObservation } from "./UsageReporter";
const ready: ProductObservation = { atMs: 0, visible: true, state: "listening", interpreterReady: true, mediaReady: true, speechEligible: true, counters: {} };
it("reports the prompt only after the transport supplies an acknowledged template ID", async () => {
  const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
  const r = new UsageReporter("attempt", "conversation", out, { now: () => 0, automatic: false, initial: ready });
  r.observeUsage({ kind: "checkpoint", seconds: 1 }); await r.idle();
  expect(out.enqueue.mock.calls.at(-1)![2].clientMetadata).toEqual({ clientBuildId: "development" });
  const interpreterPromptId = `sha256:${"a".repeat(64)}`;
  r.observeProduct({ ...ready, interpreterPromptId });
  r.observeUsage({ kind: "local_close_unconfirmed" }); await r.idle();
  expect(out.enqueue.mock.calls.at(-1)![2].clientMetadata).toEqual({ clientBuildId: "development", interpreterPromptId });
});
it("binds immutable attempt identity, freezes app metrics and still sends a late final", async () => {
  let now = 0;
  const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn().mockResolvedValue(undefined), noProvider: vi.fn().mockResolvedValue(undefined) };
  const r = new UsageReporter("old-id", "c", out, { now: () => now, automatic: false, initial: ready });
  now = 10000; r.observeUsage({ kind: "checkpoint", seconds: 15 });
  now = 20000; r.observeUsage({ kind: "local_close_unconfirmed" }); await r.idle();
  const finalApp = out.enqueue.mock.calls.at(-1)![2].app;
  expect(finalApp).toMatchObject({ activeInterpreterMs: 20000, appMetricsFinalized: true });
  now = 90000; r.observeUsage({ kind: "provider_closed", seconds: 46 }); await r.idle();
  expect(out.enqueue.mock.calls.at(-1)).toEqual(["old-id", "c", { schemaVersion: 1, providerClosed: { seconds: 46 }, clientMetadata: { clientBuildId: "development" } }]);
});
describe("per-provider application totals", () => {
  it("keeps a completed correction within accepted speech at fractional sample times", async () => {
    let now = 0;
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const reporter = new UsageReporter("id", "c", out, { now: () => now, automatic: false });
    const sample = (atMs: number, active: boolean, awaitingSpeaker = false) => {
      now = atMs;
      reporter.observeProduct({ ...ready, atMs, turnId: "A", awaitingSpeaker, sample: { active, atMs } });
    };
    // The opening lasts 1000.2 ms. The 1249.8 ms correction routes back to A after 500 ms.
    for (let i = 0; i < 20; i++) sample(1000.2 + i * 50, true);
    for (let i = 0; i < 20; i++) sample(2000.4 + i * 50, false);
    for (let i = 0; i < 25; i++) sample(3000.4 + i * 50, true, i < 10);
    for (let i = 0; i < 20; i++) sample(4250.2 + i * 50, false);
    reporter.observeProduct({ ...ready, atMs: now, completedTurnId: "A" });
    reporter.observeUsage({ kind: "provider_closed", seconds: 6 });
    await reporter.idle();
    const app = out.enqueue.mock.calls.at(-1)![2].app;
    expect(app).toMatchObject({
      acceptedSourceSpeechMs: 2250, completedSourceSpeechMs: 2250,
      speechMeasurementStatus: "complete", appMetricsFinalized: true,
    });
    expect(appMetricsSchema.parse(app)).toEqual(app);
  });

  it("credits the final sample once when a routed turn completes between samples", async () => {
    let now = 0;
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const reporter = new UsageReporter("id", "c", out, { now: () => now, automatic: false });
    const pending = { ...ready, awaitingSpeaker: true, turnId: "A" };
    reporter.observeProduct({ ...pending, sample: { active: true, atMs: 0 } });
    reporter.observeProduct({ ...pending, atMs: 50, sample: { active: true, atMs: 50 } });
    reporter.observeProduct({ ...ready, atMs: 60, turnId: "A" });
    reporter.observeProduct({ ...ready, atMs: 75, completedTurnId: "A" });
    now = 100;
    reporter.observeProduct({ ...ready, atMs: now, sample: { active: false, atMs: now } });
    reporter.observeUsage({ kind: "checkpoint", seconds: 1 });
    await reporter.idle();
    const totals = { acceptedSourceSpeechMs: 100, completedSourceSpeechMs: 100, speechMeasurementStatus: "complete" };
    expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject(totals);
    reporter.observeProduct({ ...ready, atMs: now, completedTurnId: "A" });
    reporter.observeUsage({ kind: "provider_closed", seconds: 1 });
    await reporter.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject({ ...totals, appMetricsFinalized: true });
  });

  it.each(["close", "reset", "routed"])("keeps adjacent metered intervals independent through %s", async boundary => {
    let now = 0;
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const reporter = new UsageReporter("id", "c", out, { now: () => now, automatic: false });
    const pending = { ...ready, awaitingSpeaker: true, turnId: "A" };
    reporter.observeProduct({ ...pending, sample: { active: true, atMs: 0 } });
    reporter.observeProduct({ ...pending, atMs: 50, sample: { active: false, atMs: 50 } });
    for (now = 100; now <= 200; now += 50) {
      reporter.observeProduct({ ...pending, awaitingEarlierSpeaker: true, atMs: now, sample: { active: now < 200, atMs: now } });
    }
    reporter.observeProduct({ ...pending, awaitingEarlierSpeaker: true, atMs: now, completedTurnId: "A" });
    if (boundary !== "close") {
      if (boundary === "reset") reporter.observeProduct({ ...ready, atMs: now, resetSpeech: true });
      reporter.observeProduct({ ...pending, atMs: now });
      reporter.observeProduct({ ...pending, atMs: now });
      reporter.observeProduct({ ...ready, atMs: now, turnId: "B" });
    }
    reporter.observeUsage({ kind: "provider_closed", seconds: 1 });
    await reporter.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject({
      acceptedSourceSpeechMs: 150, completedSourceSpeechMs: boundary === "routed" ? 50 : 0,
      speechMeasurementStatus: boundary === "routed" ? "complete" : "partial", appMetricsFinalized: true,
    });
  });

  it("finalizes an unrouted interval as accepted-only if the provider closes before ASR", async () => {
    let now = 0;
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const reporter = new UsageReporter("id", "c", out, { now: () => now, automatic: false });
    reporter.observeProduct({ ...ready, turnId: "A", awaitingSpeaker: true, sample: { active: true, atMs: 0 } });
    now = 50;
    reporter.observeUsage({ kind: "provider_closed", seconds: 1 });
    await reporter.idle();
    expect(out.enqueue.mock.calls.at(-1)![2]).toMatchObject({
      providerClosed: { seconds: 1 },
      app: { acceptedSourceSpeechMs: 50, completedSourceSpeechMs: 0, speechMeasurementStatus: "partial", appMetricsFinalized: true },
    });
  });
  it.each([false, true])("keeps a pending handoff through a metering gap until routing or reset, reset=%s", async resetSpeech => {
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const r = new UsageReporter("id", "c", out, { now: () => 0, automatic: false, initial: ready });
    const resumed = { ...ready, turnId: "A", awaitingSpeaker: true };
    r.observeProduct({ ...resumed, sample: { active: true, atMs: 0 } });
    r.observeProduct({ ...resumed, atMs: 50, speechEligible: false, resetSpeech });
    r.observeProduct({ ...ready, atMs: 500, turnId: "B", completedTurnId: "B" });
    r.observeUsage({ kind: "checkpoint", seconds: 1 }); await r.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject({
      acceptedSourceSpeechMs: 50, completedSourceSpeechMs: resetSpeech ? 0 : 50,
      speechMeasurementStatus: resetSpeech ? "partial" : "complete",
    });
    // Completing the old turn must not claim any unresolved speech from before a reset.
    r.observeProduct({ ...ready, atMs: 550, completedTurnId: "A" });
    r.observeUsage({ kind: "checkpoint", seconds: 2 }); await r.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app.completedSourceSpeechMs).toBe(resetSpeech ? 0 : 50);
  });
  it("counts source speech before tail grace and only the completed logical-turn subset", async () => {
    let now = 0;
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn().mockResolvedValue(undefined), noProvider: vi.fn() };
    const r = new UsageReporter("id", "c", out, { now: () => now, automatic: false, initial: ready });
    for (now = 0; now <= 5000; now += 50) r.observeProduct({ ...ready, atMs: now, turnId: "one", sample: { atMs: now, active: now < 5000 } });
    r.observeProduct({ ...ready, atMs: 5050, completedTurnId: "one", counters: { audioCompletedTurnCount: 1 } });
    r.observeProduct({ ...ready, atMs: 5100, completedTurnId: "one", counters: { audioCompletedTurnCount: 1 } });
    now = 6000; r.observeUsage({ kind: "provider_closed", seconds: 15 }); await r.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject({ acceptedSourceSpeechMs: 5000, completedSourceSpeechMs: 5000, counters: { audioCompletedTurnCount: 1 } });
  });
  it("subtracts the previous provider's conversation counters without duplicating the engine", async () => {
    const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
    const r = new UsageReporter("next", "c", out, { now: () => 0, automatic: false, initial: { ...ready, counters: { audioCompletedTurnCount: 3 } } });
    r.observeProduct({ ...ready, counters: { audioCompletedTurnCount: 4 } }); r.observeUsage({ kind: "local_close_unconfirmed" }); await r.idle();
    expect(out.enqueue.mock.calls.at(-1)![2].app.counters.audioCompletedTurnCount).toBe(1);
  });
});

it("takes terminal product counters after teardown callbacks without extending the measured duration", async () => {
  let now = 0;
  const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
  const r = new UsageReporter("id", "c", out, { now: () => now, automatic: false, initial: ready });
  now = 10000; r.observeUsage({ kind: "local_close_unconfirmed" });
  now = 10001; r.observeProduct({ ...ready, atMs: now, state: "error", counters: { failedTurnCount: 1 } });
  await r.idle();
  expect(out.enqueue.mock.calls.at(-1)![2].app).toMatchObject({ activeInterpreterMs: 10000, appMetricsFinalized: true, counters: { failedTurnCount: 1 } });
});

it("measures new counters from a fresh attempt baseline without changing legacy reports", async () => {
  const out = { enqueue: vi.fn().mockResolvedValue(undefined), finishProducer: vi.fn(), noProvider: vi.fn() };
  const old = new UsageReporter("old", "conversation", out, { now: () => 0, automatic: false, initial: ready });
  old.observeUsage({ kind: "local_close_unconfirmed" }); await old.idle();
  const legacy = structuredClone(out.enqueue.mock.calls[0]![2]);
  const next = new UsageReporter("new", "conversation", out, { now: () => 0, automatic: false,
    initial: { ...ready, counters: { noObservedOutputDeadlineCount: 3, attributionRevokedCount: 0 } } });
  next.observeProduct({ ...ready, counters: { noObservedOutputDeadlineCount: 4 } });
  next.observeUsage({ kind: "checkpoint", seconds: 15 }); await next.idle();
  const intermediate = structuredClone(out.enqueue.mock.calls.at(-1)![2]);
  next.observeProduct({ ...ready, counters: { noObservedOutputDeadlineCount: 4, attributionRevokedCount: 1 } });
  next.observeUsage({ kind: "local_close_unconfirmed" }); await next.idle();
  const final = out.enqueue.mock.calls.at(-1)![2];
  expect(final.app.counters).toEqual({ noObservedOutputDeadlineCount: 1, attributionRevokedCount: 1 });
  expect(final.app.activityReportSeq).toBe(2);
  expect(intermediate.app.counters).toEqual({ noObservedOutputDeadlineCount: 1, attributionRevokedCount: 0 });
  expect(out.enqueue.mock.calls[0]![2]).toEqual(legacy);
  expect(legacy.app.counters).toEqual({});
  old.observeProduct({ ...ready, counters: { noObservedOutputDeadlineCount: 0 } });
  old.observeUsage({ kind: "provider_closed", seconds: 15 }); await old.idle();
  expect(out.enqueue.mock.calls.at(-1)![2].app).toBeUndefined();
});
