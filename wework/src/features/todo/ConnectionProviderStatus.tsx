import type { ConnectionProviderDescriptor } from '@/api/standIn'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2 } from 'lucide-react'
import {
  isConnectionProviderBlocked,
  providerPackageName,
  type createConnectionSettingsModel,
} from './standInConnectionSettingsModel'

export function ConnectionProviderStatus({
  provider,
  disabled,
  model,
  local,
  deviceName,
}: {
  provider: ConnectionProviderDescriptor
  disabled: boolean
  model: ReturnType<typeof createConnectionSettingsModel>
  local: boolean
  deviceName?: string
}) {
  const { api, installing, enabling } = model.getSnapshot()
  const canEnableDependencies = Boolean(api?.enableConnectionDependencies)
  const canEnablePlugin =
    local && Boolean(providerPackageName(provider)) && Boolean(api?.enableConnectionPlugin)
  const { t } = useTranslation('common')
  const status = provider.availability.status
  if (!isConnectionProviderBlocked(provider)) return null
  const message = provider.availability.code
    ? getStandInErrorMessage({ code: provider.availability.code })
    : t('standIn.workspace.connection_status_' + status, {
        defaultValue: t('standIn.workspace.connection_unavailable'),
      })
  return (
    <div className="flex flex-col items-start gap-2.5">
      <p className={status === 'error' ? 'text-sm text-error' : 'text-sm text-text-secondary'}>
        {message}
      </p>
      {deviceName &&
        (status === 'dependency_missing' ||
          (status === 'dependency_disabled' && canEnableDependencies)) && (
          <p className="text-sm text-text-secondary">
            {t('workbench.device_auth_dependency_scope')}
          </p>
        )}
      {deviceName &&
        !canEnablePlugin &&
        ['plugin_disabled', 'plugin_unavailable'].includes(status) && (
          <p className="text-sm text-text-secondary">
            {t('workbench.device_auth_enable_on_device', { device: deviceName })}
          </p>
        )}
      {status === 'dependency_missing' ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-install-dependencies-${provider.id}`}
          disabled={disabled || installing}
          onClick={() => void model.install(provider)}
        >
          {installing && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            installing
              ? 'standIn.workspace.installing_dependencies'
              : 'standIn.workspace.install_dependencies'
          )}
        </ControlButton>
      ) : status === 'dependency_disabled' && canEnableDependencies ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-enable-dependencies-${provider.id}`}
          disabled={disabled || enabling}
          onClick={() => void model.enableDependencies(provider)}
        >
          {enabling && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            enabling ? 'standIn.workspace.enabling_plugin' : 'standIn.workspace.enable_dependencies'
          )}
        </ControlButton>
      ) : (status === 'plugin_disabled' || status === 'plugin_unavailable') && canEnablePlugin ? (
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          data-testid={`stand-in-enable-plugin-${provider.id}`}
          disabled={disabled || enabling}
          onClick={() => void model.enablePlugin(provider)}
        >
          {enabling && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t(
            enabling
              ? 'standIn.workspace.enabling_plugin'
              : 'standIn.workspace.enable_connection_plugin'
          )}
        </ControlButton>
      ) : (
        <ControlButton
          variant="outline"
          size="sm"
          type="button"
          data-testid={`stand-in-refresh-provider-${provider.id}`}
          disabled={disabled}
          onClick={() => void model.reload()}
        >
          {t('standIn.workspace.connection_retry')}
        </ControlButton>
      )}
    </div>
  )
}
