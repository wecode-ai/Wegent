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
          commandApproval={value?.commandApproval ?? 'manual'}
          defaultFullAccessCommandApproval="automatic"
          disabled={permissionsDisabled}
          showChevron
          onChange={(permissionMode, commandApproval) => {
            const approval =
              permissionMode === 'full-access'
                ? (commandApproval ?? value?.commandApproval)
                : undefined
            onChange({ permissionMode, ...(approval ? { commandApproval: approval } : {}) })
          }}
          onCommandApprovalChange={commandApproval =>
            onChange({ permissionMode: 'full-access', commandApproval })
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
