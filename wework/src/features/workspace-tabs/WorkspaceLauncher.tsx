import { openWorkspaceTool, useWorkspaceTools } from './workspaceTools'
import { DshIcon } from '@/features/dsh-runtime/DshIcon'
import { memo, useMemo, useState, useSyncExternalStore } from 'react'
import {
  Bot,
  Boxes,
  CheckSquare2,
  ChevronDown,
  CloudOff,
  Columns3,
  LayoutGrid,
  Plus,
} from 'lucide-react'
import { ActionMenu } from '@wegent/collaboration/controls/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { useWorkspaceTabs } from './workspaceTabsContextValue'
import type { WorkspaceTabKind } from './workspaceTabs'
import { harnessAppsApi } from '@/api/local/harnessApps'
import { dshWorkspaceTabRoute, dshWorkspaceTabs } from '@/features/dsh-runtime/dshWorkspaceTabs'
import { ExperimentalBadge } from '@/features/experimental-features/ExperimentalBadge'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { harnessAppRoute } from '@/features/harness-apps/harnessAppTabs'
import { openRuntimeInteractionsTab } from '@/features/notifications/runtimeInteractionsNavigation'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { navigateTo } from '@/lib/navigation'

import { DEFAULT_AVAILABLE_KINDS } from './workspaceDisplayTabs'
import './workspace-launcher.css'

export function WorkspaceConnectionDialog({ onClose }: { onClose: () => void }) {
  return (
    <CloudConnectionDialog
      open
      onlineCloudDeviceCount={0}
      onClose={onClose}
      onOpenSettings={() => {
        onClose()
        navigateTo('/settings/connections')
      }}
    />
  )
}

