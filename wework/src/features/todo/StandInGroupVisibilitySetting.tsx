import { ApiError } from '@/api/http'
import type {
  AssistantGroupVisibility,
  PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { reportStandInError } from '@/lib/stand-in-error-message'
import { useId, useState } from 'react'
import { StandInSettingsError } from './StandInSettingsLayout'

export interface GroupVisibilitySource {
  account: PersonalAssistantAccount
  api: NonNullable<WorkbenchServices['personalAssistantAccountApi']>
  readAccount(): PersonalAssistantAccount | undefined
  publishAccount(account: PersonalAssistantAccount): void
}

/** Keep account privacy editable even when the executor cannot load its profile. */
export function StandInGroupVisibilitySetting({
  source,
  disabled,
  onPendingChange,
  onSaved,
  onReload,
}: {
  source: GroupVisibilitySource
  disabled?: boolean
  onPendingChange?(pending: boolean): void
  onSaved?(previous: string, revision: string): void
  onReload?(): void
}) {
  const { t } = useTranslation('common')
  const descriptionId = useId()
  const [pending, setPending] = useState<'saving' | 'loading' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const { account, api, readAccount, publishAccount } = source
  const update = async (value?: AssistantGroupVisibility) => {
    if (pending || disabled) return
    onPendingChange?.(true)
    setPending(value ? 'saving' : 'loading')
    setError(null)
    try {
      const next = value
        ? await api.updateGroupVisibility(account.revision, value)
        : await api.get()
      if (!next) throw new Error('Personal assistant account is unavailable')
      if (readAccount() !== account) throw new ApiError('Personal assistant changed', 409)
      publishAccount(next)
      if (value) onSaved?.(account.revision, next.revision)
      else if (account.revision !== next.revision) onReload?.()
    } catch (cause) {
      reportStandInError('assistant_group_visibility', cause)
      setError(
        cause instanceof ApiError && cause.status === 409
          ? t('standIn.errors.version_conflict')
          : t('standIn.workspace.group_visibility_failed')
      )
    } finally {
      setPending(null)
      onPendingChange?.(false)
    }
  }

  const label = t('standIn.workspace.group_visibility')
  return (
    <SettingsRow
      className="mt-4 px-0"
      layout="stacked"
      headerAction={
        <>
          {pending && (
            <span role="status" className="text-xs text-text-secondary">
              {t(`standIn.${pending}`)}
            </span>
          )}
          <SettingsSwitch
            aria-label={label}
            aria-describedby={descriptionId}
            data-testid="stand-in-group-visibility"
            checked={(account.groupVisibility ?? 'owners') === 'owners'}
            disabled={disabled || !!pending || !!error}
            onCheckedChange={checked => void update(checked ? 'owners' : 'private')}
          />
        </>
      }
      label={label}
      description={
        <>
          <span id={descriptionId}>{t('standIn.workspace.group_visibility_help')}</span>
          <StandInSettingsError
            error={error}
            retry={{
              testId: 'stand-in-group-visibility-reload',
              disabled: disabled || !!pending,
              onClick: () => void update(),
            }}
          />
        </>
      }
    />
  )
}
