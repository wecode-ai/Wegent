// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelOptions, UnifiedModel } from "@wegent/chat-core/models";
import { localCodexModelSource } from '@wegent/chat-core/runtime-model-catalog'
import { createCollaborationTranslator } from "../i18n";
import { ModelSelector } from "./ModelSelector";
import { ReasoningSlider } from "./ReasoningSlider";
import { getControlsForModel, normalizeModelOptions } from "./model-ui";
import { selectedModelExecutionFields } from "./runtimeModelSelection";

let root: Root;
let container: HTMLDivElement;
const efforts = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

function model(reasoningEfforts = efforts): UnifiedModel {
  return {
    name: "gpt-6.1-sol",
    modelId: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    type: "runtime",
    provider: "local",
    config: {
      weworkModelKind: "codex-official",
      ui: {
        family: "codex-official",
        reasoningEfforts,
        defaultReasoningEffort: "high",
      },
    },
  };
}

function modelNamed(name: string, reasoningEfforts = efforts): UnifiedModel {
  return {
    ...model(reasoningEfforts),
    name,
    modelId: name,
    displayName: name,
  };
}

function element(id: string) {
  const target = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!target) throw new Error(`Missing control ${id}`);
  return target;
}

function FixedModelHarness({
  models,
  initialModel,
  initialOptions,
}: {
  models: UnifiedModel[];
  initialModel: UnifiedModel;
  initialOptions: ModelOptions;
}) {
  const [currentModel, setCurrentModel] = useState(initialModel);
  const [selection, setSelection] = useState(initialOptions);
  const [generation, setGeneration] = useState(0);
  return (
    <>
      <button
        data-testid="remount"
        onClick={() => setGeneration((value) => value + 1)}
      >
        Remount
      </button>
      <output data-testid="selection-state">
        {JSON.stringify({
          modelName: currentModel?.name,
          options: selection,
        })}
      </output>
      <ModelSelector
        key={generation}
        translate={createCollaborationTranslator("en")}
        isMobile={false}
        models={models}
        selectedModel={currentModel}
        selectedModelOptions={selection}
        disabled={false}
        onSelectModel={setCurrentModel}
        onSelectModelAndOptions={(model, options) => {
          setCurrentModel(model);
          setSelection(options);
        }}
        onSelectModelOption={(key, value) =>
          setSelection((current) => ({ ...current, [key]: value }))
        }
        onOpenModelSettings={vi.fn()}
      />
    </>
  );
}

