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

  setWidth(670);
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

  const status = container.querySelector('[data-testid="status-action"]');
  setWidth(0);
  expect(container.querySelector('[data-testid="status-action"]')).toBe(status);

  setWidth(639);
  expect(container.querySelector('[data-testid="status-action"]')).toBeNull();
  expect(
    container.querySelector('[data-testid="model-action"]'),
  ).not.toBeNull();
  expect(
    container
      .querySelector('[data-testid="composer-toolbar"]')
      ?.getAttribute("data-low-priority-status-actions"),
  ).toBe("hidden");

  // Back above the threshold: the status action returns.
  setWidth(670);
  expect(
    container.querySelector('[data-testid="status-action"]'),
  ).not.toBeNull();
  expect(
    container
      .querySelector('[data-testid="composer-toolbar"]')
      ?.getAttribute("data-low-priority-status-actions"),
  ).toBe("visible");
});

test("renders and cancels the Swarm mode pill when swarmModeActive is true", () => {
  const onClearSwarmMode = vi.fn();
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
        swarmModeActive
        onClearSwarmMode={onClearSwarmMode}
        renderModelSelector={() => null}
      />,
    ),
  );

  const pill = container.querySelector('[data-testid="swarm-mode-pill"]');
  expect(pill).not.toBeNull();
  expect(pill?.textContent).toContain("蜂群模式");

  const cancel = container.querySelector<HTMLButtonElement>(
    '[data-testid="cancel-swarm-mode-button"]',
  );
  expect(cancel).not.toBeNull();
  act(() => cancel!.click());
  expect(onClearSwarmMode).toHaveBeenCalledTimes(1);
});
