import { updateAppPreferences, type AppPreferencesPatch } from '@/desktop/appPreferences'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { useTranslation } from '@/hooks/useTranslation'
import { useState } from 'react'
import { ReplyPredictionLearningSettings } from './ReplyPredictionLearningSettings'
import { SettingsRow, SettingsSwitch } from './settings-ui'

export function ReplyPredictionSettings() {
  const { t } = useTranslation('common')
  const state = useAppPreferencesState()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const enabled = state?.preferences.replyPredictionsEnabled ?? false
  async function save(patch: AppPreferencesPatch) {
    setSaving(true)
    setError(false)
    try {
      await updateAppPreferences(patch)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div data-testid="reply-prediction-settings">
      <SettingsRow
        className="py-4"
        labelClassName="font-normal"
        label={t('workbench.reply_prediction_enable')}
        description={t('workbench.reply_prediction_description')}
        children={
          <SettingsSwitch
            checked={enabled}
            disabled={!state?.loaded || saving}
            onCheckedChange={next => void save({ replyPredictionsEnabled: next })}
            aria-label={t('workbench.reply_prediction_enable')}
            data-testid="reply-prediction-enabled"
          />
        }
      />
      {error && (
        <p role="alert" className="text-sm text-destructive wework:text-red-500">
          {t('workbench.reply_prediction_save_failed')}
        </p>
      )}
      {enabled && <ReplyPredictionLearningSettings disabled={!state?.loaded || saving} />}
    </div>
  )
}
