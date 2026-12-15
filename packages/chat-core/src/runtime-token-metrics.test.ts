import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  beginRuntimeTokenMetrics,
  clearRuntimeTokenMetrics,
  clearRuntimeTokenMetricsForTests,
  getRuntimeTokenMetrics,
  recordRuntimeTokenOutput,
  recordRuntimeTokenUsage,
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
  test("estimates streaming output speed from a rolling window", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    for (let index = 0; index < 4; index += 1) {
      recordRuntimeTokenOutput(
        identity,
        { text: "abcdefghijkl", reasoning: "" },
        100 + index * 500,
      );
    }
    recordRuntimeTokenUsage(identity, usage(), 1_600);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeGreaterThan(0);
    stop();
  });

  test("keeps a speed estimate when output arrives in many small deltas", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    for (let index = 0; index < 100; index += 1) {
      recordRuntimeTokenOutput(
        identity,
        { text: "中", reasoning: "" },
        index * 20,
      );
    }
    recordRuntimeTokenUsage(identity, usage(), 2_000);

    expect(getRuntimeTokenMetrics(address)?.tokensPerSecond).toBeGreaterThan(0);
    stop();
  });

  test("retains the last valid speed and cache values after settling", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, usage({ input: 100, cached: 99 }), 0);
    recordRuntimeTokenOutput(
      identity,
      { text: "abcdefghijkl", reasoning: "" },
      100,
    );
    recordRuntimeTokenOutput(
      identity,
      { text: "abcdefghijkl", reasoning: "" },
      1_200,
    );
    settleRuntimeTokenMetrics(identity, 1_500);

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      phase: "settled",
      tokensPerSecond: expect.closeTo(5, 1),
      cacheHitPercent: 99,
      cachedInputTokens: 99,
      uncachedInputTokens: 1,
      outputTokens: 20,
    });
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

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      cacheHitPercent: expect.closeTo(99.06, 1),
      cachedInputTokens: 26_932_864,
      uncachedInputTokens: 254_574,
      outputTokens: 169_803,
    });
    stop();
  });

  test("computes cache hits from uncached input tokens in projected usage", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(
      identity,
      usage({ input: 254_574, cached: 26_932_864, output: 169_803 }),
      100,
    );

    expect(getRuntimeTokenMetrics(address)).toMatchObject({
      cacheHitPercent: expect.closeTo(99.06, 1),
      cachedInputTokens: 26_932_864,
      uncachedInputTokens: 254_574,
      outputTokens: 169_803,
    });
    stop();
  });

  test("keeps an explicit zero cache hit visible", () => {
    const identity = { address, turnId: "turn-1" };
    const stop = watch();
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenUsage(identity, usage({ input: 100, cached: 0 }), 100);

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

  test("does not collect output or overwrite turns without a listener", () => {
    const identity = { address, turnId: "turn-1" };
    expect(beginRuntimeTokenMetrics(identity, null, 0)).toBe(false);
    recordRuntimeTokenOutput(identity, { text: "ignored", reasoning: "" }, 100);
    recordRuntimeTokenUsage(identity, usage(), 100);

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

  test("does not collect when the preference is disabled", () => {
    setRuntimeTokenMetricsCollectionEnabled(false);
    const identity = { address, turnId: "turn-1" };
    beginRuntimeTokenMetrics(identity, null, 0);
    recordRuntimeTokenOutput(identity, { text: "ignored", reasoning: "" }, 100);

    expect(getRuntimeTokenMetrics(address)).toBeNull();
  });
});
