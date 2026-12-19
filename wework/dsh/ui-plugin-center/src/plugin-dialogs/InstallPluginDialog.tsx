import { useTranslation } from '@/hooks/useTranslation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useRef } from 'react'
import type { PluginDistribution } from '@/components/plugins/pluginDistribution'
import { PluginInstallWarning } from '../PluginInstallWarning'
import { PluginSourceAvatar } from '@/components/plugins/PluginSourceAvatar'

export interface InstallPluginDialogTarget {
  id: string | number
  name: string
  publisher?: string | null
  version?: string | null
  connectionReleaseSha256?: string | null
  logoUrl?: string | null
  logoContrastPad?: boolean
  useLogoInitial?: boolean
  logoDistribution?: PluginDistribution
  showUnofficialWarning: boolean
  componentCount: number
  requiredConnectionNames?: string[]
}

interface InstallPluginDialogProps {
  plugin: InstallPluginDialogTarget
  confirmDisabled?: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function InstallPluginDialog({
  plugin,
  confirmDisabled = false,
  onCancel,
  onConfirm,
}: InstallPluginDialogProps) {
  const { t } = useTranslation('common')
  const dialogRef = useRef<HTMLElement>(null)
  const logo = plugin.logoUrl?.trim() || ''
  const useInitial = Boolean(plugin.useLogoInitial) || !logo
  const requiredConnectionNames = plugin.requiredConnectionNames ?? []
  const requiredConnectionName =
    requiredConnectionNames.length === 1 ? requiredConnectionNames[0]?.trim() || null : null

  return (
    <div
      className="plugin-dialog-overlay fixed inset-0 z-modal flex items-center justify-center px-6"
      onClick={onCancel}
    >
      <DialogSurface
        onClose={onCancel}
        initialFocus={
          plugin.showUnofficialWarning
            ? '[data-testid="install-plugin-dialog-cancel"]'
            : '[data-testid="install-plugin-dialog-confirm"]'
        }
        render={
          <section
            ref={dialogRef}
            aria-labelledby="install-plugin-dialog-title"
            data-testid="install-plugin-dialog"
            className="plugin-dialog-surface w-full max-w-[480px] overflow-hidden"
            onClick={event => event.stopPropagation()}
          />
        }
      >
        <div className="plugin-dialog-divider border-b px-6 py-5">
          <div className="flex items-center gap-3">
            <PluginSourceAvatar
              className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-lg border border-border/30 bg-background"
              contrastPad={plugin.logoContrastPad}
              distribution={plugin.logoDistribution}
              logoUrl={logo}
              name={plugin.name}
              useInitial={useInitial}
            />
            <div>
              <h2 id="install-plugin-dialog-title" className="heading-subsection">
                {t('workbench.plugins_install_plugin', '安装插件')}
              </h2>
              <p className="text-sm text-text-secondary">
                {t('workbench.plugins_install_scope_hint', '安装到当前账号，不绑定项目。')}
              </p>
            </div>
          </div>
        </div>
        <div className="space-y-3 px-6 py-5 text-sm leading-5 text-text-secondary">
          {plugin.showUnofficialWarning && <PluginInstallWarning />}
          <p>
            <strong className="text-text-primary">{plugin.name}</strong>
            {(plugin.publisher || plugin.version) && (
              <span className="text-text-muted">
                {' '}
                ·{' '}
                {[plugin.publisher, plugin.version ? `v${plugin.version}` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </p>
          {plugin.connectionReleaseSha256 && (
            <p className="break-all">
              {t('workbench.plugins_connection_release_confirmation', {
                version: plugin.version,
                sha256: plugin.connectionReleaseSha256,
              })}
            </p>
          )}
          <ul className="list-disc space-y-1 pl-5">
            {plugin.componentCount > 0 && (
              <li>
                {t('workbench.plugins_install_gain_components', {
                  count: plugin.componentCount,
                  defaultValue: `包含 ${plugin.componentCount} 项能力`,
                })}
              </li>
            )}
            <li>{t('workbench.plugins_install_gain_all_chats', '所有对话可用')}</li>
            {requiredConnectionNames.length > 0 && (
              <li>
                {requiredConnectionName
                  ? t('workbench.plugins_install_connection_required_named', {
                      name: requiredConnectionName,
                      defaultValue: `需要连接 ${requiredConnectionName}`,
                    })
                  : t('workbench.plugins_install_connection_required', '需要连接所需应用')}
              </li>
            )}
          </ul>
        </div>
        <div className="plugin-dialog-divider flex justify-end gap-2 border-t px-6 py-4">
          <ControlButton
            variant="ghost"
            type="button"
            data-testid="install-plugin-dialog-cancel"
            onClick={onCancel}
          >
            {t('workbench.cancel', '取消')}
          </ControlButton>
          <ControlButton
            variant="primary"
            type="button"
            data-testid="install-plugin-dialog-confirm"
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {requiredConnectionNames.length > 0
              ? requiredConnectionName
                ? t('workbench.plugins_install_and_connect_named', {
                    name: requiredConnectionName,
                    defaultValue: `安装并连接 ${requiredConnectionName}`,
                  })
                : t('workbench.plugins_install_and_connect', '安装并连接')
              : t('workbench.plugins_install_plugin', '安装插件')}
          </ControlButton>
        </div>
      </DialogSurface>
    </div>
  )
}
