import { useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { updateAppPreferences } from '@/desktop/appPreferences'
import type { QuickPhraseEntry } from '@wegent/chat-core/composer-quick-phrases'
import { useQuickPhrases } from '@/hooks/useQuickPhrases'
import { SettingsPage } from '@/components/settings/settings-ui'
import { track } from '@/telemetry/client'
import {
  QuickPhrasesSettingsEditor,
  type QuickPhraseChangeAction,
} from '@/components/settings/QuickPhrasesEditor'

export function QuickPhrasesSettingsPage() {
  const { t } = useTranslation('common')
  const phrases = useQuickPhrases()
  const [error, setError] = useState('')

  const save = async (next: QuickPhraseEntry[], action: QuickPhraseChangeAction) => {
    try {
      await updateAppPreferences({ quickPhrases: next })
      setError('')
      track('feature_action_completed', { domain: 'quick_phrase', action })
    } catch (cause) {
      track('operation_failed', { operation: 'quick_phrase_action' })
      setError(t('workbench.quick_phrases_save_error', '无法保存快捷短语，请重试'))
      throw cause
    }
  }
  return (
    <SettingsPage data-testid="quick-phrases-settings-page">
      {error && (
        <div
          role="alert"
          className="mb-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}
      <QuickPhrasesSettingsEditor phrases={phrases} onChange={save} />
    </SettingsPage>
  )
}
