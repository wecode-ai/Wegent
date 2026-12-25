// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCollaborationTranslator } from "../i18n";
import { RuntimeTokenMetricsIndicator } from "./RuntimeTokenMetricsIndicator";
import type { RuntimeTokenMetricsSnapshot } from "@wegent/chat-core/runtime-token-metrics";

const baseSnapshot: RuntimeTokenMetricsSnapshot = {
  speed: {
    tokensPerSecond: 27,
    peak: 32.4,
    recent: [
      { call: 1, tokensPerSecond: 21.6, estimated: false },
      { call: 2, tokensPerSecond: 32.4, estimated: false },
    ],
    measuredCalls: 2,
    fallbackCalls: 0,
  },
  averageTimeToFirstTokenMs: 800,
  usage: {
    cacheHitPercent: 99.06,
    cachedInputTokens: 26_932_864,
    uncachedInputTokens: 254_574,
    outputTokens: 169_803,
    callCount: 2,
  },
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

it("keeps only speed and cache hit in the summary", async () => {
  await render(baseSnapshot);

  expect(query("runtime-token-summary")?.textContent).toBe(
    "32 tok/s · 缓存 99%",
  );
  expect(
    query("runtime-token-metrics-trigger")?.getAttribute("aria-label"),
  ).toBe("本任务模型统计：32 tok/s · 缓存 99%");
});

it("shows a cache-only summary without a dash when speed is unavailable", async () => {
  await render({
    ...baseSnapshot,
    speed: null,
    averageTimeToFirstTokenMs: null,
  });

  expect(query("runtime-token-summary")?.textContent).toBe("缓存 99%");
  await act(async () => query("runtime-token-metrics-trigger")!.click());
  const popover = query("runtime-token-metrics-popover");
  expect(popover?.textContent).toContain("缓存命中");
  expect(popover?.textContent).not.toContain("输出速度");
  expect(popover?.textContent).not.toContain("—");
});

it("hides the indicator when no completed-call metric exists", async () => {
  await render({
    speed: null,
    averageTimeToFirstTokenMs: null,
    usage: null,
    updatedAt: 1,
  });

  expect(query("runtime-token-metrics-trigger")).toBeNull();
});

it("shows performance and usage without duplicating context occupancy", async () => {
  await render(baseSnapshot);
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const popover = query("runtime-token-metrics-popover");
  expect(popover?.textContent).toContain("本任务统计");
  expect(popover?.textContent).toContain("已完成 2 次调用");
  expect(popover?.textContent).toContain("任务平均");
  expect(popover?.textContent).toContain("27 tok/s");
  expect(popover?.textContent).toContain("实测峰值");
  expect(popover?.textContent).toContain("最近一次");
  expect(popover?.textContent).toContain("最近 2 次调用");
  const details = query("runtime-token-metrics-details")!;
  expect(details.parentElement?.hasAttribute("open")).toBe(false);
  await act(async () => details.click());
  expect(details.parentElement?.hasAttribute("open")).toBe(true);
  expect(popover?.textContent).toContain("输出速度");
  expect(popover?.textContent).toContain("32 tok/s");
  expect(popover?.textContent).toContain("平均首字等待");
  expect(popover?.textContent).toContain("0.8 秒");
  expect(popover?.textContent).toContain("统计明细");
  expect(popover?.textContent).toContain("缓存读取");
  expect(popover?.textContent).toContain("26.9m");
  expect(popover?.textContent).toContain("未缓存输入");
  expect(popover?.textContent).toContain("输出");
  expect(popover?.textContent).not.toContain("上下文");
  expect(popover?.textContent).not.toContain("剩余");
  expect(popover?.textContent).not.toContain("压缩");
  expect(popover?.textContent).not.toContain("最近一次调用");
  expect(popover?.textContent).not.toContain("最近 1 秒");
  expect(query("runtime-token-metrics-note")?.textContent).toBe(
    "实测输出速度不含首字等待、工具执行和空闲时间。",
  );
});

it("shows a fallback note when some calls used request time", async () => {
  await render({
    ...baseSnapshot,
    speed: {
      ...baseSnapshot.speed!,
      fallbackCalls: 1,
      recent: [
        { call: 1, tokensPerSecond: 32.4, estimated: false },
        { call: 2, tokensPerSecond: 21.6, estimated: true },
      ],
    },
  });
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const chart = query("runtime-token-metrics-history")!;
  expect(chart.getAttribute("aria-valuetext")).toBe("#2 · 22 tok/s 估算");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(chart, "0");
    chart.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(chart.getAttribute("aria-valuetext")).toBe("#1 · 32 tok/s");
  expect(query("runtime-token-summary")?.textContent).toContain("22 tok/s");
  expect(query("runtime-token-metrics-fallback-note")?.textContent).toBe(
    "其中 1 次按完整请求时间估算。",
  );
});

it("selects the middle sample when hovering the center of an offset chart", async () => {
  await render({
    ...baseSnapshot,
    speed: {
      ...baseSnapshot.speed!,
      measuredCalls: 5,
      recent: [106, 198, 156, 82, 139].map((tokensPerSecond, index) => ({
        call: index + 1,
        tokensPerSecond,
        estimated: false,
      })),
    },
    usage: { ...baseSnapshot.usage!, callCount: 5 },
  });
  await act(async () => query("runtime-token-metrics-trigger")!.click());
  const chart = query("runtime-token-metrics-history")!;
  chart.getBoundingClientRect = () => new DOMRect(540, 630, 190, 64);
  await act(async () => {
    chart.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 635 }),
    );
  });
  expect(chart.getAttribute("aria-valuetext")).toBe("#3 · 156 tok/s");
});

it("keeps an explicit zero cache hit visible", async () => {
  await render({
    ...baseSnapshot,
    usage: { ...baseSnapshot.usage!, cacheHitPercent: 0, cachedInputTokens: 0 },
  });

  expect(query("runtime-token-summary")?.textContent).toContain("缓存 0%");
});

it.each([
  [99.06, "99%"],
  [99.5, "99.5%"],
  [99.995, "99.995%"],
  [99.999996, "99.999%"],
  [100, "100%"],
])(
  "formats %s%% cache hits without rounding to a false 100%%",
  async (value, label) => {
    await render({
      ...baseSnapshot,
      usage: { ...baseSnapshot.usage!, cacheHitPercent: value },
    });

    expect(query("runtime-token-summary")?.textContent).toContain(
      `缓存 ${label}`,
    );
  },
);

it("opens above the metric trigger aligned to the end", async () => {
  await render(baseSnapshot);
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const popover = query("runtime-token-metrics-popover");
  expect(popover).not.toBeNull();
  expect(popover?.getAttribute("data-side")).toBe("top");
  expect(popover?.getAttribute("data-align")).toBe("end");
});

it("keeps the English summary and popover concise", async () => {
  await renderEnglish(baseSnapshot);

  expect(query("runtime-token-summary")?.textContent).toBe(
    "32 tok/s · 99% cache",
  );
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "Task statistics",
  );
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "Completed calls: 2",
  );
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "Average first token wait",
  );
  expect(query("runtime-token-metrics-note")?.textContent).toBe(
    "Output speed (measured) excludes first-token wait, tool execution, and idle time.",
  );
});
