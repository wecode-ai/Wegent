import { useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import type { CollaborationTranslate } from '../i18n'
import type { ModelSelectorProps } from './model-selector-types'
import {
  getControlsForModel,
  getModelDisplayLabel,
  getSelectedReasoningOption,
  isSameModelSelection,
  normalizeModelOptionValue,
  type ModelControlConfig,
} from './model-ui'
import {
  isSingleModelReasoningPreset,
  modelPowerOptions,
  type ModelPowerPreset,
  type ModelPowerSetting,
  type desktopFastModeState,
} from './model-selector-utils'
import { ModelSelectorSummary } from './ModelSelectorSummary'
import { ModelPowerSlider } from './ModelPowerSlider'
import { ReasoningSlider } from './ReasoningSlider'
import {
  PersistentModeButton,
  persistentModeControl,
  type PersistentModeControl,
} from './PersistentModeButton'
import { PersistentModeTrack } from './PersistentModeTrack'
import { usePersistentPull } from './usePersistentPull'
import { usePersistentUnlock } from './usePersistentUnlock'
import styles from './ReasoningSlider.module.css'

const EMPTY_POWER_SETTINGS: ModelPowerSetting[] = []

interface ModelSelectorSimplePanelProps extends Pick<
  ModelSelectorProps,
  'selectedModel' | 'selectedModelOptions' | 'onSelectModel' | 'onSelectModelAndOptions'
> {
  onSelectModelOption: NonNullable<ModelSelectorProps['onSelectModelOption']>
  translate: CollaborationTranslate
  panelActive?: boolean
  panelRef: Ref<HTMLDivElement>
  children?: ReactNode
  maxHeight: number
  sourceLabel?: string
  modelName: string
  reasoningLabel?: string
  preset?: ModelPowerPreset
  presetSelected: boolean
  showFixedModelLabel: boolean
  resetAvailable: boolean
  fastModeState: ReturnType<typeof desktopFastModeState>
  control?: ModelControlConfig
  persistentModeEnabled: boolean
  persistentMode?: PersistentModeControl
  onOpenModels: () => void
  onReset: () => void
  onInteractionChange: (interacting: boolean) => void
}

export function ModelSelectorSimplePanel({
  translate: t,
  panelActive = true,
  panelRef,
  children,
  maxHeight,
  sourceLabel,
  modelName,
  reasoningLabel,
  preset,
  presetSelected,
  showFixedModelLabel,
  resetAvailable,
  fastModeState,
  control,
  persistentModeEnabled,
  persistentMode,
  onOpenModels,
  onReset,
  onInteractionChange,
  selectedModel,
  selectedModelOptions,
  onSelectModel,
  onSelectModelAndOptions,
  onSelectModelOption,
}: ModelSelectorSimplePanelProps) {
  const descriptionId = useId()
  const powerSettings = preset?.settings ?? EMPTY_POWER_SETTINGS
  const powerSettingsById = useMemo(() => {
    const map = new Map<string, ModelPowerSetting>()
    for (const setting of powerSettings) {
      if (!map.has(setting.id)) map.set(setting.id, setting)
    }
    return map
  }, [powerSettings])
  const usePowerSlider = presetSelected && powerSettings.length >= 2
  const singleModelReasoningPreset = useMemo(
    () => (usePowerSlider ? isSingleModelReasoningPreset(powerSettings) : false),
    [powerSettings, usePowerSlider]
  )
  const [dragPreview, setDragPreview] = useState<ModelPowerSetting>()
  const dragPreviewRef = useRef<ModelPowerSetting | undefined>(undefined)
  function updateDragPreview(next: ModelPowerSetting | undefined) {
    dragPreviewRef.current = next
    setDragPreview(next)
  }
  const activeDrag = !persistentMode?.active ? dragPreview : undefined
  const effectivePersistentMode =
    persistentModeEnabled && activeDrag && usePowerSlider
      ? persistentModeControl(
          activeDrag.model,
          modelPowerOptions(activeDrag, selectedModelOptions),
          getControlsForModel(activeDrag.model).find(candidate => candidate.id === 'reasoning'),
          onSelectModelOption,
          onSelectModelAndOptions
        )
      : persistentMode
  const currentEffort =
    normalizeModelOptionValue('reasoning', selectedModelOptions.reasoning) ??
    getControlsForModel(selectedModel).find(candidate => candidate.id === 'reasoning')?.defaultValue
  const steps = usePowerSlider ? powerSettings.length : (control?.options.length ?? 0)
  // A preset drag can reach a supported model even when its starting model lacks ∞.
  const canPull =
    persistentModeEnabled && steps > 0 && Boolean(effectivePersistentMode || usePowerSlider)
  function applyFallbackSetting(target: ModelPowerSetting) {
    if (
      !isSameModelSelection(target.model, selectedModel) &&
      onSelectModel(target.model) === false
    ) {
      return
    }
    const effort =
      target.reasoningEffort ??
      getControlsForModel(target.model).find(candidate => candidate.id === 'reasoning')
        ?.defaultValue
    if (effort) onSelectModelOption('reasoning', effort)
    else if (selectedModelOptions.reasoning === 'persistent') onSelectModelOption('reasoning', '')
  }
  function commitSetting(target: ModelPowerSetting) {
    if (isSameModelSelection(target.model, selectedModel) && target.reasoningEffort !== undefined) {
      const targetEffort = normalizeModelOptionValue('reasoning', target.reasoningEffort)
      if (targetEffort === currentEffort) return
      onSelectModelOption('reasoning', target.reasoningEffort)
      return
    }
    if (
      isSameModelSelection(target.model, selectedModel) &&
      target.reasoningEffort === undefined &&
      selectedModelOptions.reasoning === undefined
    ) {
      return
    }
    if (onSelectModelAndOptions) {
      onSelectModelAndOptions(target.model, modelPowerOptions(target, selectedModelOptions))
    } else {
      applyFallbackSetting(target)
    }
  }
  const pull = usePersistentPull(
    effectivePersistentMode,
    activeDrag?.model ?? selectedModel,
    currentEffort,
    canPull,
    {
      onCommitDrag() {
        const pending = dragPreviewRef.current
        updateDragPreview(undefined)
        onInteractionChange(false)
        if (pending) commitSetting(pending)
      },
      onCancelDrag() {
        updateDragPreview(undefined)
        onInteractionChange(false)
      },
    }
  )
  const ready = pull.stage === 'ready'
  function unlockSetting(index: number) {
    if (usePowerSlider) return powerSettings[index]
    const option = control?.options[index]
    if (selectedModel && option) {
      return { id: option.value, model: selectedModel, reasoningEffort: option.value }
    }
  }
  const unlock = usePersistentUnlock(Boolean(effectivePersistentMode?.active), steps, index => {
    const target = unlockSetting(index)
    if (!target) return
    if (onSelectModelAndOptions) {
      onSelectModelAndOptions(target.model, modelPowerOptions(target, selectedModelOptions))
    } else {
      applyFallbackSetting(target)
    }
  })
  const preview = unlock.preview === undefined ? activeDrag : unlockSetting(unlock.preview)
  const active = effectivePersistentMode?.active && unlock.preview === undefined
  const sliderOptions = preview
    ? modelPowerOptions(preview, selectedModelOptions)
    : selectedModelOptions
  const previewReasoning = preview && getSelectedReasoningOption(preview.model, sliderOptions)
  const previewLabel = previewReasoning?.labelKey
    ? t(previewReasoning.labelKey, previewReasoning.label)
    : previewReasoning?.label
  const persistentActive = Boolean(active || ready)
  const sliderShowsReasoningTicks =
    !persistentActive &&
    (usePowerSlider ? singleModelReasoningPreset : Boolean(control && control.options.length > 0))
  const effectiveReasoningLabel = ready
    ? t('workbench.intelligence_persistent', '持续')
    : (previewLabel ?? reasoningLabel)
  const pullHandlers = canPull ? pull.handlers : undefined
  const presetLabel =
    presetSelected && preset
      ? preset.name === 'recommended'
        ? t('workbench.model_recommended_set', '推荐模型集')
        : preset.label
      : undefined

  function sliderHint() {
    if (ready) return t('workbench.persistent_mode_release', '松开以开启持续模式')
    if (pull.stage === 'holding') return t('workbench.persistent_mode_hold', '按住以开启持续模式')
    if (pull.stage === 'pulling')
      return t('workbench.persistent_mode_pull', '继续右拖，直到 ∞ 开始填充')
    if (!steps) return t('workbench.persistent_mode_hint', 'Works longer and may use more quota')
    if (active) {
      return t('workbench.persistent_mode_exit', '点击 ∞ 或向左拖动，返回普通思考等级')
    }
    return presetSelected
      ? t('workbench.model_set_slider_hint', '调整档位会切换模型及推理强度')
      : t('workbench.fixed_model_slider_hint', '仅调整当前模型的推理强度')
  }

  return (
    <div
      ref={panelRef}
      data-model-picker-panel="simple"
      style={{ maxHeight }}
      className={
        children
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-1'
          : 'flex w-full flex-col overflow-y-auto p-1 max-md:px-4'
      }
    >
      <ModelSelectorSummary
        translate={t}
        active={panelActive}
        showFixedModelLabel={Boolean(selectedModel) && showFixedModelLabel}
        sourceLabel={sourceLabel}
        modelName={preview ? getModelDisplayLabel(preview.model, {}, t) : modelName}
        reasoningLabel={sliderShowsReasoningTicks ? undefined : effectiveReasoningLabel}
        persistent={persistentActive}
        presetLabel={presetLabel}
        fastModeState={fastModeState}
        onToggleFastMode={() => onSelectModelOption('speed', fastModeState.nextValue)}
        onOpenModels={onOpenModels}
        onReset={resetAvailable ? onReset : undefined}
      />
      {children}
      <div
        data-testid="model-advanced-panel"
        className={
          effectivePersistentMode ? 'flex min-h-9 shrink-0 items-start pe-3' : 'min-h-9 shrink-0'
        }
      >
        <div
          className="relative min-w-0 flex-1"
          data-pull={active ? 'active' : pull.stage}
          {...pullHandlers}
        >
          {(effectivePersistentMode?.active || pull.hasOrbit) && (
            <div
              className={
                effectivePersistentMode?.active
                  ? undefined
                  : 'pointer-events-none absolute inset-0 z-20'
              }
            >
              <PersistentModeTrack steps={steps} fast={fastModeState.enabled} />
            </div>
          )}
          {(!active || unlock.pressed) && (
            <div
              ref={unlock.slider}
              inert={unlock.pressed || undefined}
              data-unlocking={unlock.preview !== undefined ? '' : undefined}
              className={
                active
                  ? `${styles.pullSlider} invisible absolute inset-0`
                  : effectivePersistentMode
                    ? styles.pullSlider
                    : undefined
              }
            >
              {usePowerSlider ? (
                <ModelPowerSlider
                  describedBy={selectedModel ? descriptionId : undefined}
                  translate={t}
                  powerSettings={powerSettings}
                  singleModelReasoningPreset={singleModelReasoningPreset}
                  selectedModel={preview?.model ?? selectedModel}
                  selectedModelOptions={sliderOptions}
                  onSelectModel={onSelectModel}
                  onSelectModelAndOptions={onSelectModelAndOptions}
                  onSelectModelOption={onSelectModelOption}
                  onPreviewStep={
                    canPull
                      ? settingId => {
                          if (!pull.isDragging()) return
                          const setting = powerSettingsById.get(settingId)
                          if (setting) updateDragPreview(setting)
                        }
                      : undefined
                  }
                  onInteractionChange={onInteractionChange}
                  accentPulse={fastModeState.enabled}
                  compact
                />
              ) : control ? (
                <ReasoningSlider
                  describedBy={selectedModel ? descriptionId : undefined}
                  translate={t}
                  control={control}
                  selectedModelOptions={sliderOptions}
                  onSelectOption={onSelectModelOption}
                  onPreviewOption={
                    canPull
                      ? (_id, value) => {
                          if (!pull.isDragging()) return
                          if (selectedModel) {
                            updateDragPreview({
                              id: value,
                              model: selectedModel,
                              reasoningEffort: value,
                            })
                          }
                        }
                      : undefined
                  }
                  compact
                  clearSubmenuOnHover={false}
                  onInteractionChange={onInteractionChange}
                  accentPulse={fastModeState.enabled}
                />
              ) : null}
            </div>
          )}
        </div>
        {effectivePersistentMode && (
          <div className="relative z-20 flex h-11 w-7 shrink-0 items-center justify-center md:h-8">
            <PersistentModeButton
              mode={effectivePersistentMode}
              translate={t}
              stage={pull.stage}
              lens={steps > 0 ? pull.lens : undefined}
              onFilled={pull.onFilled}
              unlock={steps > 0 ? unlock : undefined}
            />
          </div>
        )}
      </div>
      {selectedModel && (
        <p
          id={descriptionId}
          data-testid="model-slider-description"
          className="px-3 pb-2 pt-1 text-center text-xs text-text-secondary text-balance"
        >
          {sliderHint()}
        </p>
      )}
    </div>
  )
}
