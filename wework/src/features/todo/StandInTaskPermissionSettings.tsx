import type { StandInChannelTaskPolicy, StandInTaskPermissions } from '@/api/personalStandIn'
import { PermissionModeSelector } from '@/components/chat/composer/PermissionModeSelector'
import { SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'

export function StandInTaskPermissionSettings({
  value,
  channelPolicy,
  permissionsDisabled,
  channelPolicyDisabled,
  onChange,
  onChannelPolicyChange,
}: {
  value?: StandInTaskPermissions
  channelPolicy?: StandInChannelTaskPolicy
  permissionsDisabled: boolean
  channelPolicyDisabled: boolean
  onChange(value: StandInTaskPermissions): void
  onChannelPolicyChange(value: StandInChannelTaskPolicy): void
}) {
  const { t } = useTranslation('common')
  const manualReviewLabel = t('standIn.workspace.manual_tool_review')
  const issueCrossDeviceLabel = t('standIn.workspace.issue_cross_device')
  return (
    <>
      <SettingsRow
        data-testid="stand-in-task-permissions"
        className="px-0 max-md:[&_button]:min-h-11"
        label={t('standIn.workspace.task_permissions')}
        description={t('standIn.workspace.task_permissions_help')}
      >
        <PermissionModeSelector
          value={value?.permissionMode ?? 'read-only'}
          disabled={permissionsDisabled}
          showChevron
          onChange={permissionMode => onChange({ ...value, permissionMode })}
        />
      </SettingsRow>
      <SettingsRow
        className="px-0"
        label={manualReviewLabel}
        description={t('standIn.workspace.manual_tool_review_help')}
      >
        <SettingsSwitch
          data-testid="stand-in-manual-tool-review"
          aria-label={manualReviewLabel}
          checked={value?.commandApproval === 'manual'}
          disabled={permissionsDisabled}
          onCheckedChange={manual =>
            onChange({
              permissionMode: value?.permissionMode ?? 'read-only',
              commandApproval: manual ? 'manual' : 'ai',
            })
          }
        />
      </SettingsRow>
      <SettingsRow
        className="px-0"
        label={issueCrossDeviceLabel}
        description={t('standIn.workspace.issue_cross_device_help')}
      >
        <SettingsSwitch
          data-testid="stand-in-issue-cross-device"
          aria-label={issueCrossDeviceLabel}
          checked={channelPolicy?.issue?.crossDevice !== false}
          disabled={channelPolicyDisabled}
          onCheckedChange={crossDevice =>
            onChannelPolicyChange({
              ...channelPolicy,
              issue: { ...channelPolicy?.issue, crossDevice },
            })
          }
        />
      </SettingsRow>
    </>
  )
}
