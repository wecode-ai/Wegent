import type { StandInHandlingPolicy } from '@/api/personalStandIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { useState } from 'react'

export type ReplySource = 'dingtalk' | 'email' | 'custom'

interface ScopeSettings {
  name: string
  policy: StandInHandlingPolicy
  disabled: boolean
  testId: string
  onChange(policy: StandInHandlingPolicy): void
}

export function StandInReplyAuthorization({
  source,
  ...scope
}: ScopeSettings & { source: ReplySource }) {
  const { name, policy, disabled, testId, onChange } = scope
  const { t } = useTranslation('common')
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      {source === 'custom' && <ConnectionPermissions {...scope} />}
      <SettingsRow
        className="px-0"
        label={t('standIn.authorization.confirm_each')}
        description={!policy.askBeforeAct ? t('standIn.authorization.continuous') : undefined}
        children={
          <SettingsSwitch
            data-testid={`${testId}-confirm-replies`}
            disabled={disabled}
            aria-label={t('standIn.authorization.for_source', { name })}
            checked={policy.askBeforeAct}
            onCheckedChange={confirm => {
              if (confirm) onChange({ ...policy, askBeforeAct: true })
              else setConfirming(true)
            }}
          />
        }
      />
      <ConfirmDialog
        open={confirming}
        title={t('standIn.authorization.allow_title')}
        description={t(
          source === 'email'
            ? 'standIn.authorization.allow_description_email'
            : source === 'custom'
              ? 'standIn.authorization.allow_description_custom'
              : 'standIn.authorization.allow_description',
          { name }
        )}
        cancelLabel={t('standIn.cancel')}
        confirmLabel={t('standIn.authorization.allow')}
        cancelTestId={`${testId}-keep-confirmation`}
        confirmTestId={`${testId}-allow-replies`}
        dialogTestId={`${testId}-authorization-dialog`}
        confirmDisabled={disabled}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          if (disabled) return
          onChange({ ...policy, askBeforeAct: false })
          setConfirming(false)
        }}
      />
    </>
  )
}

function ConnectionPermissions({ name, policy, disabled, testId, onChange }: ScopeSettings) {
  const { t } = useTranslation('common')
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      <SettingsRow
        className="px-0"
        label={t('standIn.authorization.use_environment')}
        description={t('standIn.authorization.environment_hint')}
        children={
          <SettingsSwitch
            data-testid={`${testId}-environment`}
            disabled={disabled}
            aria-label={t('standIn.authorization.environment_scope', { name })}
            checked={policy.useAssistantPermissions === true}
            onCheckedChange={enabled => {
              if (enabled) setConfirming(true)
              else onChange({ ...policy, useAssistantPermissions: false })
            }}
          />
        }
      />
      <ConfirmDialog
        open={confirming}
        title={t('standIn.authorization.environment_scope', { name })}
        description={t('standIn.authorization.environment_warning', { name })}
        cancelLabel={t('standIn.cancel')}
        confirmLabel={t('standIn.authorization.use_environment')}
        cancelTestId={`${testId}-keep-read-only`}
        confirmTestId={`${testId}-allow-environment`}
        dialogTestId={`${testId}-environment-dialog`}
        confirmDisabled={disabled}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          if (disabled) return
          onChange({ ...policy, useAssistantPermissions: true })
          setConfirming(false)
        }}
      />
    </>
  )
}
