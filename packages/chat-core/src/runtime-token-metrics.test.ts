import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  beginRuntimeTokenMetrics,
  clearRuntimeTokenMetricsForTests,
  formatCacheHitPercent,
  getRuntimeTokenMetrics,
  recordRuntimeTokenOutput,
  recordRuntimeTokenOutputObserved,
  recordRuntimeTokenToolSettled,
  recordRuntimeTokenUsage,
  setRuntimeTokenMetricsCollectionEnabled,
  settleRuntimeTokenMetrics,
  startRuntimeTokenMetricsModelCall,
  subscribeRuntimeTokenMetrics,
} from "./runtime-token-metrics";
import type { RuntimeContextUsage } from "./runtime";

const address = { deviceId: "device-1", taskId: "task-1" };
const identity = { address, turnId: "turn-1" };

function breakdown(
  input: number,
  cached: number,
  output: number,
  reasoning = 0,
) {
  return {
    totalTokens: input + output,
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    reasoningOutputTokens: reasoning,
  };
}

function usage({
  lastInput = 100,
  lastCached = 0,
  lastOutput = 20,
  lastReasoning = 0,
  totalInput = lastInput,
  totalCached = lastCached,
  totalOutput = lastOutput,
  totalReasoning = lastReasoning,
}: {
  lastInput?: number;
  lastCached?: number;
  lastOutput?: number;
  lastReasoning?: number;
  totalInput?: number;
  totalCached?: number;
  totalOutput?: number;
  totalReasoning?: number;
} = {}): RuntimeContextUsage {
  return {
    total: breakdown(totalInput, totalCached, totalOutput, totalReasoning),
    last: breakdown(lastInput, lastCached, lastOutput, lastReasoning),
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

function recordCall({
  start,
  first,
  last,
  usageAt,
  usage: callUsage,
}: {
  start: number;
  first: number;
  last: number;
  usageAt: number;
  usage: RuntimeContextUsage;
}) {
  startRuntimeTokenMetricsModelCall(identity, start);
  recordRuntimeTokenOutput(identity, { text: "a", reasoning: "" }, first);
  recordRuntimeTokenOutput(identity, { text: "b", reasoning: "" }, last);
  recordRuntimeTokenUsage(identity, callUsage, usageAt);
}

describe("runtime token metrics", () => {
  test("retains the measured peak beyond the window and excludes faster estimates", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    for (let i = 0; i < 22; i++) {
      const start = i * 3000;
      recordCall({
        start,
        first: start + 100,
        last: start + (i === 21 ? 100 : i === 0 ? 600 : 1100),
        usageAt: start + (i === 21 ? 200 : 1200),
        usage: usage({ totalInput: (i + 1) * 100, totalOutput: (i + 1) * 20 }),
      });
    }
    const speed = getRuntimeTokenMetrics(address)!.speed!;
    expect(speed.peak).toBe(40);
    expect(speed.recent).toHaveLength(20);
    expect(speed.recent[0].call).toBe(3);
    expect(speed.recent.at(-1)).toEqual({
      call: 22,
      tokensPerSecond: 100,
      estimated: true,
    });
  });

  test("hides the metric until a completed call provides usage", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    expect(getRuntimeTokenMetrics(address)).toBeNull();

    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
    });

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      speed: {
        tokensPerSecond: expect.closeTo(100, 5),
        measuredCalls: 1,
        fallbackCalls: 0,
      },
      averageTimeToFirstTokenMs: 100,
      usage: {
        callCount: 1,
        cachedInputTokens: 900,
        uncachedInputTokens: 100,
        outputTokens: 100,
      },
    });
  });

  test("aggregates token and duration totals before dividing", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
    });

    recordRuntimeTokenToolSettled(identity, 2_000);
    recordCall({
      start: 2_000,
      first: 2_200,
      last: 4_200,
      usageAt: 4_300,
      usage: usage({
        lastInput: 1_000,
        lastCached: 500,
        lastOutput: 300,
        totalInput: 2_000,
        totalCached: 1_400,
        totalOutput: 400,
      }),
    });

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      speed: {
        tokensPerSecond: expect.closeTo(400 / 3, 5),
        measuredCalls: 2,
        fallbackCalls: 0,
      },
      averageTimeToFirstTokenMs: 150,
      usage: {
        callCount: 2,
        cachedInputTokens: 1_400,
        uncachedInputTokens: 600,
        outputTokens: 400,
        cacheHitPercent: expect.closeTo(70, 5),
      },
    });
  });

  test("does not include tool execution time in the next call", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
    });
    recordRuntimeTokenToolSettled(identity, 5_000);

    recordCall({
      start: 5_000,
      first: 5_100,
      last: 6_100,
      usageAt: 6_200,
      usage: usage({
        lastInput: 1_000,
        lastCached: 900,
        lastOutput: 200,
        totalInput: 2_000,
        totalCached: 1_800,
        totalOutput: 300,
      }),
    });

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      speed: {
        tokensPerSecond: expect.closeTo(150, 5),
        measuredCalls: 2,
      },
      averageTimeToFirstTokenMs: 100,
    });
  });

  test("uses request time for hidden reasoning and buffered bursts", () => {
    beginRuntimeTokenMetrics(identity, null, 100);
    recordCall({
      start: 100,
      first: 900,
      last: 1_000,
      usageAt: 1_050,
      usage: usage({
        lastInput: 100,
        lastOutput: 500,
        lastReasoning: 500,
      }),
    });

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(500 / 0.95, 5),
      measuredCalls: 1,
      fallbackCalls: 1,
    });

    recordRuntimeTokenToolSettled(identity, 2_000);
    recordCall({
      start: 2_000,
      first: 2_900,
      last: 3_000,
      usageAt: 3_050,
      usage: usage({
        lastInput: 100,
        lastOutput: 500,
        lastReasoning: 0,
        totalInput: 200,
        totalOutput: 1_000,
      }),
    });

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      measuredCalls: 2,
      fallbackCalls: 2,
      peak: null,
    });
  });

  test("uses full request time when output timing is missing and keeps speed for unmeasured calls", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
    });

    startRuntimeTokenMetricsModelCall(identity, 2_000);
    recordRuntimeTokenUsage(
      identity,
      usage({
        lastInput: 1_000,
        lastCached: 900,
        lastOutput: 29,
        totalInput: 2_000,
        totalCached: 1_800,
        totalOutput: 129,
      }),
      2_500,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(86, 5),
      measuredCalls: 2,
      fallbackCalls: 1,
    });

    startRuntimeTokenMetricsModelCall(identity, 3_000);
    recordRuntimeTokenUsage(
      identity,
      usage({
        lastInput: 1_000,
        lastCached: 900,
        lastOutput: 0,
        totalInput: 3_000,
        totalCached: 2_700,
        totalOutput: 129,
      }),
      3_100,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(86, 5),
      measuredCalls: 2,
      fallbackCalls: 1,
    });
    expect(getRuntimeTokenMetrics(address)?.usage).toMatchObject({
      callCount: 3,
      outputTokens: 129,
    });
  });

  test("uses request time when a complete tool output has no stream window", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutputObserved(identity, 500);
    recordRuntimeTokenUsage(
      identity,
      usage({ lastInput: 1_000, lastCached: 900, lastOutput: 29 }),
      600,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(29 / 0.6, 5),
      measuredCalls: 1,
      fallbackCalls: 1,
    });
  });

  test("keeps multiple tool outputs from one response in the same model call", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    startRuntimeTokenMetricsModelCall(identity, 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "first tool", reasoning: "" },
      100,
    );
    startRuntimeTokenMetricsModelCall(identity, 200);
    recordRuntimeTokenOutput(
      identity,
      { text: "second tool", reasoning: "" },
      1_000,
    );
    recordRuntimeTokenUsage(
      identity,
      usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
      1_100,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(100 / 0.9, 5),
      measuredCalls: 1,
      fallbackCalls: 0,
    });
  });

  test("does not extend decode time for repeated output snapshots", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    startRuntimeTokenMetricsModelCall(identity, 0);
    recordRuntimeTokenOutput(identity, { text: "a", reasoning: "" }, 100);
    recordRuntimeTokenOutput(identity, { text: "b", reasoning: "" }, 200);
    recordRuntimeTokenOutput(
      identity,
      { text: "ab", reasoning: "", contentMode: "snapshot" },
      900,
    );
    recordRuntimeTokenUsage(
      identity,
      usage({ lastInput: 100, lastCached: 0, lastOutput: 10 }),
      1_000,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(100, 5),
      measuredCalls: 1,
      fallbackCalls: 0,
    });
  });

  test("resets the next request start after usage closes with no open call", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(
      identity,
      usage({ lastInput: 100, lastCached: 0, lastOutput: 10 }),
      1_000,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toBeNull();
    expect(getRuntimeTokenMetrics(address)?.usage?.callCount).toBe(1);

    startRuntimeTokenMetricsModelCall(identity, 1_500);
    recordRuntimeTokenUsage(
      identity,
      usage({
        lastInput: 100,
        lastCached: 0,
        lastOutput: 29,
        totalInput: 200,
        totalCached: 0,
        totalOutput: 39,
      }),
      2_000,
    );

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(29, 5),
      measuredCalls: 1,
      fallbackCalls: 1,
    });
  });

  test("ignores repeated cumulative usage snapshots", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    const first = usage({
      lastInput: 1_000,
      lastCached: 900,
      lastOutput: 100,
    });
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: first,
    });
    recordRuntimeTokenUsage(identity, first, 1_300);

    expect(getRuntimeTokenMetrics(address)?.usage.callCount).toBe(1);
    expect(getRuntimeTokenMetrics(address)?.speed?.measuredCalls).toBe(1);
  });

  test('preserves active call timing when concurrency exceeds the history limit', () => {
    beginRuntimeTokenMetrics(identity, null, 0)
    recordRuntimeTokenOutputObserved(identity, 100)
    for (let i = 0; i < 64; i++) {
      beginRuntimeTokenMetrics({ address: { ...address, taskId: `other-${i}` }, turnId: 't' }, null, 200)
    }
    recordRuntimeTokenOutputObserved(identity, 1100)
    recordRuntimeTokenUsage(identity, usage({ lastInput: 1000, lastCached: 900, lastOutput: 100 }), 1200)
    expect(getRuntimeTokenMetrics(address)?.speed?.tokensPerSecond).toBeCloseTo(100, 5)
  })

  test("keeps task metrics across turns and settles without clearing them", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 1_000, lastCached: 900, lastOutput: 100 }),
    });
    settleRuntimeTokenMetrics(identity, 1_300);
    expect(getRuntimeTokenMetrics(address)?.speed?.tokensPerSecond).toBeCloseTo(
      100,
      5,
    );

    beginRuntimeTokenMetrics(
      { address, turnId: "turn-2" },
      usage({
        lastInput: 1_000,
        lastCached: 900,
        lastOutput: 100,
      }),
      1_400,
    );
    expect(getRuntimeTokenMetrics(address)?.speed?.tokensPerSecond).toBeCloseTo(
      100,
      5,
    );
  });

  test("keeps an explicit zero cache hit across calls", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 100,
      last: 1_100,
      usageAt: 1_200,
      usage: usage({ lastInput: 100, lastCached: 0, lastOutput: 20 }),
    });
    expect(getRuntimeTokenMetrics(address)?.usage?.cacheHitPercent).toBe(0);

    recordRuntimeTokenUsage(
      identity,
      usage({
        lastInput: 0,
        lastCached: 0,
        lastOutput: 20,
        totalInput: 100,
        totalCached: 0,
        totalOutput: 40,
      }),
      2_000,
    );
    expect(getRuntimeTokenMetrics(address)?.usage?.cacheHitPercent).toBe(0);
  });

  test("does not double count reasoning inside provider output tokens", () => {
    beginRuntimeTokenMetrics(identity, null, 0);
    recordCall({
      start: 0,
      first: 0,
      last: 1_000,
      usageAt: 1_100,
      usage: usage({
        lastInput: 100,
        lastOutput: 100,
        lastReasoning: 40,
      }),
    });

    expect(getRuntimeTokenMetrics(address)?.speed).toMatchObject({
      tokensPerSecond: expect.closeTo(100 / 1.1, 5),
    });
    expect(getRuntimeTokenMetrics(address)?.usage?.outputTokens).toBe(100);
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
});