function renderSelector(
  selectedModel: UnifiedModel,
  locale: "zh-CN" | "en",
  options: ModelOptions,
  persistentModeEnabled = false
) {
  function Harness() {
    const [selection, setSelection] = useState(options);
    const [generation, setGeneration] = useState(0);
    return (
      <>
        <button
          data-testid="remount"
          onClick={() => setGeneration((value) => value + 1)}
        >
          Remount
        </button>
        <ModelSelector
          key={generation}
          translate={createCollaborationTranslator(locale)}
          isMobile={false}
          persistentModeEnabled={persistentModeEnabled}
          models={[selectedModel]}
          selectedModel={selectedModel}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={vi.fn()}
          onSelectModelAndOptions={(_, next) =>
            setSelection(normalizeModelOptions(selectedModel, next))
          }
          onSelectModelOption={(key, value) =>
            setSelection((current) =>
              normalizeModelOptions(selectedModel, {
                ...current,
                [key]: value,
              }),
            )
          }
          onOpenModelSettings={vi.fn()}
        />
      </>
    );
  }
  act(() => root.render(<Harness />));
  act(() => element("model-selector-button").click());
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Catalog reasoning and independent recommended presets", () => {
  const astra = {
    ...modelNamed('gpt-6.3-astra'),
    ...localCodexModelSource({
      providerId: 'openai',
      providerName: 'ChatGPT',
      providerType: 'official',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'high', 'ultra', 'persistent'],
    }),
  }

  it('restores the fixed effort for a saved Persistent selection before opt-in', () => {
    renderSelector(astra, 'en', {
      reasoning: 'persistent',
      reasoningBeforePersistent: 'ultra',
      modelSelection: 'model',
    })
    expect(document.querySelector('[data-testid="model-persistent-mode-toggle"]')).toBeNull()
    expect(element('model-control-reasoning-track').getAttribute('aria-valuetext')).toBe('Ultra')
    expect(element('model-selector-button').textContent).toContain('Ultra')
  })

  it('keeps End on the highest effort and restores it after toggling and remounting', () => {
    renderSelector(astra, 'zh-CN', { reasoning: 'high', modelSelection: 'model' }, true)
    const track = element('model-control-reasoning-track')
    const toggle = element('model-persistent-mode-toggle')
    act(() => {
      track.focus()
      track.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    expect(track.getAttribute('aria-valuetext')).toBe('Ultra')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(element('model-selector-button').textContent).toContain('持续')
    expect(document.querySelector('[data-testid="model-control-reasoning-track"]')).toBeNull()
    act(() => element('remount').click())
    act(() => element('model-selector-button').click())
    act(() => element('model-persistent-mode-toggle').click())
    expect(element('model-control-reasoning-track').getAttribute('aria-valuetext')).toBe('Ultra')
  })

  it('keeps persistent mode visible on showModelNameOnly triggers while hiding normal effort labels', () => {
    act(() =>
      root.render(
        <ModelSelector
          translate={createCollaborationTranslator('zh-CN')}
          isMobile={false}
          models={[astra]}
          selectedModel={astra}
          selectedModelOptions={{ reasoning: 'high', modelSelection: 'model' }}
          disabled={false}
          persistentModeEnabled
          showModelNameOnly
          onSelectModel={vi.fn()}
          onSelectModelOption={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />
      )
    )
    expect(element('model-selector-button').textContent).toBe('gpt-6.3-astra')
    expect(element('model-selector-button').textContent).not.toContain('高')

    act(() =>
      root.render(
        <ModelSelector
          translate={createCollaborationTranslator('zh-CN')}
          isMobile={false}
          models={[astra]}
          selectedModel={astra}
          selectedModelOptions={{ reasoning: 'persistent', modelSelection: 'model' }}
          disabled={false}
          persistentModeEnabled
          showModelNameOnly
          onSelectModel={vi.fn()}
          onSelectModelOption={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />
      )
    )
    expect(element('model-selector-button').textContent).toBe('gpt-6.3-astra 持续')
  })

  it.each(['high', 'ultra'])(
    'pulls directly from %s and commits only after holding and releasing',
    reasoning => {
      renderSelector(astra, 'en', { reasoning, modelSelection: 'model' }, true)
      const start = reasoning === 'ultra' ? 200 : 100
      const thumb = element('model-control-reasoning-thumb')
      const toggle = element('model-persistent-mode-toggle')
      const track = thumb.closest('[data-slot="slider-track"]')!
      vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 24))
      vi.spyOn(thumb, 'getBoundingClientRect').mockReturnValue(new DOMRect(start - 14, 0, 28, 28))
      const pointer = (type: string, x: number) => {
        const event = new PointerEvent(type, {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: x,
          buttons: type === 'pointerup' ? 0 : 1,
          bubbles: true,
        })
        act(() => {
          thumb.dispatchEvent(event)
        })
      }
      const clock = vi.spyOn(performance, 'now')
      try {
        clock.mockReturnValue(0)
        pointer('pointerdown', start)
        pointer('pointermove', 201)
        expect(toggle.dataset.pullState).toBe('pulling')
        pointer('pointermove', 280)
        expect(toggle.dataset.pullState).toBe('holding')
        clock.mockReturnValue(1000)
        pointer('pointermove', 273)
        expect(toggle.dataset.pullState).toBe('pulling')
        pointer('pointermove', 280)
        clock.mockReturnValue(1999)
        pointer('pointerup', 280)
        expect(toggle.getAttribute('aria-pressed')).toBe('false')
        expect(toggle.dataset.pullState).toBe('idle')
        const input = element('model-control-reasoning-track')
        expect(input.getAttribute('aria-valuetext')).toBe('Ultra')
        if (reasoning === 'high') {
          act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
          })
          expect(input.getAttribute('aria-valuetext')).toBe('High')
        }

        pointer('pointerdown', start + 9)
        pointer('pointermove', 288)
        expect(toggle.dataset.pullState).toBe('pulling')
        pointer('pointermove', 289)
        clock.mockReturnValue(2999)
        pointer('pointermove', 283)
        expect(toggle.getAttribute('aria-pressed')).toBe('false')
        pointer('pointerup', 283)
        expect(toggle.getAttribute('aria-pressed')).toBe('true')
        // A new press ends the slider's suppression of the drag's trailing click.
        act(() => {
          toggle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }))
          toggle.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))
          toggle.click()
        })
        expect(element('model-control-reasoning-track').getAttribute('aria-valuetext')).toBe(
          reasoning === 'ultra' ? 'Ultra' : 'High'
        )
      } finally {
        clock.mockRestore()
      }
    }
  )

  it('does not commit Ultra before releasing a persistent pull from High', () => {
    const onSelectModelOption = vi.fn()
    const onSelectModelAndOptions = vi.fn()
    function Harness() {
      const [selection, setSelection] = useState<ModelOptions>({
        reasoning: 'high',
        modelSelection: 'model',
      })
      return (
        <ModelSelector
          translate={createCollaborationTranslator('en')}
          isMobile={false}
          persistentModeEnabled
          models={[astra]}
          selectedModel={astra}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={vi.fn()}
          onSelectModelAndOptions={(nextModel, next) => {
            onSelectModelAndOptions(nextModel, next)
            setSelection(normalizeModelOptions(nextModel, next))
          }}
          onSelectModelOption={(key, value) => {
            onSelectModelOption(key, value)
            setSelection(current => normalizeModelOptions(astra, { ...current, [key]: value }))
          }}
          onOpenModelSettings={vi.fn()}
        />
      )
    }
    act(() => root.render(<Harness />))
    act(() => element('model-selector-button').click())
    const thumb = element('model-control-reasoning-thumb')
    const track = thumb.closest('[data-slot="slider-track"]')!
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 24))
    vi.spyOn(thumb, 'getBoundingClientRect').mockReturnValue(new DOMRect(86, 0, 28, 28))
    const frames: FrameRequestCallback[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback)
      return frames.length
    })
    const clock = vi.spyOn(performance, 'now')
    const pointer = (type: string, x: number) => {
      const event = new PointerEvent(type, {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: x,
        buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true,
      })
      act(() => {
        thumb.dispatchEvent(event)
        while (frames.length > 0) frames.shift()!(performance.now())
      })
    }
    try {
      clock.mockReturnValue(0)
      pointer('pointerdown', 100)
      pointer('pointermove', 280)
      expect(element('model-control-reasoning-track').getAttribute('aria-valuetext')).toBe('Ultra')
      expect(onSelectModelOption).not.toHaveBeenCalled()
      expect(onSelectModelAndOptions).not.toHaveBeenCalled()
      clock.mockReturnValue(1000)
      pointer('pointerup', 280)
      expect(onSelectModelOption).not.toHaveBeenCalled()
      expect(onSelectModelAndOptions).toHaveBeenCalledTimes(1)
      expect(onSelectModelAndOptions).toHaveBeenCalledWith(
        astra,
        expect.objectContaining({
          reasoning: 'persistent',
          reasoningBeforePersistent: 'high',
        })
      )
      // Consume the slider's drag-trailing click suppressor before the next test clicks a button.
      act(() => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2 }))
      })
    } finally {
      raf.mockRestore()
      clock.mockRestore()
    }
  })

  it('clears drag preview on blur without letting stray release flush shadow keyboard changes', () => {
    const onSelectModelOption = vi.fn()
    function Harness() {
      const [selection, setSelection] = useState<ModelOptions>({
        reasoning: 'high',
        modelSelection: 'model',
      })
      return (
        <ModelSelector
          translate={createCollaborationTranslator('en')}
          isMobile={false}
          persistentModeEnabled
          models={[astra]}
          selectedModel={astra}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={vi.fn()}
          onSelectModelAndOptions={(_, next) => setSelection(normalizeModelOptions(astra, next))}
          onSelectModelOption={(key, value) => {
            onSelectModelOption(key, value)
            setSelection(current => normalizeModelOptions(astra, { ...current, [key]: value }))
          }}
          onOpenModelSettings={vi.fn()}
        />
      )
    }
    act(() => root.render(<Harness />))
    act(() => element('model-selector-button').click())
    const thumb = element('model-control-reasoning-thumb')
    const track = thumb.closest('[data-slot="slider-track"]')!
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 24))
    vi.spyOn(thumb, 'getBoundingClientRect').mockReturnValue(new DOMRect(86, 0, 28, 28))
    const pointer = (type: string, x: number) => {
      act(() => {
        thumb.dispatchEvent(
          new PointerEvent(type, {
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: x,
            buttons: type === 'pointerup' ? 0 : 1,
            bubbles: true,
          })
        )
      })
    }
    pointer('pointerdown', 100)
    pointer('pointermove', 280)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    pointer('pointerup', 280)
    expect(onSelectModelOption).not.toHaveBeenCalled()
    const input = element('model-control-reasoning-track')
    expect(input.getAttribute('aria-valuetext')).toBe('High')
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(input.getAttribute('aria-valuetext')).toBe('Light')
    act(() => {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2 }))
    })
  })

  it('drops a stale persistent selection when the next model lacks support', () => {
    const options = normalizeModelOptions(model(), {
      reasoning: 'persistent',
      reasoningBeforePersistent: 'low',
      modelSelection: 'runtime:old:recommended',
      permissionMode: 'read-only',
    })
    expect(options.reasoning).not.toBe('persistent')
    expect(options.reasoningBeforePersistent).toBeUndefined()
    expect(options.permissionMode).toBe('read-only')
    renderSelector(model(), 'en', options, true)
    expect(document.querySelector('[data-testid="model-persistent-mode-toggle"]')).toBeNull()

    const persistentOnly = {
      ...modelNamed('gpt-6.3-persistent-only', []),
      ...localCodexModelSource({
        providerId: 'openai',
        providerName: 'ChatGPT',
        providerType: 'official',
        supportedReasoningEfforts: ['persistent'],
      }),
    }
    const preserved = normalizeModelOptions(persistentOnly, { reasoning: 'persistent' })
    expect(preserved.reasoning).toBe('persistent')
    expect(preserved.reasoningBeforePersistent).toBeUndefined()

    // Desktop ∞ button must remain available to exit and re-enter Persistent mode
    // on persistent-only models that expose no fixed reasoning slider.
    renderSelector(persistentOnly, 'en', preserved, true)
    const toggle = element('model-persistent-mode-toggle')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    act(() => toggle.click())
    expect(element('model-persistent-mode-toggle').getAttribute('aria-pressed')).toBe('false')
    act(() => element('model-persistent-mode-toggle').click())
    expect(element('model-persistent-mode-toggle').getAttribute('aria-pressed')).toBe('true')

    // Mobile drawer must also expose the ∞ toggle on persistent-only models.
    function MobilePersistentOnlyHarness() {
      const [selection, setSelection] = useState<ModelOptions>(preserved)
      return (
        <ModelSelector
          translate={createCollaborationTranslator('en')}
          isMobile
          persistentModeEnabled
          models={[persistentOnly]}
          selectedModel={persistentOnly}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={vi.fn()}
          onSelectModelOption={(key, value) =>
            setSelection(current =>
              normalizeModelOptions(persistentOnly, { ...current, [key]: value })
            )
          }
          onOpenModelSettings={vi.fn()}
        />
      )
    }
    act(() => root.render(<MobilePersistentOnlyHarness />))
    act(() => element('model-selector-button').click())
    expect(element('model-persistent-mode-toggle').getAttribute('aria-pressed')).toBe('true')
    act(() => element('model-persistent-mode-toggle').click())
    act(() => element('model-selector-button').click())
    expect(element('model-persistent-mode-toggle').getAttribute('aria-pressed')).toBe('false')
  })

  it('unlocks a model-only preset stop to the model default effort without onSelectModelAndOptions', () => {
    const luna = modelNamed('gpt-6-luna', ['low', 'high'])
    const presetAstra: UnifiedModel = {
      ...astra,
      config: {
        ...astra.config,
        ui: {
          ...((astra.config as { ui: Record<string, unknown> }).ui),
          defaultModel: true,
          sliderModelsConfig: {
            defaultPreset: 'recommended',
            presets: [
              {
                name: 'recommended',
                models: [{ modelName: astra.name }, { modelName: luna.name }],
              },
            ],
          },
        },
      },
    }
    const presetKey = `runtime:${presetAstra.name}:recommended`
    const onSelectModelOption = vi.fn()
    function FallbackHarness() {
      const [currentModel, setCurrentModel] = useState<UnifiedModel>(presetAstra)
      const [selection, setSelection] = useState<ModelOptions>(() =>
        normalizeModelOptions(presetAstra, {
          reasoning: 'persistent',
          modelSelection: presetKey,
        })
      )
      return (
        <ModelSelector
          translate={createCollaborationTranslator('en')}
          isMobile={false}
          persistentModeEnabled
          models={[presetAstra, luna]}
          selectedModel={currentModel}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={next => {
            if (next) setCurrentModel(next)
          }}
          onSelectModelOption={(key, value) => {
            onSelectModelOption(key, value)
            setSelection(current =>
              normalizeModelOptions(currentModel, { ...current, [key]: value })
            )
          }}
          onOpenModelSettings={vi.fn()}
        />
      )
    }

    act(() => root.render(<FallbackHarness />))
    act(() => element('model-selector-button').click())
    const toggle = element('model-persistent-mode-toggle') as HTMLButtonElement
    toggle.setPointerCapture = vi.fn()
    vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, 28, 28))
    const pointer = (type: string, x: number) => {
      act(() => {
        toggle.dispatchEvent(
          new PointerEvent(type, {
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            clientX: x,
            buttons: type === 'pointerup' ? 0 : 1,
            bubbles: true,
          })
        )
      })
    }
    pointer('pointerdown', 214)
    const track = document.querySelector<HTMLElement>('[data-slot="slider-track"]')!
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 24))
    pointer('pointermove', 0)
    pointer('pointerup', 0)

    expect(onSelectModelOption).toHaveBeenCalledWith('reasoning', 'low')
    expect(element('model-persistent-mode-toggle').getAttribute('aria-pressed')).toBe('false')
  })

  it('keeps an explicit-effort recommended preset active in persistent mode and unlocks back to sibling models', () => {
    const luna = modelNamed('gpt-6-luna', ['low', 'high'])
    const presetAstra: UnifiedModel = {
      ...astra,
      config: {
        ...astra.config,
        ui: {
          ...((astra.config as { ui: Record<string, unknown> }).ui),
          defaultModel: true,
          sliderModelsConfig: {
            defaultPreset: 'recommended',
            presets: [
              {
                name: 'recommended',
                models: [
                  { modelName: luna.name, reasoningEffort: 'high' },
                  { modelName: astra.name, reasoningEffort: 'high' },
                  { modelName: astra.name, reasoningEffort: 'ultra' },
                ],
              },
            ],
          },
        },
      },
    }
    const presetKey = `runtime:${presetAstra.name}:recommended`
    const onSelectModelAndOptions = vi.fn()
    function Harness({ initialOptions }: { initialOptions: ModelOptions }) {
      const [currentModel, setCurrentModel] = useState<UnifiedModel>(presetAstra)
      const [selection, setSelection] = useState<ModelOptions>(() =>
        normalizeModelOptions(presetAstra, initialOptions)
      )
      return (
        <ModelSelector
          translate={createCollaborationTranslator('en')}
          isMobile={false}
          persistentModeEnabled
          models={[luna, presetAstra]}
          selectedModel={currentModel}
          selectedModelOptions={selection}
          disabled={false}
          onSelectModel={next => {
            if (next) setCurrentModel(next)
          }}
          onSelectModelAndOptions={(nextModel, nextOptions) => {
            const normalized = normalizeModelOptions(nextModel, nextOptions)
            onSelectModelAndOptions(nextModel, normalized)
            setCurrentModel(nextModel)
            setSelection(normalized)
          }}
          onSelectModelOption={(key, value) =>
            setSelection(current =>
              normalizeModelOptions(currentModel, { ...current, [key]: value })
            )
          }
          onOpenModelSettings={vi.fn()}
        />
      )
    }

    act(() =>
      root.render(
        <Harness
          initialOptions={{
            reasoning: 'persistent',
            reasoningBeforePersistent: 'high',
            modelSelection: presetKey,
          }}
        />
      )
    )
    act(() => element('model-selector-button').click())
    expect(element('model-simple-header').getAttribute('data-explicit-model')).toBe('false')

    const dragLeftToFirstStop = () => {
      const toggle = element('model-persistent-mode-toggle') as HTMLButtonElement
      toggle.setPointerCapture = vi.fn()
      vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, 28, 28))
      const pointer = (type: string, x: number) => {
        act(() => {
          toggle.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
              clientX: x,
              buttons: type === 'pointerup' ? 0 : 1,
              bubbles: true,
            })
          )
        })
      }
      pointer('pointerdown', 214)
      const track = document.querySelector<HTMLElement>('[data-slot="slider-track"]')!
      vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 24))
      pointer('pointermove', 0)
      pointer('pointerup', 0)
    }

    dragLeftToFirstStop()

    expect(onSelectModelAndOptions).toHaveBeenCalledWith(
      luna,
      expect.objectContaining({
        reasoning: 'high',
        modelSelection: presetKey,
      })
    )
    expect(onSelectModelAndOptions.mock.calls[0]?.[1]?.reasoningBeforePersistent).toBeUndefined()
    expect(element('model-selection-mode').textContent).toBe('Recommended model set')

    // Restored persistent state without reasoningBeforePersistent still stays in the preset.
    onSelectModelAndOptions.mockClear()
    act(() =>
      root.render(
        <Harness
          key="restored"
          initialOptions={{ reasoning: 'persistent', modelSelection: presetKey }}
        />
      )
    )
    act(() => element('model-selector-button').click())
    expect(element('model-simple-header').getAttribute('data-explicit-model')).toBe('false')
    dragLeftToFirstStop()
    expect(onSelectModelAndOptions).toHaveBeenCalledWith(
      luna,
      expect.objectContaining({
        reasoning: 'high',
        modelSelection: presetKey,
      })
    )
    expect(element('model-selection-mode').textContent).toBe('Recommended model set')
  })

  it.each(["zh-CN", "en"] as const)(
    "names the fixed-model slider and preserves keyboard value changes in %s",
    (locale) => {
      renderSelector(model(), locale, {
        reasoning: "high",
        modelSelection: "model",
      });
      const track = element("model-control-reasoning-track");
      expect(track.getAttribute("role")).toBe("slider");
      expect(track.getAttribute("aria-label")).toBe(
        locale === "en" ? "Reasoning effort" : "推理强度",
      );
      const description = document.getElementById(
        track.getAttribute("aria-describedby")!,
      );
      expect(description).toBe(element("model-slider-description"));
      expect(description?.textContent).toContain(
        locale === "en" ? "reasoning" : "推理强度",
      );
      act(() => {
        track.focus();
        track.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(track);
      expect(track.getAttribute("aria-valuenow")).toBe(
        String(efforts.length - 1),
      );
      expect(track.getAttribute("aria-valuetext")).toBe("Ultra");
      act(() =>
        track.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
        ),
      );
      expect(track.getAttribute("aria-valuenow")).toBe("0");
      expect(track.getAttribute("aria-valuetext")).toBe(
        locale === "en" ? "None" : "无",
      );
    },
  );

  it("centers the thumb when the slider has a single stop", () => {
    const control = getControlsForModel(model()).find(
      ({ id }) => id === "reasoning",
    )!;
    act(() =>
      root.render(
        <ReasoningSlider
          translate={createCollaborationTranslator("en")}
          control={{
            ...control,
            options: control.options.filter(({ value }) => value === "high"),
          }}
          selectedModelOptions={{ reasoning: "high" }}
          onSelectOption={vi.fn()}
        />,
      ),
    );
    const track = element("model-control-reasoning-track") as HTMLInputElement;
    const thumb = element("model-control-reasoning-thumb");
    expect(track.disabled).toBe(true);
    expect(track.getAttribute("aria-valuetext")).toBe("High");
    expect(thumb.style.getPropertyValue("--slider-thumb-position")).toBe("50%");
  });

  it("shows every enabled fixed-model effort, including max", () => {
    renderSelector(model(), "en", {
      reasoning: "high",
      modelSelection: "model",
    });
    for (const effort of efforts)
      expect(element(`model-control-reasoning-${effort}`)).toBeTruthy();
    act(() => element("model-control-reasoning-max").click());
    expect(element("model-simple-header").textContent).not.toContain("Maximum");
    expect(element("model-control-reasoning-max").textContent).toBe("Maximum");
    expect(
      element("model-control-reasoning-max").getAttribute("data-selected"),
    ).toBe("true");
    // Multi-stop slider shows the active stop and non-adjacent endpoints without overlapping neighbors.
    expect(element("model-control-reasoning-none").textContent).toBe("None");
    expect(element("model-control-reasoning-low").textContent).toBe("");
    expect(element("model-control-reasoning-ultra").textContent).toBe("");
    expect(
      document.querySelector('[data-testid="reasoning-ultra-burst"]'),
    ).toBeNull();
  });

  it("keeps the leading endpoint label visible on a 6-stop zh-CN slider when selecting medium", () => {
    renderSelector(
      model(["low", "medium", "high", "xhigh", "max", "ultra"]),
      "zh-CN",
      {
        reasoning: "medium",
        modelSelection: "model",
      },
    );
    expect(element("model-control-reasoning-low").textContent).toBe("轻度");
    expect(element("model-control-reasoning-medium").textContent).toBe("中");
    expect(element("model-control-reasoning-ultra").textContent).toBe("Ultra");
    expect(element("model-control-reasoning-high").textContent).toBe("");
  });

  it("shows the names of all four levels before choosing an effort", () => {
    renderSelector(model(["low", "medium", "high", "xhigh"]), "en", {
      reasoning: "high",
      modelSelection: "model",
    });
    for (const effort of ["low", "medium", "high", "xhigh"]) {
      const marker = element(`model-control-reasoning-${effort}`);
      expect(marker.textContent).toBe(marker.getAttribute("aria-label"));
    }
  });

  it.each(["zh-CN", "en"] as const)(
    "distinguishes Ultra and retains its effect in %s",
    (locale) => {
      renderSelector(model(), locale, {
        reasoning: "ultra",
        modelSelection: "model",
      });
      expect(element("model-simple-header").textContent).not.toContain("Ultra");
      expect(element("model-control-reasoning-ultra").textContent).toBe(
        "Ultra",
      );
      expect(
        element("model-control-reasoning-track").getAttribute("aria-valuetext"),
      ).toBe("Ultra");
      expect(element("reasoning-ultra-burst")).toBeTruthy();
      act(() => element("model-control-reasoning-xhigh").click());
      expect(element("model-control-reasoning-xhigh").textContent).toBe(
        locale === "en" ? "Extra High" : "极高",
      );
      expect(
        document.querySelector('[data-testid="reasoning-ultra-burst"]'),
      ).toBeNull();
    },
  );

  it("hides disabled fixed-model efforts and respects an empty catalog", () => {
    const selected = model(["low", "high"]);
    renderSelector(selected, "en", {
      reasoning: "high",
      modelSelection: "model",
    });
    expect(
      document.querySelector('[data-testid="model-control-reasoning-max"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="model-control-reasoning-ultra"]'),
    ).toBeNull();
    expect(
      getControlsForModel(model([])).find(
        (control) => control.id === "reasoning",
      ),
    ).toBeUndefined();
  });

  it("keeps recommended efforts selectable and restorable when disabled in Catalog", () => {
    const selected = model(["high"]);
    selected.config!.ui = {
      family: "codex-official",
      reasoningEfforts: ["high"],
      defaultReasoningEffort: "high",
      defaultModel: true,
      sliderModelsConfig: {
        defaultPreset: "recommended",
        presets: [
          {
            name: "recommended",
            models: [
              {
                model: selected.name,
                reasoningEfforts: ["low", "xhigh", "ultra"],
              },
            ],
          },
        ],
      },
    };
    renderSelector(selected, "en", {
      reasoning: "low",
      modelSelection: "runtime:gpt-6.1-sol:recommended",
    });
    for (const effort of ["low", "xhigh", "ultra"])
      expect(element(`model-power-setting-gpt-6-1-sol-${effort}`)).toBeTruthy();
    act(() => element("model-power-setting-gpt-6-1-sol-ultra").click());
    expect(element("model-simple-header").textContent).not.toContain("Ultra");
    expect(element("model-power-setting-gpt-6-1-sol-ultra").textContent).toBe(
      "Ultra",
    );
    expect(element("reasoning-ultra-burst")).toBeTruthy();
    act(() => element("remount").click());
    expect(element("model-selector-button").textContent).toContain("Ultra");
    act(() => element("model-selector-button").click());
    expect(element("model-selection-mode").textContent).toBe(
      "Recommended model set",
    );
    expect(
      element("model-control-reasoning-track").getAttribute("aria-valuetext"),
    ).toContain("Ultra");
    expect(
      normalizeModelOptions(selected, {
        reasoning: "ultra",
        modelSelection: "model",
      }).reasoning,
    ).toBe("high");
  });

  it.each([
    ["the same model", "gpt-6.1-sol"],
    ["another model in the same family", "gpt-6.1-sol-luna"],
  ])(
    "normalizes a Catalog-disabled preset effort when switching to %s as a fixed model",
    (_, targetName) => {
      const presetModel = modelNamed("gpt-6.1-sol", ["high"]);
      const siblingModel = modelNamed("gpt-6.1-sol-luna", ["high"]);
      const models = [presetModel, siblingModel];
      const presetKey = "runtime:gpt-6.1-sol:recommended";
      presetModel.config!.ui = {
        family: "codex-official",
        reasoningEfforts: ["high"],
        defaultReasoningEffort: "high",
        defaultModel: true,
        sliderModelsConfig: {
          defaultPreset: "recommended",
          presets: [
            {
              name: "recommended",
              models: [
                { modelName: presetModel.name, reasoningEffort: "ultra" },
                { modelName: siblingModel.name, reasoningEffort: "ultra" },
              ],
            },
          ],
        },
      };
      const targetModel = models.find((model) => model.name === targetName)!;

      act(() =>
        root.render(
          <FixedModelHarness
            models={models}
            initialModel={presetModel}
            initialOptions={{
              reasoning: "ultra",
              modelSelection: presetKey,
            }}
          />,
        ),
      );
      act(() => element("model-selector-button").click());
      expect(element("model-simple-reasoning").textContent).toBe("Ultra");
      expect(element("model-control-reasoning-slider").textContent).toBe(
        "FasterSmarter",
      );
      act(() => element("model-advanced-toggle").click());
      act(() => element(`model-option-${targetModel.name}`).click());

      const selection = JSON.parse(
        element("selection-state").textContent ?? "{}",
      ) as { modelName: string; options: ModelOptions };
      expect(selection).toEqual({
        modelName: targetModel.name,
        options: {
          reasoning: "high",
          modelSelection: "model",
        },
      });
      expect(element("model-selector-button").textContent).toContain("High");
      expect(element("model-selector-button").textContent).not.toContain(
        "Ultra",
      );

      act(() => element("remount").click());
      expect(element("model-selector-button").textContent).toContain("High");
      expect(
        selectedModelExecutionFields(targetModel, selection.options)
          .modelOptions.reasoning,
      ).toBe("high");
    },
  );
});
