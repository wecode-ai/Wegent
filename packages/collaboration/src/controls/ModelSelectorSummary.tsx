import type { CSSProperties } from 'react'
import { ChevronRight, RotateCcw } from 'lucide-react'
import { useElementWidth } from '../dom-events'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { FastModeIcon } from './FastModeIcon'
import styles from './ModelSelector.module.css'

const MARQUEE_OVERFLOW_THRESHOLD_PX = 2
const MARQUEE_GAP_PX = 40
const MARQUEE_SPEED_PX_PER_SEC = 32
const MARQUEE_SCROLL_PHASE_RATIO = 0.84

interface ModelSelectorSummaryProps {
  translate: CollaborationTranslate
  active?: boolean
  showFixedModelLabel: boolean
  sourceLabel?: string
  modelName: string
  reasoningLabel?: string
  persistent?: boolean
  presetLabel?: string
  fastModeState: { available: boolean; enabled: boolean }
  onToggleFastMode: () => void
  onOpenModels: () => void
  onReset?: () => void
}

export function ModelSelectorSummary({
  translate: t,
  active = true,
  showFixedModelLabel,
  sourceLabel,
  modelName,
  reasoningLabel,
  persistent,
  presetLabel,
  fastModeState,
  onToggleFastMode,
  onOpenModels,
  onReset,
}: ModelSelectorSummaryProps) {
  const [viewportWidth, observeViewport] = useElementWidth<HTMLSpanElement>(active, {
    initialMeasure: false,
  })
  const [nameWidth, observeName] = useElementWidth<HTMLSpanElement>(active, {
    initialMeasure: false,
    resetKey: modelName,
  })
  const overflows =
    active && viewportWidth > 0 && nameWidth - viewportWidth > MARQUEE_OVERFLOW_THRESHOLD_PX
  const loopDistance = Math.ceil(nameWidth + MARQUEE_GAP_PX)
  const marqueeDuration = loopDistance / MARQUEE_SPEED_PX_PER_SEC / MARQUEE_SCROLL_PHASE_RATIO
  const marqueeStyle = overflows
    ? ({
        '--model-name-loop-distance': `${loopDistance}px`,
        '--model-name-marquee-duration': `${marqueeDuration.toFixed(2)}s`,
        '--model-name-marquee-gap': `${MARQUEE_GAP_PX}px`,
      } as CSSProperties)
    : undefined

  return (
    <div
      data-testid="model-simple-header"
      data-explicit-model={!presetLabel && showFixedModelLabel}
      className={persistent ? 'px-2 pb-3 pt-4' : 'px-2 pt-1'}
    >
      <div className="relative flex min-h-7 items-center justify-between gap-2">
        <span
          data-testid="model-simple-source"
          className={
            persistent ? 'sr-only' : 'min-w-0 text-xs text-text-secondary [overflow-wrap:anywhere]'
          }
        >
          {sourceLabel}
        </span>
        {persistent && (
          <span
            className={`${styles.persistentLabel} pointer-events-none absolute inset-x-8 text-center text-base font-semibold`}
          >
            {reasoningLabel}
          </span>
        )}
        <div
          className={
            persistent ? 'flex w-full justify-between' : 'flex shrink-0 items-center gap-1'
          }
        >
          {fastModeState.available && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="model-advanced-fast-mode-toggle"
              aria-pressed={fastModeState.enabled}
              aria-label={t('workbench.speed_fast', '快速')}
              title={t('workbench.speed_fast', '快速')}
              showTooltip={false}
              onClick={onToggleFastMode}
              data-enabled={fastModeState.enabled ? 'true' : 'false'}
              className={`${styles.fastModeToggle} flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring`}
            >
              <FastModeIcon className="h-4 w-4" />
            </ControlButton>
          )}
          {onReset && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="model-reset-default-button"
              aria-label={t('workbench.reset_default_model_settings', '重置模型设置')}
              title={t('workbench.reset_default_model_settings', '重置模型设置')}
              showTooltip={false}
              onClick={onReset}
              className="ms-auto flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-muted hover:text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <RotateCcw className="h-4 w-4" />
            </ControlButton>
          )}
        </div>
      </div>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="model-advanced-toggle"
        onClick={onOpenModels}
        className={`${styles.summaryButton} my-1 flex w-full min-w-0 items-center rounded-lg px-2 py-1 text-start hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring ${persistent ? 'justify-center gap-1' : 'justify-between gap-2'}`}
      >
        <span className={`flex min-w-0 flex-col items-start gap-1 ${persistent ? '' : 'flex-1'}`}>
          {!persistent && (presetLabel || showFixedModelLabel || reasoningLabel) && (
            <span className="flex max-w-full items-center gap-1.5 text-xs text-text-secondary">
              {(presetLabel || showFixedModelLabel) && (
                <span
                  data-testid="model-selection-mode"
                  className="min-w-0 font-medium [overflow-wrap:anywhere]"
                >
                  {presetLabel ?? t('workbench.model_fixed', '固定模型')}
                </span>
              )}
              {reasoningLabel && (
                <>
                  {(presetLabel || showFixedModelLabel) && (
                    <span aria-hidden="true" className="shrink-0 text-text-muted">
                      ·
                    </span>
                  )}
                  <span data-testid="model-simple-reasoning" className="shrink-0 whitespace-nowrap">
                    {reasoningLabel}
                  </span>
                </>
              )}
            </span>
          )}
          <span
            className={`flex min-w-0 gap-1 text-base ${persistent ? 'max-w-full items-center font-normal text-text-secondary' : 'w-full items-baseline font-medium text-text-primary'}`}
          >
            <span
              ref={observeViewport}
              data-testid="model-simple-name-viewport"
              data-marquee={overflows ? 'true' : undefined}
              title={overflows ? modelName : undefined}
              style={marqueeStyle}
              className={`${styles.modelNameViewport} ${persistent ? 'flex-[0_1_auto]' : 'flex-1'}`}
            >
              <span key={modelName} className={styles.modelNameTrack}>
                <span
                  ref={observeName}
                  data-testid="model-simple-name"
                  className={styles.modelNamePrimary}
                >
                  {modelName}
                </span>
                {overflows && (
                  <span aria-hidden="true" className={styles.modelNameClone}>
                    {modelName}
                  </span>
                )}
              </span>
              {overflows && (
                <span
                  key={`${modelName}-fade`}
                  aria-hidden="true"
                  className={styles.modelNameFadeStart}
                />
              )}
            </span>
          </span>
        </span>
        <span
          data-testid="model-simple-list-action"
          className="flex shrink-0 items-center gap-1 text-sm text-text-secondary"
        >
          <span className={persistent ? 'sr-only' : undefined}>
            {t('workbench.model_list', 'Model list')}
          </span>
          <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
        </span>
      </ControlButton>
    </div>
  )
}
