import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInSettingsEntry, type StandInSettingsShortcut } from './StandInSettingsLayout'
import type { StandInRole } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { StandInBackgroundModel } from './StandInBackgroundModel'

export function StandInSelfLearningSetting({
  role,
  services,
  onModelChange,
  disabled,
  onChange,
  report,
  onOpenReport,
}: {
  role: StandInRole
  services: WorkbenchServices
  onModelChange(value: StandInRole['selfLearningModel']): void
  disabled: boolean
  onChange(enabled: boolean): void
  report?: StandInSettingsShortcut
  onOpenReport(): void
}) {
  const { t } = useTranslation('common')
  const label = t('standIn.workspace.self_learning')
  return (
    <SettingsGroup className="mt-4 rounded-lg bg-transparent">
      <SettingsRow
        className="px-3"
        label={label}
        description={t('standIn.workspace.self_learning_help')}
      >
        <SettingsSwitch
          aria-label={label}
          data-testid="stand-in-self-learning-toggle"
          checked={role.selfLearningEnabled === true}
          disabled={disabled}
          onCheckedChange={onChange}
        />
      </SettingsRow>
      <StandInBackgroundModel
        kind="learning"
        role={role}
        services={services}
        value={role.selfLearningModel}
        disabled={disabled}
        onChange={onModelChange}
      />
      {report && (
        <StandInSettingsEntry
          grouped
          testId={report.testId}
          label={report.label}
          disabled={disabled}
          onClick={onOpenReport}
        />
      )}
    </SettingsGroup>
  )
}
