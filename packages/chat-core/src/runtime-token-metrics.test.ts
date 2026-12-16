import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  beginRuntimeTokenMetrics,
  formatCacheHitPercent,
  clearRuntimeTokenMetrics,
  clearRuntimeTokenMetricsForTests,
  getRuntimeTokenMetrics,
  recordRuntimeTokenOutput,
  recordRuntimeTokenUsage,
  resetRuntimeTokenMetricsOutputWindow,
  resumeRuntimeTokenMetrics,
  setRuntimeTokenMetricsCollectionEnabled,
  settleRuntimeTokenMetrics,
  subscribeRuntimeTokenMetrics,
} from "./runtime-token-metrics";
import type { RuntimeContextUsage } from "./runtime";

const address = { deviceId: "device-1", taskId: "task-1" };

function usage({
  input = 100,
  cached = 0,
  output = 20,
}: {
  input?: number;
  cached?: number;
  output?: number;
} = {}): RuntimeContextUsage {
  const breakdown = {
    totalTokens: input + output,
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    reasoningOutputTokens: 0,
  };
  return {
    total: breakdown,
    last: breakdown,
    modelContextWindow: 100_000,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  setRuntimeTokenMetricsCollectionEnabled(true);
  subscribeRuntimeTokenMetrics(address, () => {})();
});
afterEach(() => {
  vi.useRealTimers();
  clearRuntimeTokenMetricsForTests();
});

function watch(target = address) {
  return subscribeRuntimeTokenMetrics(target, () => {});
}

