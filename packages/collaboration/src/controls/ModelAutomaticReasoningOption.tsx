import { Check } from 'lucide-react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { PersistentModeButton, type PersistentModeControl } from './PersistentModeButton'
import styles from './ModelSelector.module.css'

export function ModelAutomaticReasoningOption({
  translate: t,
  persistentMode,
}: {
  translate: CollaborationTranslate
  persistentMode?: PersistentModeControl
}) {
  return (
    <section className="space-y-2">
      <h3 className="px-1 text-xs font-semibold text-text-muted">
        {t('workbench.reasoning_level')}
      </h3>
      <div className="flex items-center gap-2 pb-1">
        <div className="min-w-0 flex-1">
          {persistentMode?.active ? (
            <span className={`${styles.persistentLabel} px-1 text-sm`}>
              {t('workbench.persistent_mode_hint', '持续推进任务，可能消耗更多额度')}
            </span>
          ) : (
            <ControlButton
              variant="primary"
              size="sm"
              type="button"
              data-testid="model-control-reasoning-auto"
              disabled
              className="flex h-11 min-w-[44px] items-center gap-2 rounded-full border border-text-primary bg-text-primary px-4 text-sm font-medium text-background disabled:cursor-default"
            >
              <span>{t('workbench.reasoning_auto')}</span>
              <Check className="h-4 w-4" />
            </ControlButton>
          )}
        </div>
        {persistentMode && <PersistentModeButton mode={persistentMode} translate={t} />}
      </div>
    </section>
  )
}
