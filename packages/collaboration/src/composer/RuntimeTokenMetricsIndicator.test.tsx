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

async function renderInComposer(snapshot: RuntimeTokenMetricsSnapshot) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <div data-testid="project-chat-composer" data-composer-anchor="true">
        <RuntimeTokenMetricsIndicator
          snapshot={snapshot}
          translate={createCollaborationTranslator("zh-CN")}
        />
      </div>,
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

it("shows a measuring state until the first speed sample is ready", async () => {
  await render({ ...baseSnapshot, tokensPerSecond: null });

  expect(query("runtime-token-summary")?.textContent).toBe(
    "测速中 · 缓存命中 99%",
  );
  await act(async () => query("runtime-token-metrics-trigger")!.click());
  expect(query("runtime-token-metrics-popover")?.textContent).toContain(
    "正在计算输出速度",
  );
});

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

it("anchors the popover to the enclosing composer surface", async () => {
  await renderInComposer(baseSnapshot);
  await act(async () => query("runtime-token-metrics-trigger")!.click());

  const popover = query("runtime-token-metrics-popover");
  expect(popover).not.toBeNull();
  expect(popover?.getAttribute("data-side")).toBe("top");
  expect(popover?.getAttribute("data-align")).toBe("end");
});