interface WorkspaceLauncherProps {
  availableKinds?: readonly WorkspaceTabKind[]
  compact?: boolean
}
export const WorkspaceLauncher = memo(function WorkspaceLauncher({
  availableKinds = DEFAULT_AVAILABLE_KINDS,
  compact = false,
}: WorkspaceLauncherProps) {
  const { t, i18n } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const { tabs, selectTab, openTab } = workspace
  const cloud = useOptionalCloudConnection()
  const [cloudConnectionOpen, setCloudConnectionOpen] = useState(false)
  const agentAvailable = Boolean(cloud.isConnected && cloud.webUrl)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const tools = useWorkspaceTools(experimentalFeaturesEnabled)
  const label = t('workbench.workspace_tab_workbenches')
  const availableKindSet = useMemo(() => new Set(availableKinds), [availableKinds])
  const installedAppsResource = useMemo(
    () =>
      createAsyncResource('workspace-tab-installed-apps', () => harnessAppsApi.list(), {
        refreshOnSubscribe: true,
        failure: error =>
          console.warn('[Wework] failed to load installed Smart apps for the tab menu', error),
      }),
    []
  )
  const installedApps = useSyncExternalStore(
    addMenuOpen && experimentalFeaturesEnabled
      ? installedAppsResource.subscribe
      : subscribeIdleResource,
    installedAppsResource.getSnapshot,
    getIdleResourceSnapshot
  )
  const installedSmartApps = installedApps.data ?? []
  const registeredDshTabs = useSyncExternalStore(
    dshWorkspaceTabs.subscribe,
    dshWorkspaceTabs.getTabs,
    dshWorkspaceTabs.getTabs
  )
  const openNewTab = (kind: WorkspaceTabKind) => {
    if (!availableKindSet.has(kind)) return
    openTab(kind)
    setAddMenuOpen(false)
  }
  const openApp = (contentRoute: string, title: string) => {
    openWorkspaceTool(workspace, contentRoute, title)
    setAddMenuOpen(false)
  }
  const addMenuKinds = (
    [
      ['task', CheckSquare2, t('workbench.workspace_tab_task', '任务')],
      ['board', Columns3, t('workbench.workspace_tab_board', '协作')],
      ['agent', Bot, t('workbench.workspace_tab_agent', 'Wegent')],
    ] as const
  ).filter(([kind]) => availableKindSet.has(kind))
  const groupTabMenu = addMenuKinds.length > 0 && availableKindSet.has('auxiliary')
  const menuHeading = (id: string, label: string) => ({
    id,
    label,
    custom: <div className="px-2.5 py-1 text-xs text-text-secondary">{label}</div>,
  })

  return (
    <>
      <ActionMenu
        testId="workspace-tab-add"
        icon={Plus}
        showTriggerTooltip
        triggerLabel={
          compact ? undefined : (
            <>
              <LayoutGrid aria-hidden="true" className="size-4 shrink-0" />
              <span lang={i18n.language} className="workspace-launcher-label">
                {label}
              </span>
              <ChevronDown
                aria-hidden="true"
                lang={i18n.language}
                className="workspace-launcher-chevron size-3.5 shrink-0"
              />
            </>
          )
        }
        density="dense"
        triggerClassName={cn(
          compact
            ? 'ml-1 shrink-0'
            : 'shrink-0 gap-1 whitespace-nowrap px-1 text-sm text-text-primary',
          'electron-titlebar-interactive-region transition-colors hover:text-text-primary wework:hover:bg-black/[0.04] keyboard:focus-visible:ring-focus',
          addMenuOpen && 'bg-muted text-text-primary'
        )}
        open={addMenuOpen}
        onOpenChange={setAddMenuOpen}
        ariaLabel={compact ? t('workbench.workspace_tab_new', '新建标签页') : label}
        menuTestId="workspace-tab-add-menu"
        placement="bottom-start"
        width={220}
        items={
          !addMenuOpen
            ? []
            : [
                ...(groupTabMenu
                  ? [menuHeading('workspaces', t('workbench.workspace_tab_auxiliary'))]
                  : []),
                ...addMenuKinds.map(([kind, Icon, label]) => ({
                  testId: `workspace-tab-add-${kind}`,
                  label,
                  icon: kind === 'agent' && !agentAvailable ? CloudOff : Icon,
                  onSelect: () => {
                    if (kind === 'agent' && !agentAvailable) {
                      setAddMenuOpen(false)
                      setCloudConnectionOpen(true)
                      return
                    }
                    openNewTab(kind)
                  },
                })),
                ...(availableKindSet.has('auxiliary')
                  ? [
                      {
                        testId: 'workspace-tab-add-pending-interactions',
                        label: t('interactions.title', '待你处理'),
                        icon: CheckSquare2,
                        onSelect: () => {
                          openRuntimeInteractionsTab(
                            { tabs, selectTab, openTab },
                            t('interactions.title', '待你处理')
                          )
                          setAddMenuOpen(false)
                        },
                      },
                    ]
                  : []),
                ...(groupTabMenu &&
                (!compact || experimentalFeaturesEnabled || registeredDshTabs.length > 0)
                  ? [
                      { id: 'workspace-groups-divider', separator: true, label: null },
                      menuHeading('workbenches', t('workbench.workspace_tab_workbenches')),
                    ]
                  : []),
                ...(!compact && availableKindSet.has('auxiliary')
                  ? tools.flatMap(item => {
                      const route = item.path
                      if (!route) return []
                      const title = t(item.labelKey ?? item.id, item.label)
                      return [
                        {
                          testId: 'workspace-tab-add-tool-' + item.id,
                          label: title,
                          icon: ({ className }: { className?: string }) => (
                            <DshIcon name={item.icon} aria-hidden="true" className={className} />
                          ),
                          onSelect: () => openApp(route, title),
                        },
                      ]
                    })
                  : []),
                ...(availableKindSet.has('auxiliary') && experimentalFeaturesEnabled
                  ? [
                      ...installedSmartApps.map(installation => ({
                        testId: `workspace-tab-add-smart-app-${installation.id}`,
                        label: installation.manifest.displayName,
                        icon: Boxes,
                        onSelect: () =>
                          openApp(
                            harnessAppRoute(installation.id),
                            installation.manifest.displayName
                          ),
                      })),
                      {
                        testId: 'workspace-tab-add-smart-app',
                        label: (
                          <>
                            {t('workbench.smart_apps_manage', '管理智能工作台')}
                            <ExperimentalBadge
                              testId="workspace-tab-add-smart-app-experimental-badge"
                              className="ml-auto"
                            />
                          </>
                        ),
                        icon: Boxes,
                        onSelect: () =>
                          openApp(
                            '/sites?app_type=smart_app',
                            t('workbench.workspace_tab_sites', '应用')
                          ),
                      },
                    ]
                  : []),
                ...(availableKindSet.has('auxiliary')
                  ? [...registeredDshTabs]
                      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
                      .map(descriptor => ({
                        testId: `workspace-tab-add-dsh-${descriptor.id}`,
                        label: descriptor.title,
                        icon: Boxes,
                        onSelect: () =>
                          openApp(dshWorkspaceTabRoute(descriptor.id), descriptor.title),
                      }))
                  : []),
              ]
        }
      />
      {cloudConnectionOpen && (
        <WorkspaceConnectionDialog onClose={() => setCloudConnectionOpen(false)} />
      )}
    </>
  )
})
