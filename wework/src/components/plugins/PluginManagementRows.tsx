import type { ReactNode } from 'react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useOptionalAppearance } from '@/features/appearance'
import { useTranslation } from '@/hooks/useTranslation'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Copy, Ellipsis, Loader2, MessageCirclePlus, Trash2, Upload, UserCog } from 'lucide-react'
import { resolvePreferredPluginLogo } from './plugin-assets'
import type { PluginDistribution } from './pluginDistribution'
import { buildInstalledPluginSubtitle } from './pluginManagementSubtitle'
import { PluginSourceAvatar } from './PluginSourceAvatar'
import { isBundledInstalledPlugin } from './pluginSourcePresentation'
import { Tooltip } from '@/components/ui/tooltip'

export interface InstalledPluginItem {
  id: string | number
  name: string
  description: string
  enabled: boolean
  version?: string | null
  origin: 'created' | 'market'
  sourceLabel: string
  distribution: PluginDistribution
  updateAvailable: boolean
  componentCounts: Record<string, number>
  raw: InstalledPlugin
}

const distributionPillClass: Record<PluginDistribution, string> = {
  official: 'plugin-management-pill-official',
  workspace: 'plugin-management-pill-workspace',
  personal: 'plugin-management-pill-personal',
  public: 'plugin-management-pill-public',
  external: 'plugin-management-pill-external',
}

export function PluginManagementList({
  testId,
  children,
}: {
  testId: string
  children: ReactNode
}) {
  return (
    <div data-testid={testId} className="rounded-xl border border-border/30 bg-background">
      {children}
    </div>
  )
}

export function PluginManagementRow({
  testId,
  detail,
  children,
  content,
}: {
  testId: string
  detail?: { label: string; onOpen(): void }
  children: ReactNode
  content: ReactNode
}) {
  return (
    <article
      data-testid={testId}
      className="plugin-management-row grid min-h-[76px] grid-cols-1 items-center gap-x-3 gap-y-1 pb-2 md:grid-cols-[minmax(0,1fr)_auto] md:pb-0 border-b border-border/25 px-4 first:rounded-t-xl last:rounded-b-xl last:border-b-0"
    >
      {detail ? (
        <ControlButton
          variant="unstyled"
          type="button"
          aria-label={detail.label}
          className="grid min-h-[75px] grid-cols-[42px_minmax(0,1fr)] items-center gap-3 py-2 text-left focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus/30"
          onClick={detail.onOpen}
        >
          {content}
        </ControlButton>
      ) : (
        <div className="grid min-h-[75px] grid-cols-[42px_minmax(0,1fr)] items-center gap-3 py-2">
          {content}
        </div>
      )}
      {children}
    </article>
  )
}

