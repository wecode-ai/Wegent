// @vitest-environment jsdom
import { act } from "react";
import { setupTestRoot } from '../test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ComposerToolbar } from "./ComposerToolbar";
import { createCollaborationTranslator } from "../i18n";

let resize: ResizeObserverCallback;

beforeEach(() => {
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
  vi.unstubAllGlobals();
});

const view = setupTestRoot('sync')

test("hides secondary status actions before hiding the model selector", () => {
  view.renderSync(
    <ComposerToolbar
      translate={createCollaborationTranslator('zh-CN')}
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
      renderModelSelector={() => <span data-testid="model-action">model</span>}
    />
  );

  const setWidth = (width: number) =>
    act(() =>
      resize(
        [{ contentRect: { width } } as ResizeObserverEntry],
        {} as ResizeObserver,
      ),
    );

  setWidth(670);
  expect(view.queryByTestId('status-action')).not.toBeNull();
  expect(view.queryByTestId('model-action')).not.toBeNull();
  expect(
    view.queryByTestId('composer-toolbar')?.getAttribute('data-low-priority-status-actions')
  ).toBe('visible');

  const status = view.queryByTestId('status-action');
  setWidth(0);
  expect(view.queryByTestId('status-action')).toBe(status);

  setWidth(639);
  expect(view.queryByTestId('status-action')).toBeNull();
  expect(view.queryByTestId('model-action')).not.toBeNull();
  expect(
    view.queryByTestId('composer-toolbar')?.getAttribute('data-low-priority-status-actions')
  ).toBe('hidden');

  // Back above the threshold: the status action returns.
  setWidth(670);
  expect(view.queryByTestId('status-action')).not.toBeNull();
  expect(
    view.queryByTestId('composer-toolbar')?.getAttribute('data-low-priority-status-actions')
  ).toBe('visible');
});

test("renders and cancels the Swarm mode pill when swarmModeActive is true", () => {
  const onClearSwarmMode = vi.fn();
  view.renderSync(
    <ComposerToolbar
      translate={createCollaborationTranslator('zh-CN')}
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
    />
  );

  const pill = view.queryByTestId('swarm-mode-pill');
  expect(pill).not.toBeNull();
  expect(pill?.textContent).toContain("蜂群模式");

  const cancel = view.queryByTestId<HTMLButtonElement>('cancel-swarm-mode-button');
  expect(cancel).not.toBeNull();
  act(() => cancel!.click());
  expect(onClearSwarmMode).toHaveBeenCalledTimes(1);
});
