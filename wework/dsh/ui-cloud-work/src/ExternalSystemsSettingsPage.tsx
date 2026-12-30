import { SettingsPage, SettingsPageHeader } from '@/components/settings/settings-ui'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { DshSettingsSectionSurface } from '@/features/dsh-runtime/DshSettingsSectionSurface'
import { useTranslation } from '@/hooks/useTranslation'
import { ConnectorConnectionsSection } from './ConnectorConnectionsSection'

export default function ExternalSystemsSettingsPage({
  showHeader = true,
}: {
  showHeader?: boolean
}) {
  const { t } = useTranslation('common')
  const cloud = useOptionalCloudConnection()
  return (
    <SettingsPage data-testid="external-systems-settings-page">
      {showHeader && <SettingsPageHeader title={t('workbench.settings_nav_external_systems')} />}
      <div className="space-y-5">
        <DshSettingsSectionSurface page="external-systems" />
        {cloud?.isConnected ? (
          <ConnectorConnectionsSection apiBaseUrl={cloud.apiBaseUrl ?? null} token={cloud.token} />
        ) : (
          <p className="text-sm text-text-secondary">
            {t('workbench.plugins_connector_cloud_required')}
          </p>
        )}
      </div>
    </SettingsPage>
  )
}
