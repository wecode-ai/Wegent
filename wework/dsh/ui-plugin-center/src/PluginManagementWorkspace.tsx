import { DeviceManagementButton } from '@/features/device-management/DeviceManagementButton'
import { ManagedPluginSection } from './ManagedPluginSection'
import { getToken } from '@/api/auth'
import { createHttpClient } from '@/api/http'
import { resolveRuntimeProviderExtension } from '@/providers'
import { createPluginApi } from '@/api/plugins'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { DesktopTopBar } from '@/components/layout/DesktopTopBar'
import { getRuntimeConfig } from '@/config/runtime'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { WEWORK_PERSONAL_MARKETPLACE_ID } from '@/features/plugins/builtinPlugins'
import { INTERNAL_DEVICE_MARKETPLACE_ID } from '@/features/plugins/marketplaceIdentity'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'
import { createLocalFirstPluginApi } from '@/features/plugins/pluginLocalSync'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import { buildPluginDetailRoute } from '@/features/plugins/pluginNavigation'
import { queuePluginTrial } from '@/features/plugins/pluginTrial'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import type { InstalledPlugin } from '@/types/api'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import type { ReactNode } from 'react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { CoreDshPluginManagementSection } from './CoreDshPluginManagementSection'
import { findMarketplaceItemForInstalled } from '@/components/plugins/findMarketplaceItemForInstalled'
import {
  isWegentManagedStorePlugin,
  linkedCloudPluginId,
} from '@/components/plugins/installedPluginMerge'
import { UninstallPluginDialog } from './plugin-dialogs/UninstallPluginDialog'
import {
  installedPluginMarketplaceId,
  marketplaceItemMarketplaceId,
} from '@/components/plugins/pluginDistribution'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import { InstalledPluginRow } from '@/components/plugins/PluginManagementRows'
import {
  createPluginManagementSource,
  findGitMarketplaceVersionHint,
  resolvePublishedPluginUpdate,
  type PluginManagementTab,
} from './pluginManagementSource'
import { PluginMarketplaceManagement } from './PluginMarketplaceManagement'
import { CustomMcpManagement } from './mcp/CustomMcpManagement'
import { PluginOperationNotice } from './PluginOperationNotice'
import { resolvePluginOwnerActions } from './pluginOwnerActions'
import {
  findPackableCreatedPlugin,
  isPackableCreatedPlugin,
  marketplaceItemOwnsLocalCreatedPackage,
} from './pluginOwnerLocalPackage'

function tryPluginInChat(plugin: InstalledPlugin) {
  queuePluginTrial(plugin, { openInNewChat: true })
  navigateTo('/')
}

interface PluginManagementWorkspaceProps {
  initialTab?: PluginManagementTab
  onCloseMcpShortcut?(): void
  sidebarCollapsed?: boolean
  topBarLeftActions?: ReactNode
  cloudApiBaseUrl?: string
  cloudToken?: string | null
  onCreateWeworkPlugin?: () => Promise<void>
}

export function PluginManagementWorkspace(props: PluginManagementWorkspaceProps) {
  const cacheKey = pluginMarketplaceCacheKey(
    props.cloudApiBaseUrl || getRuntimeConfig().apiBaseUrl,
    props.cloudToken
  )
  const deviceId = isDesktopRuntime() ? getKnownLocalExecutorDeviceId() || '' : ''
  return <PluginManagementWorkspaceContent key={`${cacheKey}:${deviceId}`} {...props} />
}