describe("runtime token metrics", () => {
  test("publishes an initial speed estimate after 250ms", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    for (let index = 0; index < 5; index += 1) {
      recordRuntimeTokenOutput(
        identity,
        { text: "abcdefgh", reasoning: "" },
        index * 50,
      );
    }
    vi.setSystemTime(270);
    vi.advanceTimersByTime(250);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      outputStarted: true,
      tokensPerSecond: expect.any(Number),
    });
    stop();
  });

  test("replaces a pending usage timer with the earlier first-output sample", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(identity, usage(), 10);
    recordRuntimeTokenOutput(identity, { text: "abcdefgh", reasoning: "" }, 20);

    vi.advanceTimersByTime(270);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeGreaterThan(0);
    stop();
  });

  test("estimates large deltas from a bounded sample instead of scanning every character", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(2_000_000), reasoning: "" },
      20,
    );
    vi.setSystemTime(270);
    vi.advanceTimersByTime(250);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBe(3_000);
    stop();
  });

  test("shows zero after idle and does not carry old output into the next second", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    for (let index = 0; index < 20; index += 1) {
      recordRuntimeTokenOutput(
        identity,
        { text: "中", reasoning: "" },
        index * 50,
      );
    }
    vi.advanceTimersByTime(2_000);
    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBe(0);

    recordRuntimeTokenOutput(identity, { text: "中", reasoning: "" }, 2_000);
    vi.setSystemTime(2_000);
    vi.advanceTimersByTime(250);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeCloseTo(0, 5);
    stop();
  });

  test("returns zero after one second without output and retains the last positive value after settling", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, usage({ input: 100, cached: 99 }), 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "abcdefgh", reasoning: "" },
      100,
    );
    vi.advanceTimersByTime(1_250);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBe(0);

    settleRuntimeTokenMetrics(identity, 1_200);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: expect.any(Number),
      cacheHitPercent: 99,
      cachedInputTokens: 99,
      uncachedInputTokens: 1,
      outputTokens: 20,
    });
    stop();
  });

  test("estimates settled speed when a short model call ends before the first live sample", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "OK", reasoning: "" }, 10);
    recordRuntimeTokenOutput(
      identity,
      { text: "OK", reasoning: "", contentMode: "snapshot" },
      50,
    );
    recordRuntimeTokenUsage(identity, usage({ output: 2 }), 51);

    settleRuntimeTokenMetrics(identity, 52);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: 50,
    });
    stop();
  });

  test("does not retain completion timing from an earlier model call in the same turn", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "abcdefgh", reasoning: "" }, 0);
    vi.advanceTimersByTime(250);
    recordRuntimeTokenOutput(
      identity,
      { text: "abcdefgh", reasoning: "", contentMode: "snapshot" },
      300,
    );
    recordRuntimeTokenUsage(identity, usage({ output: 2 }), 310);

    vi.setSystemTime(500);
    resetRuntimeTokenMetricsOutputWindow(identity, 500);
    recordRuntimeTokenOutput(identity, { text: "OK", reasoning: "" }, 600);
    recordRuntimeTokenOutput(
      identity,
      { text: "OK", reasoning: "", contentMode: "snapshot" },
      800,
    );
    recordRuntimeTokenUsage(identity, usage({ output: 2 }), 800);
    settleRuntimeTokenMetrics(identity, 801);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: 10,
    });
    stop();
  });

  test("resets the speed window when a new model call starts", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "abcdefgh", reasoning: "" }, 0);
    vi.setSystemTime(500);
    resetRuntimeTokenMetricsOutputWindow(identity, 500);
    vi.setSystemTime(1_500);
    recordRuntimeTokenOutput(identity, { text: "中中", reasoning: "" }, 1_500);
    vi.setSystemTime(1_750);
    vi.advanceTimersByTime(250);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeCloseTo(4, 5);
    stop();
  });

  test("computes cache hits from input tokens when input includes cached tokens", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 254_574, cached: 26_932_864, output: 169_803 }),
      100,
    );
    vi.advanceTimersByTime(2_000);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      cacheHitPercent: expect.closeTo(99.06, 1),
      cachedInputTokens: 26_932_864,
      uncachedInputTokens: 254_574,
      outputTokens: 169_803,
    });
    stop();
  });

  test("treats usage without cached input as a full miss", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 100, cached: 0, output: 20 }),
      100,
    );
    vi.advanceTimersByTime(2_000);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      cacheHitPercent: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 100,
      outputTokens: 20,
    });
    stop();
  });

  test("keeps an explicit zero cache hit visible", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(identity, usage({ input: 100, cached: 0 }), 100);
    vi.advanceTimersByTime(2_000);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      cacheHitPercent: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 100,
    });
    stop();
  });

  test("ignores completed snapshots when estimating speed", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      {
        text: "full completed response",
        reasoning: "",
        contentMode: "snapshot",
      },
      100,
    );

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeNull();
    stop();
  });

  test("tracks a new turn without a listener but keeps the client empty", () => {
    const identity = { address, turnId: "turn-1" };
    // The turn is tracked so a later mount does not show the previous turn, but
    // sampling still needs a listener.
    expect(beginRuntimeTokenMetrics(identity, null, 0)).toBe(true);
    recordRuntimeTokenOutput(identity, { text: "ignored", reasoning: "" }, 100);
    recordRuntimeTokenUsage(identity, usage(), 100);

    expect(getRuntimeTokenMetrics(address)).toBeNull();
  });

  test("drops a stale settled snapshot when the next turn starts unobserved", () => {
    const settled = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(settled, null, 0);
    recordRuntimeTokenUsage(settled, usage({ input: 100, cached: 90 }), 100);
    settleRuntimeTokenMetrics(settled, 200);
    stop();
    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      turnId: "turn-1",
      phase: "settled",
    });

    beginRuntimeTokenMetrics({ address, turnId: "turn-2" }, null, 300);
    expect(getRuntimeTokenMetrics(address)).toBeNull();
  });

  test("rejects late usage for a turn that is no longer active", () => {
    const stop = watch();
    beginRuntimeTokenMetrics({ address, turnId: "turn-2" }, null, 0);
    recordRuntimeTokenUsage(
      { address, turnId: "turn-1" },
      usage({ input: 100, cached: 100 }),
      100,
    );

    expect(getRuntimeTokenMetrics(address)?.cacheHitPercent).toBeNull();
    stop();
  });

  test("replaces the visible snapshot on the next turn and clears it", () => {
    const stop = watch();
    beginRuntimeTokenMetrics({ address, turnId: "turn-1" }, null, 0);
    recordRuntimeTokenUsage(
      { address, turnId: "turn-1" },
      usage({ input: 100, cached: 100 }),
      100,
    );
    settleRuntimeTokenMetrics({ address, turnId: "turn-1" }, 200);
    beginRuntimeTokenMetrics({ address, turnId: "turn-2" }, null, 300);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      turnId: "turn-2",
      cacheHitPercent: null,
    });
    clearRuntimeTokenMetrics(address);
    expect(getRuntimeTokenMetrics(address)).toBeNull();
    stop();
  });

  test("keeps the settled snapshot when no indicator is listening", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "streamed text", reasoning: "" },
      100,
    );
    recordRuntimeTokenUsage(identity, usage({ input: 100, cached: 50 }), 200);
    stop();
    settleRuntimeTokenMetrics(identity, 300);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      turnId: "turn-1",
      phase: "settled",
      cacheHitPercent: 50,
    });
  });

  test.each([
    [99.06, "99"],
    [99.5, "99.5"],
    [99.995, "99.995"],
    [99.999996, "99.999"],
    [100, "100"],
    [null, null],
  ])(
    "formats %s%% cache hits without rounding to a false 100%%",
    (value, label) => {
      expect(formatCacheHitPercent(value)).toBe(label);
    },
  );

  test("keeps the last positive speed when a follow-up call produces nothing", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      0,
    );
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      600,
    );
    vi.advanceTimersByTime(1_000);
    const measured = getRuntimeTokenMetrics(address)?.tokensPerSecond;
    expect(measured).toBeGreaterThan(0);

    // The provider starts a second model call, then the turn is cancelled
    // before that call emits any output.
    resetRuntimeTokenMetricsOutputWindow(identity, 1_200);
    settleRuntimeTokenMetrics(identity, 1_400);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: measured,
    });
    stop();
  });

  test("keeps a single pending publish across a burst of deltas", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    const snapshots: number[] = [];
    const listener = vi.fn(() => {
      const snapshot = getRuntimeTokenMetrics(address);
      if (snapshot) snapshots.push(snapshot.updatedAt);
    });
    const stopExtra = subscribeRuntimeTokenMetrics(address, listener);
    beginRuntimeTokenMetrics(identity, null, 0);

    // A hundred deltas inside the first 100ms share the same 250ms first-sample
    // deadline, so none of them may reschedule the pending publish.
    for (let index = 0; index < 100; index += 1) {
      vi.advanceTimersByTime(1);
      recordRuntimeTokenOutput(
        identity,
        { text: "ab", reasoning: "" },
        index + 1,
      );
    }
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(200);
    expect(snapshots.length).toBeGreaterThan(0);
    stopExtra();
    stop();
  });

  test("publishes the waiting state when a model call window resets", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      0,
    );
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      600,
    );
    vi.advanceTimersByTime(1_000);
    expect(getRuntimeTokenMetrics(address)?.outputStarted).toBe(true);

    resetRuntimeTokenMetricsOutputWindow(identity, 1_200);

    const reset = getRuntimeTokenMetrics(address);
    expect(reset).toMatchObject({ phase: "streaming", outputStarted: false });
    expect(reset?.tokensPerSecond).toBeNull();
    stop();
  });

  test("keeps a bucket whose interval still overlaps the trailing window", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    vi.advanceTimersByTime(1_249);
    // Two deltas: one opens the bucket at 1_000ms, the later one at 1_900ms
    // opens the bucket at 1_750ms. The pending publish stays at 2_249ms.
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      1_249,
    );
    vi.advanceTimersByTime(1_900 - 1_249);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      1_900,
    );
    vi.advanceTimersByTime(2_249 - 1_900);

    const snapshot = getRuntimeTokenMetrics(address);
    expect(snapshot?.updatedAt).toBe(2_249);
    // At 2_249ms the window starts at 1_249ms, so the 1_000ms bucket has
    // "started" but its 1_000-1_250ms interval still overlaps. Pruning on the
    // bucket start alone drops its tokens and halves the reported rate.
    expect(snapshot?.tokensPerSecond).toBe(20);
    stop();
  });

  test("does not reuse a previous call's usage for the new call speed", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      0,
    );
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      600,
    );
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 100, cached: 0, output: 500 }),
      700,
    );
    vi.advanceTimersByTime(1_000);
    const firstCall = getRuntimeTokenMetrics(address)?.tokensPerSecond;
    expect(firstCall).toBeGreaterThan(0);

    // A second call emits one delta and is cancelled before its own usage
    // arrives. Dividing the previous call's 500 output tokens by this call's
    // elapsed time would report a bogus 3000 tok/s.
    resetRuntimeTokenMetricsOutputWindow(identity, 1_200);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      1_201,
    );
    settleRuntimeTokenMetrics(identity, 1_202);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: firstCall,
    });
    stop();
  });

  test("does not fabricate a speed when the call lasts zero milliseconds", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 100);
    // First delta, completion snapshot, usage and settlement all land in the
    // same millisecond, so there is no measurable duration.
    recordRuntimeTokenOutput(identity, { text: "ok", reasoning: "" }, 100);
    recordRuntimeTokenOutput(
      identity,
      { text: "ok", reasoning: "", contentMode: "snapshot" },
      100,
    );
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 100, cached: 60, output: 20 }),
      100,
    );
    settleRuntimeTokenMetrics(identity, 100);

    const settled = getRuntimeTokenMetrics(address);
    expect(settled?.tokensPerSecond).toBeNull();
    // The cache rate is still informative without a duration.
    expect(settled?.cacheHitPercent).toBe(60);
    stop();
  });

  test("keeps a short but measurable call's usage-based speed", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "ok", reasoning: "" }, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "ok", reasoning: "", contentMode: "snapshot" },
      40,
    );
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 100, cached: 0, output: 2 }),
      40,
    );
    settleRuntimeTokenMetrics(identity, 40);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBe(50);
    stop();
  });

  test("resumes a turn that started while collection was disabled", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    setRuntimeTokenMetricsCollectionEnabled(false);
    expect(beginRuntimeTokenMetrics(identity, null, 0)).toBe(false);
    setRuntimeTokenMetricsCollectionEnabled(true);

    expect(resumeRuntimeTokenMetrics(identity, null, 100)).toBe(true);
    recordRuntimeTokenUsage(identity, usage({ input: 100, cached: 40 }), 200);
    vi.advanceTimersByTime(2_000);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      turnId: "turn-1",
      cacheHitPercent: 40,
      cachedInputTokens: 40,
    });
    stop();
  });

  test("resuming an existing turn keeps its measurement", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      0,
    );
    recordRuntimeTokenOutput(
      identity,
      { text: "a".repeat(40), reasoning: "" },
      600,
    );
    vi.advanceTimersByTime(1_000);
    const measured = getRuntimeTokenMetrics(address)?.tokensPerSecond;
    expect(measured).toBeGreaterThan(0);

    resumeRuntimeTokenMetrics(identity, null, 1_100);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeGreaterThan(0);
    stop();
  });

  test("does not collect when the preference is disabled", () => {
    setRuntimeTokenMetricsCollectionEnabled(false);
    const identity = { address, turnId: "turn-1" };
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "ignored", reasoning: "" }, 100);

    expect(getRuntimeTokenMetrics(address)).toBeNull();
  });
});
