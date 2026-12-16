import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'

export function PersistentModeSetting({
  enabled,
  onChange,
}: {
  enabled: boolean
  onChange: (enabled: boolean) => void
}) {
  const { t } = useTranslation('common')
  const label = t('workbench.general_settings_persistent_mode')
  return (
    <SettingsGroup>
      <SettingsRow
        label={label}
        description={t('workbench.general_settings_persistent_mode_description')}
      >
        <SettingsSwitch
          data-testid="general-persistent-mode-toggle"
          aria-label={label}
          checked={enabled}
          onCheckedChange={onChange}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}