function PluginManagementWorkspaceContent({
  initialTab,
  onCloseMcpShortcut,
  sidebarCollapsed = false,
  topBarLeftActions,
  cloudApiBaseUrl,
  cloudToken,
  onCreateWeworkPlugin,
}: PluginManagementWorkspaceProps) {
  const { t } = useTranslation('common')

  const runtime = getRuntimeConfig()
  const resolvedCloudApiBaseUrl = cloudApiBaseUrl || runtime.apiBaseUrl
  const marketplaceCacheKeyValue = useMemo(
    () => pluginMarketplaceCacheKey(resolvedCloudApiBaseUrl, cloudToken),
    [cloudToken, resolvedCloudApiBaseUrl]
  )
  const knownDeviceId = isDesktopRuntime() ? getKnownLocalExecutorDeviceId() || '' : ''
  const cloudAvailable = Boolean(cloudToken === undefined ? getToken() : cloudToken)

  const showCoreDshTab = isElectronRuntime()
  const localPluginApi = useMemo(
    () => resolveRuntimeProviderExtension('plugins').createLocalPluginApi(),
    []
  )
  const cloudPluginApi = useMemo(() => {
    const profile = {
      apiBaseUrl: resolvedCloudApiBaseUrl,
      token: cloudToken === undefined ? getToken() : cloudToken,
    }
    const api = createPluginApi(
      createHttpClient({
        baseUrl: profile.apiBaseUrl,
        getToken: () => profile.token,
        ...(cloudToken === undefined ? {} : { redirectOnUnauthorized: false }),
      }),
      resolvedCloudApiBaseUrl
    )
    const deviceApi = createLocalDevicePluginApi(api, deviceId =>
      resolveLocalPluginDeviceRouteId(deviceId, profile)
    )
    return {
      ...deviceApi,
      updatePublishedRelease: createLocalFirstPluginApi(api, deviceApi, profile)
        .updateInstalledPlugin,
    }
  }, [cloudToken, resolvedCloudApiBaseUrl])

  const workspaceSource = useMemo(
    () =>
      createPluginManagementSource({
        initialTab: showCoreDshTab ? initialTab : 'codex',
        cacheKey: marketplaceCacheKeyValue,
        knownDeviceId,
        localPluginApi,
        cloudPluginApi,
        cloudAvailable,
      }),
    [
      marketplaceCacheKeyValue,
      knownDeviceId,
      localPluginApi,
      cloudPluginApi,
      cloudAvailable,
      initialTab,
      showCoreDshTab,
    ]
  )
  const observation = useMemo(() => workspaceSource.observe(t), [workspaceSource, t])
  const {
    installedPlugins,
    marketplaceItems,
    publishedMarketplaceItems,
    isLoadingPlugins,
    pendingUninstall,
    uninstallingPluginIds,
    pluginOperationNotice,
    activeTab,
    updatingPluginId,
    currentDeviceId,
    checkingMarketplaces,
    gitMarketplaceVersions,
  } = useSyncExternalStore(
    observation.subscribe,
    workspaceSource.getSnapshot,
    workspaceSource.getSnapshot
  )
  const {
    setPendingUninstall,
    setPluginOperationNotice,
    setActiveTab,
    toggleInstalledPlugin,
    requestUninstallPlugin,
    confirmUninstallPlugin,
    copyMarketplacePlugin,
    preparePublishedPluginUpdate,
    updatePublishedPlugin,
    checkGitMarketplace,
    reconcileGitMarketplaceSources,
    removeConfiguredMarketplaceFromInventory,
    refresh,
  } = workspaceSource
  const [pendingUpdate, setPendingUpdate] = useState<{
    id: string | number
    name: string
    releaseId: number
    expectedCurrentReleaseId: number
    version: string
  } | null>(null)
  const tabs = [
    {
      id: 'codex',
      label: t('workbench.plugins_wework_surface', 'Codex 插件'),
      testId: 'plugin-management-surface-wework',
    },
    {
      id: 'core-dsh',
      label: t('workbench.plugins_core_dsh_surface', 'Wework 插件'),
      testId: 'plugin-management-surface-core-dsh',
    },
    {
      id: 'mcp',
      label: t('workbench.plugin_management_tab_mcp'),
      testId: 'plugin-management-surface-mcp',
    },
    {
      id: 'marketplaces',
      label: t('workbench.plugins_marketplace_sources'),
      testId: 'plugin-management-surface-marketplaces',
    },
  ] satisfies { id: PluginManagementTab; label: string; testId: string }[]

  const marketplaceById = useMemo(
    () => new Map(marketplaceItems.map(item => [String(item.id), item])),
    [marketplaceItems]
  )
  const createdPluginSlug = (plugin: InstalledPluginItem) =>
    plugin.raw.spec.source.pluginKey.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')

  const findOwnedMarketplacePlugin = (plugin: InstalledPluginItem) => {
    const associated = findMarketplaceItemForInstalled(plugin, marketplaceItems)
    if (associated?.accessRole) return associated.accessRole === 'owner' ? associated : undefined
    if (
      isWegentManagedStorePlugin(plugin.raw) ||
      linkedCloudPluginId(plugin.raw) !== null ||
      plugin.raw.spec.pluginId != null
    )
      return undefined
    const slug = createdPluginSlug(plugin)
    return marketplaceItems.find(item => item.accessRole === 'owner' && item.name === slug)
  }

  const openInstalledPluginDetail = (plugin: InstalledPluginItem) => {
    const marketplaceItem =
      (typeof plugin.raw.spec.pluginId === 'number'
        ? marketplaceById.get(String(plugin.raw.spec.pluginId))
        : undefined) ?? findMarketplaceItemForInstalled(plugin, marketplaceItems)
    navigateTo(
      buildPluginDetailRoute({
        pluginName: marketplaceItem?.name || plugin.raw.spec.source.pluginKey,
        marketplaceName:
          (marketplaceItem && marketplaceItemMarketplaceId(marketplaceItem)) ||
          installedPluginMarketplaceId(plugin.raw) ||
          INTERNAL_DEVICE_MARKETPLACE_ID,
      })
    )
  }

  const openOwnerPublicationDetail = (plugin: InstalledPluginItem) => {
    const owned = findOwnedMarketplacePlugin(plugin)
    const target =
      findPackableCreatedPlugin(installedPlugins, [
        plugin.raw.spec.source.pluginKey,
        createdPluginSlug(plugin),
        plugin.name,
        owned?.name,
        owned?.displayName,
      ]) ?? (isPackableCreatedPlugin(plugin) ? plugin : null)
    const pluginName = target ? createdPluginSlug(target) : owned?.name
    if (!pluginName || (owned && owned.visibility !== 'personal')) {
      setPluginOperationNotice({
        id: `publish-missing-${plugin.id}`,
        kind: 'error',
        message: t(
          'workbench.plugins_publish_source_missing',
          '本地插件源文件不完整或未写入个人市场，请用「继续编辑」重新生成后再发布。'
        ),
      })
      return
    }
    navigateTo(
      buildPluginDetailRoute({
        pluginName,
        marketplaceName: WEWORK_PERSONAL_MARKETPLACE_ID,
      })
    )
  }

  const pluginOperationNoticeOverlay = pluginOperationNotice ? (
    <PluginOperationNotice
      notice={pluginOperationNotice}
      onDismiss={() => setPluginOperationNotice(null)}
    />
  ) : null

  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background text-text-primary">
      <DesktopTopBar
        testId="plugin-management-topbar"
        className={[
          'sticky top-0 z-30 shrink-0 border-b border-border/75 bg-background/95 backdrop-blur-xl',
          sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
        ].join(' ')}
        left={
          <>
            {topBarLeftActions}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="plugin-management-back-button"
              className="plugin-route-back-button"
              onClick={() => navigateTo('/plugins')}
            >
              ‹ {t('workbench.plugins_back_to_marketplace', '返回插件市场')}
            </ControlButton>
          </>
        }
      />

      <div
        data-testid="plugin-management-page-content"
        className={[
          'mx-auto flex w-full max-w-[1060px] flex-col px-5 pb-[68px] md:px-[26px]',
          sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
          'pt-[27px]',
        ].join(' ')}
      >
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="heading-base tracking-tight text-text-primary">
              {t('workbench.plugins_manage_plugins', '管理插件')}
            </h1>
            <p className="mt-1 text-sm leading-5 text-text-secondary">
              {t('workbench.plugins_manage_plugins_description', '管理已安装插件。')}
            </p>
          </div>
          <DeviceManagementButton />
        </header>
        <ManagedPluginSection />
        {showCoreDshTab ? (
          <TabsRoot
            value={activeTab}
            activation="automatic"
            loop
            onValueChange={next => {
              if (next) {
                onCloseMcpShortcut?.()
                setActiveTab(next)
              }
            }}
            render={<div className="contents" />}
          >
            <TabsList
              className="mb-5 flex min-h-11 items-end gap-6 overflow-x-auto border-b border-border md:min-h-0"
              aria-label={t('workbench.plugins_management_tabs_label', '插件类型')}
              data-testid="plugin-management-surface-tabs"
            >
              {tabs.map(tab => (
                <TabsTab
                  key={tab.id}
                  value={tab.id}
                  type="button"
                  id={`plugin-management-${tab.id}-tab`}
                  aria-controls={`plugin-management-${tab.id}-panel`}
                  data-testid={tab.testId}
                  className={[
                    'relative flex h-11 min-w-11 shrink-0 items-center justify-center px-0.5 text-sm font-medium transition-colors focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus/30 md:h-8 md:min-w-0',
                    activeTab === tab.id
                      ? 'text-text-primary'
                      : 'text-text-muted hover:text-text-secondary',
                  ].join(' ')}
                >
                  {tab.label}
                  {activeTab === tab.id && (
                    <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-text-primary" />
                  )}
                </TabsTab>
              ))}
            </TabsList>
          </TabsRoot>
        ) : null}
        {showCoreDshTab && activeTab === 'core-dsh' ? (
          <div
            id="plugin-management-core-dsh-panel"
            role="tabpanel"
            aria-labelledby="plugin-management-core-dsh-tab"
            data-testid="plugin-management-core-dsh-panel"
          >
            <CoreDshPluginManagementSection onCreatePlugin={onCreateWeworkPlugin} />
          </div>
        ) : null}
        {showCoreDshTab && activeTab === 'mcp' && (
          <CustomMcpManagement onCloseShortcut={onCloseMcpShortcut} />
        )}
        {showCoreDshTab && activeTab === 'marketplaces' && (
          <PluginMarketplaceManagement
            api={localPluginApi}
            checkingMarketplaces={checkingMarketplaces}
            onCheck={checkGitMarketplace}
            onSourcesLoaded={reconcileGitMarketplaceSources}
            onRemoved={removeConfiguredMarketplaceFromInventory}
            onReconcile={() => void refresh()}
          />
        )}
        {!showCoreDshTab || activeTab === 'codex' ? (
          <div
            id={showCoreDshTab ? 'plugin-management-codex-panel' : undefined}
            role={showCoreDshTab ? 'tabpanel' : undefined}
            aria-labelledby={showCoreDshTab ? 'plugin-management-codex-tab' : undefined}
            data-testid="plugin-management-codex-panel"
          >
            {isLoadingPlugins ? (
              <div className="py-10 text-sm text-text-secondary">
                {t('workbench.plugins_loading_plugins', '正在加载插件')}
              </div>
            ) : installedPlugins.length > 0 ? (
              <div
                data-testid="plugin-management-installed-list"
                className="rounded-[12px] border border-border/30 bg-background"
              >
                {installedPlugins.map(plugin => {
                  const marketplaceItem = plugin.raw.spec.pluginId
                    ? marketplaceById.get(String(plugin.raw.spec.pluginId))
                    : undefined
                  const listing =
                    marketplaceItem ?? findMarketplaceItemForInstalled(plugin, marketplaceItems)
                  const update = resolvePublishedPluginUpdate(
                    plugin,
                    findMarketplaceItemForInstalled(plugin, publishedMarketplaceItems)
                  )
                  const versionHint = findGitMarketplaceVersionHint(
                    plugin.raw,
                    gitMarketplaceVersions
                  )
                  const ownedMarketplace = findOwnedMarketplacePlugin(plugin)
                  const packableCreated =
                    listing && !marketplaceItemOwnsLocalCreatedPackage(listing)
                      ? null
                      : (findPackableCreatedPlugin(installedPlugins, [
                          plugin.raw.spec.source.pluginKey,
                          createdPluginSlug(plugin),
                          plugin.name,
                          ownedMarketplace?.name,
                          ownedMarketplace?.displayName,
                        ]) ?? (isPackableCreatedPlugin(plugin) ? plugin : null))
                  const ownerActions = resolvePluginOwnerActions({
                    isLocalCreated: Boolean(packableCreated),
                    ownedListing: ownedMarketplace ?? listing,
                  })
                  return (
                    <div
                      key={plugin.id}
                      className="border-b border-border/25 last:border-b-0 first:[&_.plugin-management-row]:rounded-t-[12px] last:[&_.plugin-management-row]:rounded-b-[12px]"
                    >
                      <InstalledPluginRow
                        plugin={plugin}
                        marketplaceItem={marketplaceItem}
                        availableUpdate={update ?? versionHint ?? undefined}
                        updating={updatingPluginId === plugin.id}
                        updateDisabled={updatingPluginId !== null || !currentDeviceId}
                        onUpdate={
                          update
                            ? async () => {
                                const expectedCurrentReleaseId = await preparePublishedPluginUpdate(
                                  update.id
                                )
                                if (expectedCurrentReleaseId === null) return
                                setPendingUpdate({
                                  id: plugin.id,
                                  name: plugin.name,
                                  releaseId: update.releaseId,
                                  expectedCurrentReleaseId,
                                  version: update.version,
                                })
                              }
                            : undefined
                        }
                        onOpen={() => openInstalledPluginDetail(plugin)}
                        onTry={() => tryPluginInChat(plugin.raw)}
                        onPublish={
                          ownerActions.showShareAction
                            ? () => openOwnerPublicationDetail(plugin)
                            : undefined
                        }
                        publishLabel={t('workbench.plugins_publish_to_marketplace', '发布')}
                        onShare={
                          ownerActions.canManageAccess
                            ? () => openOwnerPublicationDetail(plugin)
                            : undefined
                        }
                        shareLabel={t('workbench.plugins_manage_access', '管理权限')}
                        onCopy={
                          marketplaceItem?.accessRole === 'recipient' && marketplaceItem.allowCopy
                            ? async () => {
                                const copied = await copyMarketplacePlugin(marketplaceItem)
                                if (copied) openInstalledPluginDetail(copied)
                              }
                            : undefined
                        }
                        onToggle={() => toggleInstalledPlugin(plugin.id)}
                        onUninstall={() => requestUninstallPlugin(plugin.id, plugin.name)}
                        isUninstalling={uninstallingPluginIds.has(plugin.id)}
                      />
                    </div>
                  )
                })}
              </div>
            ) : (
              <div
                data-testid="plugin-management-empty-state"
                className="rounded-[14px] border border-dashed border-border/35 bg-background px-[42px] py-[42px] text-center text-text-muted"
              >
                <strong className="mb-1.5 block font-medium text-text-primary">
                  {t('workbench.plugins_no_installed_plugins', '还没有安装插件')}
                </strong>
                <p className="mb-3.5 text-sm leading-5">
                  {t(
                    'workbench.plugins_no_installed_plugins_hint',
                    '安装后的插件会集中显示在这里。'
                  )}
                </p>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="plugin-management-browse-marketplace-button"
                  className="inline-flex h-[31px] items-center rounded-lg bg-surface px-2.5 text-sm font-medium text-text-primary transition-colors hover:bg-muted focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/20"
                  onClick={() => navigateTo('/plugins')}
                >
                  {t('workbench.plugins_browse_marketplace', '浏览插件市场')}
                </ControlButton>
              </div>
            )}
          </div>
        ) : null}
      </div>
      {pluginOperationNoticeOverlay}
      {pendingUpdate && (
        <ConfirmDialog
          open
          title={t('workbench.plugins_update_title_named', { name: pendingUpdate.name })}
          description={t('workbench.plugins_update_confirm')}
          cancelLabel={t('common.cancel', '取消')}
          confirmLabel={t('workbench.plugins_update_target_version', {
            version: pendingUpdate.version.replace(/^v/i, ''),
          })}
          confirmTestId="plugin-management-update-confirm"
          dialogTestId="plugin-management-update-dialog"
          onClose={() => setPendingUpdate(null)}
          onConfirm={() => {
            setPendingUpdate(null)
            void updatePublishedPlugin(
              pendingUpdate.id,
              pendingUpdate.releaseId,
              pendingUpdate.expectedCurrentReleaseId
            )
          }}
        />
      )}
      {pendingUninstall && (
        <UninstallPluginDialog
          pluginName={pendingUninstall.name}
          scope={pendingUninstall.scope}
          onCancel={() => setPendingUninstall(null)}
          onConfirm={confirmUninstallPlugin}
        />
      )}
    </main>
  )
}
