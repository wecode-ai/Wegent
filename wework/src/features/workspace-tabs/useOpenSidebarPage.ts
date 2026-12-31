import { createContext, useCallback, useContext, type KeyboardEvent, type MouseEvent } from 'react'
import { AppWindow, CopyPlus } from 'lucide-react'
import type { TFunction } from 'i18next'
import type { ActionMenuItem, MenuPosition } from '@wegent/collaboration/controls/ActionMenu'
import { navigationModifierHeld } from '@/lib/keybindings'
import { openWorkspacePage } from './workspaceDisplayTabs'
import { inferWorkspaceTabKind, type WorkspaceTabKind } from './workspaceTabs'
import { useWorkspaceTabsReader, type WorkspaceTabsContextValue } from './workspaceTabsContextValue'
import { openWorkspaceRouteWindow } from './workspaceWindow'

export type PageTarget = 'tab' | 'window'
type RoutePage = {
  title: string
  contentRoute: string
  kind?: WorkspaceTabKind
  onWindowError?: () => void
}
type SidebarPage = RoutePage | { title: string; open: (target: PageTarget) => void }
export type SidebarDestination = () => SidebarPage | undefined

export interface WorkspaceMenu extends MenuPosition {
  tabId?: string
  page?: SidebarPage
  extraItems?: ActionMenuItem[]
  menuTestId?: string
}

export const WorkspaceMenuContext = createContext<((menu: WorkspaceMenu) => void) | null>(null)

export function isWorkspaceMenuKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey'>) {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
}

export function workspaceMenuPosition(
  event: globalThis.MouseEvent | globalThis.KeyboardEvent,
  trigger: Element
): MenuPosition {
  if ('clientX' in event) return { left: event.clientX, top: event.clientY }
  const { left, bottom } = trigger.getBoundingClientRect()
  return { left: left + 12, top: bottom + 4 }
}

export function openIndependentPage(
  tabs: WorkspaceTabsContextValue | undefined,
  page: SidebarPage,
  target: PageTarget
) {
  if ('open' in page) return page.open(target)
  const { contentRoute, title, kind } = page
  if (target === 'tab') {
    if (tabs) openWorkspacePage(tabs, contentRoute, title, kind ?? inferWorkspaceTabKind)
    return
  }
  return openWorkspaceRouteWindow(
    kind ?? inferWorkspaceTabKind(contentRoute.split('?', 1)[0]),
    contentRoute,
    title
  ).catch(error => {
    console.error('Failed to open workspace page in a new window', error)
    page.onWindowError?.()
  })
}

export function pageMenuItems(
  t: TFunction<'common'>,
  open: (target: PageTarget) => void,
  id = (target: PageTarget) => `workspace-page-open-new-${target}`,
  disabled?: boolean
): ActionMenuItem[] {
  return [
    {
      testId: id('tab'),
      label: t('workbench.workspace_tab_open_page'),
      icon: CopyPlus,
      disabled,
      onSelect: () => open('tab'),
    },
    {
      testId: id('window'),
      label: t('workbench.workspace_tab_open_new_window'),
      icon: AppWindow,
      disabled,
      onSelect: () => open('window'),
    },
  ]
}

// A normal click stays with its owner. Resolve the page only on a modified
// click or menu request, without subscribing every row to the window's tabs.
export function useOpenSidebarPage() {
  const readTabs = useWorkspaceTabsReader()
  const showMenu = useContext(WorkspaceMenuContext)
  return useCallback(
    (
      event: MouseEvent | KeyboardEvent | PageTarget,
      destination: SidebarDestination,
      extraItems?: ActionMenuItem[],
      menuTestId?: string
    ) => {
      if (typeof event === 'string') {
        const page = destination()
        if (page) openIndependentPage(readTabs?.(), page, event)
        return !!page
      }
      const menu = event.type === 'contextmenu' || ('key' in event && isWorkspaceMenuKey(event))
      if (!readTabs || event.defaultPrevented || !(menu ? showMenu : navigationModifierHeld(event)))
        return false
      const page = destination()
      if (!page) return false
      event.preventDefault()
      event.stopPropagation()
      if (menu) {
        showMenu?.({
          page,
          extraItems,
          menuTestId,
          tabId: event.currentTarget.getAttribute('data-workspace-tab-menu') ?? undefined,
          ...workspaceMenuPosition(event.nativeEvent, event.currentTarget),
        })
      } else openIndependentPage(readTabs(), page, 'tab')
      return true
    },
    [readTabs, showMenu]
  )
}
