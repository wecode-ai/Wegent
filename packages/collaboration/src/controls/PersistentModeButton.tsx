import type { CSSProperties, Ref } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { ModelSelectorProps } from './model-selector-types'
import { supportsPersistentMode, withPersistentMode, type ModelControlConfig } from './model-ui'
import { persistentLoop } from './persistentLoop'
import { pullLensPath } from './persistentPullGeometry'
import { persistentHoldMs, type PullStage } from './usePersistentPull'
import type { usePersistentUnlock } from './usePersistentUnlock'
import styles from './ModelSelector.module.css'

const joinedLens = { '--joined-lens': `path("${pullLensPath(0)}")` } as CSSProperties

export interface PersistentModeControl {
  active: boolean
  toggle: (previousReasoning?: string) => void
}

export function persistentModeControl(
  model: ModelSelectorProps['selectedModel'],
  options: ModelSelectorProps['selectedModelOptions'],
  reasoning: ModelControlConfig | undefined,
  selectOption: ModelSelectorProps['onSelectModelOption'],
  selectWithOptions: ModelSelectorProps['onSelectModelAndOptions']
): PersistentModeControl | undefined {
  if (!model || !selectOption || !supportsPersistentMode(model)) return
  const active = options.reasoning === 'persistent'
  return {
    active,
    toggle(previousReasoning) {
      const { reasoningBeforePersistent, ...fixed } = options
      if (active) {
        const nextReasoning = reasoning
          ? reasoning.options.some(option => option.value === reasoningBeforePersistent)
            ? reasoningBeforePersistent
            : reasoning.defaultValue
          : undefined
        if (nextReasoning !== undefined) {
          fixed.reasoning = nextReasoning
        } else {
          delete fixed.reasoning
        }
        if (selectWithOptions) selectWithOptions(model, fixed)
        else selectOption('reasoning', nextReasoning ?? '')
        return
      }
      const next = withPersistentMode(
        options,
        previousReasoning ?? options.reasoning ?? reasoning?.defaultValue
      )
      if (selectWithOptions) selectWithOptions(model, next)
      else selectOption('reasoning', next.reasoning)
    },
  }
}

export function PersistentModeButton({
  mode,
  translate: t,
  stage = 'idle',
  lens,
  onFilled,
  unlock,
}: {
  mode: PersistentModeControl
  translate: CollaborationTranslate
  stage?: PullStage
  lens?: Ref<SVGPathElement>
  onFilled?: () => void
  unlock?: ReturnType<typeof usePersistentUnlock>
}) {
  const active = mode.active && unlock?.preview === undefined
  return (
    <Button
      {...unlock?.handlers}
      type="button"
      variant="unstyled"
      data-testid="model-persistent-mode-toggle"
      data-pull-state={stage}
      aria-label={t('workbench.intelligence_persistent', 'Persistent')}
      aria-description={
        active && unlock
          ? t(
              'workbench.persistent_mode_exit',
              'Click ∞ or drag it left to return to the reasoning slider'
            )
          : t('workbench.persistent_mode_hint', 'Works longer and may use more quota')
      }
      aria-pressed={active}
      onClick={() => mode.toggle()}
      className={`${styles.persistentToggle} relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring`}
    >
      {stage === 'idle' && !(lens && active) && (
        <span
          aria-hidden="true"
          className="absolute size-7 rounded-full border border-border bg-background shadow-sm"
        />
      )}
      {lens && (
        <svg
          aria-hidden="true"
          data-pull-lens=""
          className={styles.pullLens}
          viewBox="-14 -14 28 28"
          style={joinedLens}
        >
          <path ref={lens} />
        </svg>
      )}
      <svg
        viewBox="0 0 16 16"
        className="relative h-4 w-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        aria-hidden="true"
      >
        <path d={persistentLoop} className={styles.persistentOutline} />
        {stage === 'holding' && (
          <path
            d={persistentLoop}
            pathLength={100}
            strokeDasharray="100 100"
            strokeLinecap="round"
            className={styles.persistentFill}
            style={{ animationDuration: `${persistentHoldMs}ms` }}
            onAnimationEnd={onFilled}
          />
        )}
      </svg>
    </Button>
  )
}
