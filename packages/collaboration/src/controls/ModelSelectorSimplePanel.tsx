import { useId, type Ref } from 'react'
import type { CollaborationTranslate } from '../i18n'
import type { ModelSelectorProps } from './model-selector-types'
import {
  getModelDisplayLabel,
  getSelectedReasoningOption,
  isSameModelSelection,
  type ModelControlConfig,
} from './model-ui'
import {
  modelPowerOptions,
  type ModelPowerPreset,
  type desktopFastModeState,
} from './model-selector-utils'
import { ModelSelectorSummary } from './ModelSelectorSummary'
import { ModelPowerSlider } from './ModelPowerSlider'
import { ReasoningSlider } from './ReasoningSlider'
import { PersistentModeButton, type PersistentModeControl } from './PersistentModeButton'
import { PersistentModeTrack } from './PersistentModeTrack'
import { usePersistentPull } from './usePersistentPull'
import { usePersistentUnlock } from './usePersistentUnlock'
import styles from './ReasoningSlider.module.css'

interface ModelSelectorSimplePanelProps extends Pick<
  ModelSelectorProps,
  'selectedModel' | 'selectedModelOptions' | 'onSelectModel' | 'onSelectModelAndOptions'
> {
  onSelectModelOption: NonNullable<ModelSelectorProps['onSelectModelOption']>
  translate: CollaborationTranslate
  panelRef: Ref<HTMLDivElement>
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
  panelRef,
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
  const powerSettings = preset?.settings ?? []
  const usePowerSlider = presetSelected && powerSettings.length >= 2
  const pull = usePersistentPull(persistentMode, selectedModel, selectedModelOptions.reasoning)
  const ready = pull.stage === 'ready'
  const steps = usePowerSlider ? powerSettings.length : (control?.options.length ?? 0)
  function unlockSetting(index: number) {
    if (usePowerSlider) return powerSettings[index]
    const option = control?.options[index]
    if (selectedModel && option) {
      return { id: option.value, model: selectedModel, reasoningEffort: option.value }
    }
  }
  const unlock = usePersistentUnlock(Boolean(persistentMode?.active), steps, index => {
    const target = unlockSetting(index)
    if (!target) return
    if (onSelectModelAndOptions) {
      onSelectModelAndOptions(target.model, modelPowerOptions(target, selectedModelOptions))
    } else {
      if (
        !isSameModelSelection(target.model, selectedModel) &&
        onSelectModel(target.model) === false
      )
        return
      if (target.reasoningEffort) onSelectModelOption('reasoning', target.reasoningEffort)
    }
  })
  const preview = unlock.preview === undefined ? undefined : unlockSetting(unlock.preview)
  const active = persistentMode?.active && !preview
  const sliderOptions = preview
    ? modelPowerOptions(preview, selectedModelOptions)
    : selectedModelOptions
  const previewReasoning = preview && getSelectedReasoningOption(preview.model, sliderOptions)
  const previewLabel = previewReasoning?.labelKey
    ? t(previewReasoning.labelKey, previewReasoning.label)
    : previewReasoning?.label
  // A preset drag can reach a supported model even when its starting model lacks ∞.
  const pullHandlers =
    persistentModeEnabled && (persistentMode || usePowerSlider) ? pull.handlers : undefined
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
      className="flex w-full flex-col overflow-y-auto p-1 max-md:px-4"
    >
      <ModelSelectorSummary
        translate={t}
        showFixedModelLabel={Boolean(selectedModel) && showFixedModelLabel}
        sourceLabel={sourceLabel}
        modelName={preview ? getModelDisplayLabel(preview.model, {}, t) : modelName}
        reasoningLabel={
          ready ? t('workbench.intelligence_persistent', '持续') : (previewLabel ?? reasoningLabel)
        }
        persistent={active || ready}
        presetLabel={presetLabel}
        fastModeState={fastModeState}
        onToggleFastMode={() => onSelectModelOption('speed', fastModeState.nextValue)}
        onOpenModels={onOpenModels}
        onReset={resetAvailable ? onReset : undefined}
      />
      <div
        data-testid="model-advanced-panel"
        className={persistentMode ? 'flex min-h-9 items-start pe-3' : 'min-h-9'}
      >
        <div
          className="relative min-w-0 flex-1"
          data-pull={active ? 'active' : pull.stage}
          {...pullHandlers}
        >
          {(persistentMode?.active || pull.hasOrbit) && (
            <div
              className={
                persistentMode?.active ? undefined : 'pointer-events-none absolute inset-0 z-20'
              }
            >
              <PersistentModeTrack steps={steps} fast={fastModeState.enabled} />
            </div>
          )}
          {(!active || unlock.pressed) && (
            <div
              ref={unlock.slider}
              inert={unlock.pressed || undefined}
              data-unlocking={preview ? '' : undefined}
              className={
                active
                  ? `${styles.pullSlider} invisible absolute inset-0`
                  : persistentMode
                    ? styles.pullSlider
                    : undefined
              }
            >
              {usePowerSlider ? (
                <ModelPowerSlider
                  describedBy={selectedModel ? descriptionId : undefined}
                  translate={t}
                  powerSettings={powerSettings}
                  selectedModel={preview?.model ?? selectedModel}
                  selectedModelOptions={sliderOptions}
                  onSelectModel={onSelectModel}
                  onSelectModelAndOptions={onSelectModelAndOptions}
                  onSelectModelOption={onSelectModelOption}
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
                  compact
                  clearSubmenuOnHover={false}
                  onInteractionChange={onInteractionChange}
                  accentPulse={fastModeState.enabled}
                />
              ) : null}
            </div>
          )}
        </div>
        {persistentMode && (
          <div className="relative z-20 flex h-11 w-7 shrink-0 items-center justify-center md:h-8">
            <PersistentModeButton
              mode={persistentMode}
              translate={t}
              stage={pull.stage}
              lens={pull.lens}
              onFilled={pull.onFilled}
              unlock={unlock}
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
