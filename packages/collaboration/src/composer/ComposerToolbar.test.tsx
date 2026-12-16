// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ComposerToolbar } from "./ComposerToolbar";
import { createCollaborationTranslator } from "../i18n";

let root: Root;
let container: HTMLDivElement;
let resize: ResizeObserverCallback;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("hides a low-priority metric action but keeps the model selector", () => {
  act(() =>
    root.render(
      <ComposerToolbar
        translate={createCollaborationTranslator("zh-CN")}
        canSend
        models={[]}
        selectedModel={null}
        selectedModelOptions={{}}
        isModelSelectionReady
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
        onFileSelect={vi.fn()}
        onSubmit={vi.fn()}
        statusActions={
          <span data-testid="runtime-token-metrics-trigger">~48 tok/s</span>
        }
        renderModelSelector={() => (
          <span data-testid="model-action">model</span>
        )}
      />,
    ),
  );

  const setWidth = (width: number) =>
    act(() =>
      resize(
        [{ contentRect: { width } } as ResizeObserverEntry],
        {} as ResizeObserver,
      ),
    );

  // Wide enough: the metric and the model selector both render.
  setWidth(1440);
  expect(
    container.querySelector('[data-testid="runtime-token-metrics-trigger"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="model-action"]'),
  ).not.toBeNull();

  // Narrower than the low-priority threshold: the metric disappears first.
  setWidth(679);
  expect(
    container.querySelector('[data-testid="runtime-token-metrics-trigger"]'),
  ).toBeNull();
  expect(
    container.querySelector('[data-testid="model-action"]'),
  ).not.toBeNull();

  // Back above the threshold: the metric returns.
  setWidth(1440);
  expect(
    container.querySelector('[data-testid="runtime-token-metrics-trigger"]'),
  ).not.toBeNull();
});

test("hides secondary status actions before hiding the model selector", () => {
  act(() =>
    root.render(
      <ComposerToolbar
        translate={createCollaborationTranslator("zh-CN")}
        canSend
        models={[]}
        selectedModel={null}
        selectedModelOptions={{}}
        isModelSelectionReady
        onSelectModel={vi.fn()}
        onSelectModelOption={vi.fn()}
        onFileSelect={vi.fn()}
        onSubmit={vi.fn()}
        statusActions={<span data-testid="status-action">status</span>}
        renderModelSelector={() => (
          <span data-testid="model-action">model</span>
        )}
      />,
    ),
  );

  const setWidth = (width: number) =>
    act(() =>
      resize(
        [{ contentRect: { width } } as ResizeObserverEntry],
        {} as ResizeObserver,
      ),
    );

  setWidth(710);
  expect(
    container.querySelector('[data-testid="status-action"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="model-action"]'),
  ).not.toBeNull();
  expect(
    container
      .querySelector('[data-testid="composer-toolbar"]')
      ?.getAttribute("data-low-priority-status-actions"),
  ).toBe("visible");

  setWidth(679);
  expect(container.querySelector('[data-testid="status-action"]')).toBeNull();
  expect(
    container.querySelector('[data-testid="model-action"]'),
  ).not.toBeNull();
  expect(
    container
      .querySelector('[data-testid="composer-toolbar"]')
      ?.getAttribute("data-low-priority-status-actions"),
  ).toBe("hidden");
});
