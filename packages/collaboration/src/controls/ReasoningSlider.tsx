import type { ModelOptions } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import { type ModelControlConfig, normalizeModelOptionValue } from './model-ui'
import { RangeSlider } from './RangeSlider'
import styles from './ReasoningSlider.module.css'

interface ReasoningSliderProps {
  translate: CollaborationTranslate
  control: ModelControlConfig
  selectedModelOptions: ModelOptions
  onSelectOption: (optionId: string, value: string) => void
  onPreviewOption?: (optionId: string, value: string) => void
  compact?: boolean
  clearSubmenuOnHover?: boolean
  onClearSubmenu?: () => void
  onInteractionChange?: (interacting: boolean) => void
  steps?: ReasoningSliderStep[]
  selectedStepValue?: string
  onSelectStep?: (value: string) => void
  onPreviewStep?: (value: string) => void
  accentPulse?: boolean
  describedBy?: string
}

export interface ReasoningSliderStep {
  value: string
  label: string
  tickLabel?: string
  dataTestId: string
  ultra?: boolean
}

const SLIDER_ESTIMATED_TRACK_WIDTH_PX = 264
const TICK_MIN_GAP_PX = 6

function estimateTickLabelWidthPx(label: string) {
  let width = 0
  for (const char of label) {
    width += (char.codePointAt(0) ?? 0) > 0xff ? 12 : 6.5
  }
  return Math.min(width, 72)
}

function shouldShowStepTickLabel(
  position: number,
  steps: readonly ReasoningSliderStep[],
  selectedIndex: number
) {
  const count = steps.length
  if (count <= 4) return true
  if (position === selectedIndex) return true
  const stepGap = SLIDER_ESTIMATED_TRACK_WIDTH_PX / (count - 1)
  if (position === 0) {
    const adjTick = steps[1]?.tickLabel
    if (selectedIndex > 1 || !adjTick) return true
    const edgeWidth = estimateTickLabelWidthPx(steps[0]?.tickLabel ?? '')
    const adjWidth = estimateTickLabelWidthPx(adjTick)
    return edgeWidth + adjWidth / 2 + TICK_MIN_GAP_PX <= stepGap
  }
  if (position === count - 1) {
    const adjTick = steps[count - 2]?.tickLabel
    if (selectedIndex < count - 2 || !adjTick) return true
    const edgeWidth = estimateTickLabelWidthPx(steps[count - 1]?.tickLabel ?? '')
    const adjWidth = estimateTickLabelWidthPx(adjTick)
    return edgeWidth + adjWidth / 2 + TICK_MIN_GAP_PX <= stepGap
  }
  return false
}

export function ReasoningSlider({
  translate: t,
  control,
  selectedModelOptions,
  onSelectOption,
  onPreviewOption,
  compact = false,
  clearSubmenuOnHover = true,
  onClearSubmenu,
  onInteractionChange,
  steps: providedSteps,
  selectedStepValue,
  onSelectStep,
  onPreviewStep,
  accentPulse = false,
  describedBy,
}: ReasoningSliderProps) {
  const steps: ReasoningSliderStep[] =
    providedSteps ??
    [...control.options]
      .sort((a, b) => a.order - b.order)
      .map(option => {
        const label = option.labelKey ? t(option.labelKey, option.label) : option.label
        return {
          value: option.value,
          label,
          tickLabel: label,
          dataTestId: 'model-control-' + control.id + '-' + option.value,
          ultra: option.value === 'ultra',
        }
      })
  const requested = providedSteps
    ? selectedStepValue
    : normalizeModelOptionValue(control.id, selectedModelOptions[control.id])
  const selected = steps.findIndex(step => step.value === requested)
  const fallback = steps.findIndex(step => step.value === control.defaultValue)
  const index = selected >= 0 ? selected : Math.max(0, fallback)
  if (!steps.length) return null
  const singleStep = steps.length === 1
  const showStepLabels = steps.some(step => Boolean(step.tickLabel))
  const current = steps[index]
  const choose = (value: string) => {
    if (onSelectStep) onSelectStep(value)
    else onSelectOption(control.id, value)
  }
  const clear = clearSubmenuOnHover ? onClearSubmenu : undefined
  return (
    <div
      onMouseEnter={clear}
      onPointerEnter={clear}
      className={
        showStepLabels
          ? 'relative h-[4.5rem] md:h-14'
          : compact
            ? 'relative h-12 md:h-9'
            : 'relative h-12 md:h-10'
      }
    >
      <RangeSlider
        testId="model-control-reasoning-slider"
        inputTestId="model-control-reasoning-track"
        thumbTestId="model-control-reasoning-thumb"
        progressTestId="model-control-reasoning-progress"
        describedBy={describedBy}
        label={control.labelKey ? t(control.labelKey, control.label) : control.label}
        value={index}
        min={singleStep ? -1 : 0}
        max={Math.max(1, steps.length - 1)}
        disabled={singleStep}
        valueText={current.label}
        onChange={next => {
          const step = steps[next]
          if (step) choose(step.value)
        }}
        onPreviewChange={
          onPreviewStep || onPreviewOption
            ? next => {
                const step = steps[next]
                if (!step) return
                if (onPreviewStep) onPreviewStep(step.value)
                else onPreviewOption?.(control.id, step.value)
              }
            : undefined
        }
        onInteractionChange={onInteractionChange}
        progressClassName={
          current.ultra
            ? 'bg-gradient-to-r from-reasoning-ultra-start to-reasoning-ultra-end'
            : 'bg-reasoning-standard'
        }
        progressContent={
          <>
            {accentPulse && <span aria-hidden="true" className={styles.accentPulse} />}
            {current.ultra && (
              <span
                aria-hidden="true"
                data-testid="reasoning-ultra-burst"
                className={styles.ultraBurst}
              />
            )}
          </>
        }
      >
        {steps.map((step, position) => {
          const tickVisible =
            showStepLabels &&
            Boolean(step.tickLabel) &&
            shouldShowStepTickLabel(position, steps, index)
          return (
            <Button
              key={step.value}
              variant="ghost"
              size="icon"
              data-testid={step.dataTestId}
              data-selected={position === index ? 'true' : 'false'}
              aria-label={step.label}
              showTooltip={!tickVisible || step.tickLabel !== step.label}
              onFocus={clear}
              onClick={() => choose(step.value)}
              style={{
                insetInlineStart: singleStep ? '50%' : (position / (steps.length - 1)) * 100 + '%',
              }}
              className={`${styles.step} absolute top-1/2 h-8 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full rtl:translate-x-1/2`}
            >
              <span
                aria-hidden="true"
                className={
                  position === index
                    ? 'h-1.5 w-1.5 rounded-full bg-transparent'
                    : position < index
                      ? 'h-1.5 w-1.5 rounded-full bg-reasoning-contrast/60'
                      : 'h-1.5 w-1.5 rounded-full bg-text-muted/70'
                }
              />
              {tickVisible && (
                <span
                  aria-hidden="true"
                  className={`${styles.stepLabel} ${position === index ? 'font-medium text-text-primary' : 'text-text-secondary'}`}
                >
                  {step.tickLabel}
                </span>
              )}
            </Button>
          )
        })}
      </RangeSlider>
    </div>
  )
}
