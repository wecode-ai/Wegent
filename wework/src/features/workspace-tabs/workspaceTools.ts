import { workspaceTabForRoute } from './workspaceDisplayTabs'
import {
  SIDEBAR_VIEWS,
  type SidebarView,
  type WeworkDshSidebarNavigationItem as Tool,
} from '@/features/dsh-runtime/dshSidebarNavigation'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { inferWorkspaceTabKind } from './workspaceTabs'
import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'

type ToolGroup = Record<'menu' | 'account' | 'account-menu' | 'shortcut', Tool[]>
export type SidebarToolPlacement = keyof ToolGroup | 'list'

function append(group: ToolGroup, item: Tool) {
  group.menu.push(item)
  if (item.placement === 'shortcut') group.shortcut.push(item)
  if (item.placement !== 'account') return
  group.account.push(item)
  if (item.surface === 'module' && item.accountMenu) group['account-menu'].push(item)
}

// Only the launcher spans all views. The sidebar list and menu share the same
// view-specific entries in registration order.
function groupTools(registered: readonly Tool[], experimental: boolean) {
  const list = registered
    .filter(
      item =>
        (!item.experimental || experimental) &&
        (item.view === undefined || SIDEBAR_VIEWS.includes(item.view))
    )
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
  const launcher: (Tool & { path: string })[] = []
  const shared: ToolGroup = {
    menu: [],
    account: [],
    'account-menu': [],
    shortcut: [],
  }
  const groups = new Map<SidebarView, ToolGroup>()
  for (const item of list) {
    if (item.path) launcher.push(item)
    if (!item.view) {
      append(shared, item)
      for (const group of groups.values()) append(group, item)
      continue
    }
    let group = groups.get(item.view)
    if (!group) {
      group = {
        menu: shared.menu.slice(),
        account: shared.account.slice(),
        'account-menu': shared['account-menu'].slice(),
        shortcut: shared.shortcut.slice(),
      }
      groups.set(item.view, group)
    }
    append(group, item)
  }
  for (const group of [shared, ...groups.values()]) {
    group.account.sort((a, b) => (a.accountOrder ?? 100) - (b.accountOrder ?? 100))
  }
  return {
    launcher,
    entries(placement: SidebarToolPlacement, view?: SidebarView): readonly Tool[] {
      const group = view && groups.get(view)
      return (group ?? shared)[placement === 'list' ? 'menu' : placement]
    },
  }
}

// DSH replaces its immutable registration snapshot whenever a tool changes.
// Share projections across hosts, launchers and sidebar remounts.
const standardTools = new WeakMap<readonly Tool[], ReturnType<typeof groupTools>>()
const experimentalTools = new WeakMap<readonly Tool[], ReturnType<typeof groupTools>>()

export function useWorkspaceTools(experimentalFeaturesEnabled: boolean) {
  const registered = useDshSlotEntries<Tool>(WEWORK_DSH_SLOTS.sidebarNavigation)
  const cache = experimentalFeaturesEnabled ? experimentalTools : standardTools
  const cached = cache.get(registered)
  if (cached) return cached
  const grouped = groupTools(registered, experimentalFeaturesEnabled)
  cache.set(registered, grouped)
  return grouped
}

export function openWorkspaceTool(
  workspace: Pick<WorkspaceTabsContextValue, 'tabs' | 'openTab' | 'selectTab'>,
  contentRoute: string,
  title?: string
) {
  const existing = workspaceTabForRoute(workspace.tabs, contentRoute)
  if (existing) workspace.selectTab(existing.id)
  else
    workspace.openTab(inferWorkspaceTabKind(contentRoute.split('?', 1)[0]), { contentRoute, title })
}
