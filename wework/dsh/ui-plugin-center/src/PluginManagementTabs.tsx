import { revealWorkspaceTab } from '@/components/layout/workspace-panels/revealWorkspaceTab'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { CircleAlert } from 'lucide-react'
import { useCallback, type ReactNode } from 'react'
import { ManagedPluginSection } from './ManagedPluginSection'
import type { PluginManagementTab } from './pluginManagementSource'

interface ManagementTab {
  id: PluginManagementTab
  label: string
  testId?: string
  error?: string
  render: () => ReactNode
}

export function PluginManagementTabs({
  initialTab = 'codex',
  onSelect,
  codex,
  coreDsh,
  mcp,
  marketplaces,
}: {
  initialTab?: PluginManagementTab
  onSelect(tab: PluginManagementTab): void
  codex(): ReactNode
  coreDsh: ReactNode
  mcp: ReactNode
  marketplaces: ReactNode
}) {
  const { t } = useTranslation('common')
  const { managedPlugins, apiBaseUrl } = useOptionalCloudConnection()
  const tabs: ManagementTab[] = [
    {
      id: 'codex',
      label: t('workbench.plugins_wework_surface'),
      testId: 'plugin-management-surface-wework',
      render: codex,
    },
  ]
  if (coreDsh)
    tabs.push({
      id: 'core-dsh',
      label: t('workbench.plugins_core_dsh_surface'),
      render: () => coreDsh,
    })
  if (managedPlugins?.items.length && apiBaseUrl)
    tabs.push({
      id: 'managed',
      label: t('workbench.managed_plugins_title'),
      error: managedPlugins.failed ? t('workbench.managed_plugins_failed') : undefined,
      render: () => <ManagedPluginSection controls={managedPlugins} apiBaseUrl={apiBaseUrl} />,
    })
  if (mcp)
    tabs.push({
      id: 'mcp',
      label: t('workbench.plugin_management_tab_mcp'),
      render: () => mcp,
    })
  if (marketplaces)
    tabs.push({
      id: 'marketplaces',
      label: t('workbench.plugins_marketplace_sources'),
      render: () => marketplaces,
    })

  const tabCount = tabs.length
  const bindTabList = useCallback(
    (list: HTMLDivElement | null) => {
      if (tabCount > 1) revealWorkspaceTab(list)
    },
    [tabCount]
  )

  return (
    <TabsRoot<PluginManagementTab>
      defaultValue={initialTab}
      onValueChange={next => {
        if (next) onSelect(next)
      }}
      className="min-w-0"
    >
      <TabsList
        ref={bindTabList}
        className={tabCount === 1 ? 'hidden' : 'scrollbar-none mb-5 gap-6 overflow-x-auto'}
        aria-label={t('workbench.plugins_management_tabs_label')}
        data-testid="plugin-management-surface-tabs"
      >
        {tabs.map(tab => (
          <TabsTab
            key={tab.id}
            value={tab.id}
            data-testid={tab.testId ?? 'plugin-management-surface-' + tab.id}
            className="relative flex min-w-11 items-center justify-center px-0.5 font-medium md:min-w-0"
          >
            {tab.label}
            {tab.error && (
              <>
                <CircleAlert
                  className="absolute left-full ml-1 size-3.5 text-destructive"
                  aria-hidden
                />
                <span className="sr-only">{tab.error}</span>
              </>
            )}
          </TabsTab>
        ))}
      </TabsList>
      {tabs.map(tab => (
        <TabsPanel
          key={tab.id}
          value={tab.id}
          data-testid={'plugin-management-' + tab.id + '-panel'}
        >
          {({ selected }) => (selected ? tab.render() : null)}
        </TabsPanel>
      ))}
    </TabsRoot>
  )
}