export function InstalledPluginRow({
  plugin,
  marketplaceItem,
  onOpen,
  onTry,
  onPublish,
  publishLabel,
  onShare,
  shareLabel,
  onCopy,
  accountToggle,
  accountUninstall,
  onToggle,
  onUninstall,
  isUninstalling = false,
  availableUpdate,
  updating = false,
  updateDisabled = false,
  onUpdate,
}: {
  plugin: InstalledPluginItem
  marketplaceItem?: PluginMarketplaceItem
  onOpen?: () => void
  onTry?: () => void
  onPublish?: () => void
  publishLabel?: string
  onShare?: () => void
  shareLabel?: string
  onCopy?: () => void
  accountToggle: boolean
  accountUninstall: boolean
  onToggle: () => void
  onUninstall: () => void
  isUninstalling?: boolean
  availableUpdate?: { current?: string | null; version: string }
  updating?: boolean
  updateDisabled?: boolean
  onUpdate?: () => void
}) {
  const { t } = useTranslation('common')
  const appearanceMode = useOptionalAppearance()?.resolvedMode ?? 'light'
  const shareRecipient = marketplaceItem?.accessRole === 'recipient'
  const toggleAction = plugin.enabled
    ? t('workbench.plugins_disable_plugin', '停用插件')
    : t('workbench.plugins_enable_plugin', '启用插件')
  const toggleLabel = accountToggle
    ? t('workbench.plugin_device_toggle_all', { action: toggleAction })
    : toggleAction
  const logo = resolvePreferredPluginLogo({
    pluginKey: plugin.raw.spec.source.pluginKey,
    appearanceMode,
    interfaces: [plugin.raw.spec.interface, marketplaceItem?.interface],
  })
  const distributionLabel = isBundledInstalledPlugin(plugin.raw)
    ? t('workbench.plugins_source_builtin', '内置插件')
    : plugin.distribution === 'official'
      ? t('workbench.plugins_distribution_official', 'OpenAI官方')
      : plugin.distribution === 'workspace'
        ? t('workbench.plugins_distribution_workspace', '企业内部')
        : plugin.distribution === 'personal'
          ? t('workbench.plugins_distribution_personal', '个人创建')
          : plugin.distribution === 'external'
            ? t('workbench.plugins_distribution_external', '第三方市场')
            : t('workbench.plugins_distribution_public', 'Wework官方')
  const subtitle = buildInstalledPluginSubtitle(plugin, marketplaceItem, t)
  const recoveryError = plugin.raw.spec.sourcePayload?.runtimeRecoveryError
  const needsRecovery = typeof recoveryError === 'string' && Boolean(recoveryError.trim())

  const mainContent = (
    <>
      <PluginSourceAvatar
        testId={`installed-plugin-logo-frame-${plugin.id}`}
        imageTestId={`installed-plugin-logo-${plugin.id}`}
        className={[
          'plugin-management-logo',
          logo.source === 'provided' ? 'plugin-logo-provided' : 'plugin-logo-fallback',
        ].join(' ')}
        contrastPad={logo.contrastPad}
        distribution={plugin.distribution}
        logoUrl={logo.url}
        name={plugin.name}
        useInitial={logo.source === 'fallback'}
      />
      <div className="min-w-0">
        <strong className="block truncate text-base font-medium leading-5 text-text-primary">
          {plugin.name}
          <Tooltip label={plugin.sourceLabel ?? ''} onlyWhenTruncated="not-full">
            <span
              data-testid={`installed-plugin-origin-${plugin.id}`}
              className={`plugin-management-pill ${distributionPillClass[plugin.distribution]}`}
            >
              {distributionLabel}
            </span>
          </Tooltip>
          {plugin.updateAvailable && !availableUpdate && (
            <span className="plugin-management-pill plugin-management-pill-official">
              {t('workbench.plugins_update_available', '可更新')}
            </span>
          )}
        </strong>
        <small className="mt-0.5 block truncate text-sm leading-5 text-text-muted">
          {subtitle}
        </small>
        {availableUpdate && (
          <small className="mt-0.5 block text-sm text-text-secondary">
            {availableUpdate.current
              ? t(
                  onUpdate
                    ? 'workbench.plugins_update_version_pair'
                    : 'workbench.plugins_marketplace_version_hint',
                  {
                    current: availableUpdate.current.replace(/^v/i, ''),
                    target: availableUpdate.version.replace(/^v/i, ''),
                  }
                )
              : t('workbench.plugins_update_target_version', {
                  version: availableUpdate.version.replace(/^v/i, ''),
                })}
          </small>
        )}
        {needsRecovery && (
          <Tooltip label={recoveryError ?? ''} onlyWhenTruncated="not-full">
            <small
              role="status"
              data-testid={`installed-plugin-recovery-${plugin.id}`}
              className="block truncate text-sm leading-5 text-text-secondary"
            >
              {t('workbench.plugins_runtime_recovery_required')}
            </small>
          </Tooltip>
        )}
      </div>
    </>
  )

  return (
    <PluginManagementRow
      testId={`installed-plugin-row-${plugin.id}`}
      detail={
        onOpen
          ? {
              onOpen,
              label: t('workbench.plugins_view_plugin_detail', '查看 {{name}} 详情', {
                name: plugin.name,
              }),
            }
          : undefined
      }
      content={mainContent}
    >
      <div className="relative flex items-center gap-[7px]">
        {onUpdate && !isUninstalling && (
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid={`installed-plugin-update-${plugin.id}`}
            disabled={updateDisabled}
            onClick={onUpdate}
          >
            {updating && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            {t('workbench.plugins_update', '更新')}
          </ControlButton>
        )}
        {isUninstalling ? (
          <span
            role="status"
            data-testid={`installed-plugin-uninstalling-${plugin.id}`}
            className="inline-flex h-[30px] items-center gap-1.5 px-1.5 text-sm text-text-muted"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('workbench.plugins_uninstalling', '正在卸载')}
          </span>
        ) : onTry && !needsRecovery ? (
          <ControlButton
            variant="unstyled"
            type="button"
            aria-label={`${t('workbench.plugins_try_now', '立即对话')} ${plugin.name}`}
            data-testid={`installed-plugin-try-${plugin.id}`}
            className="flex h-[30px] w-[30px] items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
            onClick={onTry}
          >
            <MessageCirclePlus className="h-[17px] w-[17px]" strokeWidth={2} />
          </ControlButton>
        ) : null}
        {!isUninstalling && !shareRecipient && (
          <>
            {accountToggle && (
              <span className="text-xs text-text-secondary">
                {t('workbench.plugin_device_all')}
              </span>
            )}
            <Tooltip label={toggleLabel ?? ''} onlyWhenTruncated="not-full">
              <Switch
                checked={plugin.enabled}
                aria-label={`${toggleLabel} ${plugin.name}`}
                data-testid={`installed-plugin-toggle-${plugin.id}`}
                onCheckedChange={onToggle}
              />
            </Tooltip>
          </>
        )}
        {!isUninstalling && (
          <ActionMenu
            ariaLabel={t('workbench.plugins_more_actions', '更多操作') + ' ' + plugin.name}
            testId={`installed-plugin-actions-${plugin.id}`}
            menuTestId={`installed-plugin-actions-menu-${plugin.id}`}
            icon={Ellipsis}
            items={[
              ...(onShare
                ? [
                    {
                      testId: `installed-plugin-share-${plugin.id}`,
                      label: shareLabel || t('workbench.plugins_manage_access', '管理权限'),
                      icon: UserCog,
                      onSelect: onShare,
                    },
                  ]
                : []),
              ...(onPublish
                ? [
                    {
                      testId: `installed-plugin-publish-${plugin.id}`,
                      label: publishLabel || t('workbench.plugins_publish_to_marketplace', '发布'),
                      icon: Upload,
                      onSelect: onPublish,
                    },
                  ]
                : []),
              ...(onCopy
                ? [
                    {
                      testId: `installed-plugin-copy-${plugin.id}`,
                      label: t('workbench.plugins_copy_to_personal', '复制为个人插件'),
                      icon: Copy,
                      onSelect: onCopy,
                    },
                  ]
                : []),
              ...(onPublish || onShare || onCopy
                ? [{ id: 'uninstall-separator', label: '', separator: true }]
                : []),
              {
                testId: `installed-plugin-uninstall-${plugin.id}`,
                label: accountUninstall
                  ? t('workbench.plugin_device_uninstall_all')
                  : t('workbench.plugins_uninstall_plugin_action', '卸载插件'),
                icon: Trash2,
                danger: true,
                onSelect: onUninstall,
              },
            ]}
          />
        )}
      </div>
    </PluginManagementRow>
  )
}
