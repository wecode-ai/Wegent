import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'
import { INTERACTIONS_TAB_ID } from '@/features/notifications/RuntimeInteractionsContext'
import type { WorkspaceTab, WorkspaceTabKind } from './workspaceTabs'

export const DEFAULT_AVAILABLE_KINDS: WorkspaceTabKind[] = ['task', 'board', 'agent', 'auxiliary']

function isTaskView(route: string) {
  const path = route.split('?', 1)[0]
  return path === '/' || path === '/runtime-tasks'
}

type MainKind = 'task' | 'board'
export interface WorkspaceDisplayTabs {
  tabs: WorkspaceTab[]
  mainTabId?: string
  positions: ReadonlyMap<string, number>
}

interface TabIndex {
  views: Map<WorkspaceTab | undefined, WorkspaceDisplayTabs>
  withLauncher: Map<WorkspaceTab | undefined, WorkspaceDisplayTabs>
  byId: Map<string, WorkspaceTab>
  primary: Partial<Record<MainKind, WorkspaceTab>>
  byRoute: Map<string, WorkspaceTab>
  main: Map<string, WorkspaceTab>
  extra: WorkspaceTab[]
  launcher?: WorkspaceTab
}

// Each window owns immutable tab snapshots. The rail, launcher and title bar all
// query the same snapshot, including during unrelated notification updates.
const indexes = new WeakMap<readonly WorkspaceTab[], TabIndex>()
function indexTabs(tabs: readonly WorkspaceTab[]) {
  const existing = indexes.get(tabs)
  if (existing) return existing
  const index: TabIndex = {
    views: new Map(),
    withLauncher: new Map(),
    byId: new Map(),
    primary: {},
    byRoute: new Map(),
    main: new Map(),
    extra: [],
  }
  for (const tab of tabs) {
    index.byId.set(tab.id, tab)
    if (!index.byRoute.has(tab.contentRoute)) index.byRoute.set(tab.contentRoute, tab)
    if (tab.kind !== 'task' && tab.kind !== 'board') continue
    // Some tool routes use a task provider without being a task view.
    if (
      tab.kind === 'task' &&
      !isTaskView(tab.contentRoute) &&
      tab.contentRoute.split('?', 1)[0] !== '/stand-in'
    )
      continue
    const current = index.primary[tab.kind]
    if (!current || (!current.fixed && tab.fixed)) index.primary[tab.kind] = tab
  }
  for (const tab of tabs) {
    if (tab === index.primary.task || tab === index.primary.board || tab.id === INTERACTIONS_TAB_ID)
      index.main.set(tab.id, tab)
    else if (tab.fixed && tab.kind === 'agent' && tab.id === 'fixed-agent') index.launcher = tab
    else index.extra.push(tab)
  }
  indexes.set(tabs, index)
  return index
}

export function primaryWorkspaceTab(tabs: readonly WorkspaceTab[], kind: MainKind) {
  return indexTabs(tabs).primary[kind]
}

export function isMainWorkspaceTab(tabs: readonly WorkspaceTab[], id: string) {
  return indexTabs(tabs).main.has(id)
}

export function workspaceTabForId(tabs: readonly WorkspaceTab[], id: string) {
  return indexTabs(tabs).byId.get(id)
}

export function workspaceTabForRoute(tabs: readonly WorkspaceTab[], route: string) {
  return indexTabs(tabs).byRoute.get(route)
}

// One tab represents the rail's last selected surface. Preserve the real tab
// identity so returning to it restores its exact draft, selection and scroll.
export function workspaceDisplayTabs(
  tabs: readonly WorkspaceTab[],
  activeTabId: string,
  lastMainTabId?: string
) {
  const { main, extra, launcher, views, withLauncher } = indexTabs(tabs)
  const selected =
    main.get(activeTabId) ?? main.get(lastMainTabId ?? '') ?? main.values().next().value
  // Bounded by the number of rail destinations, regardless of open tab count.
  const projection = launcher?.id === activeTabId ? withLauncher : views
  const cached = projection.get(selected)
  if (cached) return cached
  const visible = selected ? [selected, ...extra] : [...extra]
  if (launcher?.id === activeTabId) visible.push(launcher)
  const positions = new Map<string, number>()
  visible.forEach((tab, index) => positions.set(tab.id, index))
  const display = { tabs: visible, mainTabId: selected?.id, positions }
  projection.set(selected, display)
  return display
}

export function openPrimaryWorkspaceView(
  workspace: Pick<WorkspaceTabsContextValue, 'tabs' | 'activeTabId' | 'selectTab' | 'openTab'>,
  view: MainKind | 'assistant',
  restore = false
) {
  const kind = view === 'assistant' ? 'task' : view
  const existing = primaryWorkspaceTab(workspace.tabs, kind)
  if (!existing) {
    if (view === 'assistant') workspace.openTab('task', { contentRoute: '/stand-in' })
    else workspace.openTab(kind)
    return
  }
  const path = existing.contentRoute.split('?', 1)[0]
  if (view === 'assistant' && path !== '/stand-in')
    workspace.selectTab(existing.id, { contentRoute: '/stand-in' })
  else if (view === 'task' && !isTaskView(path))
    workspace.selectTab(existing.id, { contentRoute: '/' })
  else if (restore || existing.id !== workspace.activeTabId) workspace.selectTab(existing.id)
}
