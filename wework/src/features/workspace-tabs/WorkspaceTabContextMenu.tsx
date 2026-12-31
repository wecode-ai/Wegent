import { workspaceTabForId } from './workspaceDisplayTabs'
import { useState, type ReactNode } from 'react'
import {
  WorkspaceMenuContext,
  type WorkspaceMenu,
  openIndependentPage,
  pageMenuItems,
} from './useOpenSidebarPage'
import { useDocumentEvent } from '@wegent/collaboration/dom-events'
import { Pencil, Pin } from 'lucide-react'
import { TextInputDialog } from '@/components/common/TextInputDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkspaceTabs } from './workspaceTabsContextValue'
import type { WorkspaceTab } from './workspaceTabs'
import {
  getAppPreferences,
  type AppPreferences,
  type FixedWorkspaceTabPreference,
} from '@/desktop/appPreferences'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import { namedWorkspaceTab } from './workspaceTabTitles'
import { ActionMenu } from '@wegent/collaboration/controls/ActionMenu'
import {
  fixedWorkspaceTabPreference,
  fixedWorkspaceWindowLabel,
  saveFixedWorkspaceTabs,
} from './fixedWorkspaceTabs'
import {
  closeEmptyWorkspaceWindow,
  openWorkspaceTabWindow,
  returnWorkspaceTabToMain,
} from './workspaceWindow'

