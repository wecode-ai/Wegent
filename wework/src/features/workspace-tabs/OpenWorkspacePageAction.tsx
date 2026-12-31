import { CopyPlus } from 'lucide-react'
import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkspaceTabs } from './workspaceTabsContextValue'
import { openWorkspacePage } from './workspaceDisplayTabs'
import { namedWorkspaceTab } from './workspaceTabTitles'

interface PageActionProps {
  contentRoute?: string | (() => string | undefined)
  title?: string
  close?: () => void
}

export function OpenWorkspacePageAction({ contentRoute, title, close }: PageActionProps) {
  const workspace = useWorkspaceTabs()
  const { t } = useTranslation('common')
  const open = () => {
    const route = typeof contentRoute === 'function' ? contentRoute() : contentRoute
    close?.()
    openWorkspacePage(
      workspace,
      route ?? workspace.activeTab.contentRoute,
      title ?? namedWorkspaceTab(workspace.activeTab).title
    )
  }
  return (
    <DesktopSidebarNavItem
      icon={CopyPlus}
      label={t('workbench.workspace_tab_open_page')}
      testId="workspace-tab-open-page"
      onClick={open}
    />
  )
}
