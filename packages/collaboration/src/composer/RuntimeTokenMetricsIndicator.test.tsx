// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCollaborationTranslator } from "../i18n";
import { RuntimeTokenMetricsIndicator } from "./RuntimeTokenMetricsIndicator";
import type { RuntimeTokenMetricsSnapshot } from "@wegent/chat-core/runtime-token-metrics";

const baseSnapshot: RuntimeTokenMetricsSnapshot = {
  turnId: "turn-1",
  phase: "streaming",
  outputStarted: true,
  tokensPerSecond: 32.4,
  cacheHitPercent: 99.06,
  cachedInputTokens: 26_932_864,
  uncachedInputTokens: 254_574,
  outputTokens: 169_803,
  updatedAt: 1,
};

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function render(snapshot: RuntimeTokenMetricsSnapshot) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <RuntimeTokenMetricsIndicator
        snapshot={snapshot}
        translate={createCollaborationTranslator("zh-CN")}
      />,
    ),
  );
}

async function renderEnglish(snapshot: RuntimeTokenMetricsSnapshot) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <RuntimeTokenMetricsIndicator
        snapshot={snapshot}
        translate={createCollaborationTranslator("en")}
      />,
    ),
  );
}

function query(testId: string) {
  return document.querySelector<HTMLElement>('[data-testid="' + testId + '"]');
}

it("keeps only output speed and cache hit in the summary", async () => {
  await render(baseSnapshot);

  expect(query("runtime-token-summary")?.textContent).toBe(
    "~32 tok/s · 缓存命中 99%",
  );
  expect(document.body.textContent).not.toContain("TTFT");
  expect(document.body.textContent).not.toContain("本轮平均");
});

it("keeps an explicit zero cache hit visible", async () => {
  await render({ ...baseSnapshot, cacheHitPercent: 0, cachedInputTokens: 0 });

  expect(query("runtime-token-summary")?.textContent).toContain("缓存命中 0%");
});

it("shows a waiting state before the first model output", async () => {
  await render({
    ...baseSnapshot,
    outputStarted: false,
  });

  expect(query("runtime-token-summary")?.textContent).toBe("— · 缓存命中 99%");
  await act(async () => query("runtime-token-metrics-trigger")!.click());
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "等待模型首个输出",
  );
});

it("shows a measuring state during the first 250ms of output", async () => {
  await render({ ...baseSnapshot, tokensPerSecond: null });

  expect(query("runtime-token-summary")?.textContent).toBe(
    "测速中 · 缓存命中 99%",
  );
  await act(async () => query("runtime-token-metrics-trigger")!.click());
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "正在计算输出速度",
  );
});

it("shows an explicit zero speed while the turn is still running", async () => {
  await render({ ...baseSnapshot, tokensPerSecond: 0 });

  expect(query("runtime-token-summary")?.textContent).toBe(
    "0 tok/s · 缓存命中 99%",
  );
});

it.each([
  [99.06, "99%"],
  [99.5, "99.5%"],
  [99.95, "99.95%"],
  [99.995, "99.995%"],
  [99.999996, "99.999%"],
  [100, "100%"],
])(
  "formats %s%% cache hits without rounding to a false 100%%",
  async (value, label) => {
    await render({ ...baseSnapshot, cacheHitPercent: value });

    expect(query("runtime-token-summary")?.textContent).toContain(
      `缓存命中 ${label}`,
    );
  },
);

it("shows token details only in the popover", async () => {
  await render(baseSnapshot);
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const popover = query("runtime-token-metrics-popover");
  expect(popover?.textContent).toContain("缓存读取");
  expect(popover?.textContent).toContain("26.9m");
  expect(popover?.textContent).toContain("未缓存输入");
  expect(popover?.textContent).toContain("输出");
  expect(query("runtime-token-summary")?.textContent).not.toContain("26.9m");
});

it("opens above the metric trigger aligned to the end", async () => {
  await render(baseSnapshot);
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const popover = query("runtime-token-metrics-popover");
  expect(popover).not.toBeNull();
  expect(popover?.getAttribute("data-side")).toBe("top");
  expect(popover?.getAttribute("data-align")).toBe("end");
});

it("keeps the English summary and popover copy concise", async () => {
  await renderEnglish(baseSnapshot);

  expect(query("runtime-token-summary")?.textContent).toBe(
    "~32 tok/s · 99% cache hit",
  );
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "Latest call",
  );
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "About 32 tok/s",
  );
  expect(query("runtime-token-metrics-note")?.textContent).toBe(
    "Estimated over the last second.",
  );
});