export function WorkspaceMenus({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState<WorkspaceMenu | null>(null)
  return (
    <WorkspaceMenuContext.Provider value={setMenu}>
      {children}
      <WorkspaceTabContextMenu contextMenu={menu} setContextMenu={setMenu} />
    </WorkspaceMenuContext.Provider>
  )
}

function WorkspaceTabContextMenu({
  contextMenu,
  setContextMenu,
}: {
  contextMenu: WorkspaceMenu | null
  setContextMenu: (menu: WorkspaceMenu | null) => void
}) {
  const { t } = useTranslation('common')
  const workspace = useWorkspaceTabs()
  const { tabs, detachTab, closeTab, closeOtherTabs, updateTab } = workspace
  const appPreferences = useAppPreferencesState()
  const [rename, setRename] = useState<WorkspaceTab | null>(null)
  const showMenu = (event: MouseEvent | KeyboardEvent) => {
    const trigger =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[role="tab"][data-workspace-tab-menu]')
        : null
    const tabId = trigger?.dataset.workspaceTabMenu
    if (!trigger || !tabId || event.defaultPrevented) return
    event.preventDefault()
    const { left, bottom } = trigger.getBoundingClientRect()
    const position =
      event instanceof MouseEvent
        ? { left: event.clientX, top: event.clientY }
        : { left: left + 12, top: bottom + 4 }
    setContextMenu({ tabId, ...position })
  }
  useDocumentEvent('contextmenu', showMenu)
  useDocumentEvent('keydown', event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showMenu(event)
  })
  const source = contextMenu?.tabId ? workspaceTabForId(tabs, contextMenu.tabId) : null
  const contextTab = source && namedWorkspaceTab(source)
  const detachedWindow = getDesktopWindowLabel().startsWith('workspace-')
  const target = rename && workspaceTabForId(tabs, rename.id)
  const renameTab = target && namedWorkspaceTab(target)
  if (
    rename &&
    (renameTab?.contentRoute !== rename.contentRoute || renameTab.title !== rename.title)
  )
    setRename(null)
  const returnContextTabToMain = async () => {
    if (!contextTab || !detachedWindow) return
    setContextMenu(null)
    try {
      await returnWorkspaceTabToMain(contextTab)
      detachTab?.(contextTab.id)
      if (tabs.length === 1) await closeEmptyWorkspaceWindow()
    } catch (error) {
      console.error('Failed to return workspace tab to main window', error)
    }
  }
  const pinContextTab = async () => {
    if (!contextTab || contextTab.fixed || !appPreferences?.loaded) return
    setContextMenu(null)
    const preference = fixedWorkspaceTabPreference(contextTab)
    const windowLabel = getDesktopWindowLabel()
    try {
      const preferences = await getAppPreferences()
      await saveFixedWorkspaceTabs(
        [
          ...preferences.fixedWorkspaceTabs.filter(tab => tab.id !== contextTab.id),
          windowLabel.startsWith('workspace-') ? { ...preference, windowLabel } : preference,
        ],
        preferences.startupWorkspaceTabId
      )
    } catch (error) {
      console.error('Failed to pin workspace tab', error)
    }
  }
  const unpinContextTab = async () => {
    if (!contextTab?.fixed || !appPreferences?.loaded) return
    setContextMenu(null)
    try {
      const preferences = await getAppPreferences()
      await saveFixedWorkspaceTabs(
        preferences.fixedWorkspaceTabs.filter(tab => tab.id !== contextTab.id),
        preferences.startupWorkspaceTabId
      )
    } catch (error) {
      console.error('Failed to unpin workspace tab', error)
    }
  }
  const openContextTabInNewWindow = async () => {
    if (!contextTab) return
    setContextMenu(null)
    let preferences: AppPreferences | null = null
    let fixedPreference: FixedWorkspaceTabPreference | undefined
    try {
      preferences = await getAppPreferences()
      fixedPreference = preferences.fixedWorkspaceTabs.find(tab => tab.id === contextTab.id)
      const label = fixedPreference ? fixedWorkspaceWindowLabel(contextTab.id) : undefined
      if (fixedPreference) {
        await saveFixedWorkspaceTabs(
          preferences.fixedWorkspaceTabs.map(tab =>
            tab.id === contextTab.id
              ? { ...fixedWorkspaceTabPreference(contextTab, tab), windowLabel: label }
              : tab
          ),
          preferences.startupWorkspaceTabId
        )
      }
      const opened = label
        ? await openWorkspaceTabWindow(contextTab, { label })
        : await openWorkspaceTabWindow(contextTab)
      if (opened) {
        if (detachTab) detachTab(contextTab.id)
        else closeTab(contextTab.id)
      }
    } catch (error) {
      if (fixedPreference && preferences) {
        void saveFixedWorkspaceTabs(
          preferences.fixedWorkspaceTabs,
          preferences.startupWorkspaceTabId
        ).catch(rollbackError => {
          console.error('Failed to restore pinned workspace tab after window error', rollbackError)
        })
      }
      console.error('Failed to open workspace tab in a new window', error)
    }
  }
  if (rename && renameTab)
    return (
      <TextInputDialog
        open
        title={t('workbench.browser_tab_rename')}
        label={t('workbench.browser_bookmark_name')}
        initialValue={rename.title}
        confirmLabel={t('common.save')}
        cancelLabel={t('common.cancel')}
        inputTestId="workspace-tab-title"
        confirmTestId="workspace-tab-save-name"
        onClose={() => setRename(null)}
        onSubmit={title => {
          if (title !== rename.title) updateTab(rename.id, { title })
        }}
      />
    )
  const page = contextMenu?.page
  const sourceTitle = page?.title ?? contextTab?.title
  if (!contextMenu || sourceTitle === undefined) return null
  const tabItems = contextTab
    ? [
        {
          testId: contextTab.fixed ? 'workspace-tab-unpin' : 'workspace-tab-pin',
          label: t(
            contextTab.fixed ? 'workbench.workspace_tab_unpin' : 'workbench.workspace_tab_pin'
          ),
          icon: Pin,
          disabled: !appPreferences?.loaded,
          onSelect: () => {
            if (contextTab.fixed) void unpinContextTab()
            else void pinContextTab()
          },
        },
        ...(fixedWorkspaceTabPreference(contextTab).kind === 'smart_app'
          ? [
              {
                testId: 'workspace-tab-rename',
                label: t('workbench.browser_tab_rename'),
                icon: Pencil,
                onSelect: () => {
                  setContextMenu(null)
                  setRename(contextTab)
                },
              },
            ]
          : []),
        {
          testId: 'workspace-tab-open-new-window',
          label: t(
            page
              ? 'workbench.workspace_tab_move_new_window'
              : 'workbench.workspace_tab_open_new_window'
          ),
          onSelect: () => void openContextTabInNewWindow(),
        },
        ...(detachedWindow
          ? [
              {
                testId: 'workspace-tab-return-to-main',
                label: t('workbench.workspace_tab_return_to_main', '移回主窗口'),
                onSelect: () => void returnContextTabToMain(),
              },
            ]
          : []),
        {
          testId: 'workspace-tab-close-others',
          label: t('workbench.workspace_tab_close_others', '关闭其他标签页'),
          onSelect: () => {
            closeOtherTabs(contextTab.id)
            setContextMenu(null)
          },
        },
      ]
    : []
  return (
    <ActionMenu
      hideTrigger
      contextMenuPosition={contextMenu}
      onContextMenuClose={() => setContextMenu(null)}
      ariaLabel={sourceTitle}
      menuTestId={
        contextMenu.menuTestId ??
        (contextTab ? 'workspace-tab-context-menu' : 'workspace-page-context-menu')
      }
      width={196}
      items={[
        ...(page ? pageMenuItems(t, target => openIndependentPage(workspace, page, target)) : []),
        ...(contextMenu.extraItems ?? []),
        ...tabItems,
      ]}
    />
  )
}
