import {
  DEFAULT_AVAILABLE_KINDS,
  isMainWorkspaceTab,
  previousWorkspaceTabId,
  workspaceTabForId,
  primaryWorkspaceTab,
} from './workspaceDisplayTabs'
import type { ReactNode } from 'react'
import { isSettingsRoute, navigateTo, parseRuntimeTaskRoute } from '@/lib/navigation'
import { isRetiredWorkspaceTabRoute } from '../../../electron/src/host/fixed-workspace-window-restore'
import { resolveDshRoute } from '@/features/dsh-runtime/dshRoutes'
import { projectSpaceRouteRequestsDefaultProject } from '@/features/todo/projectSpaceRoute'
import {
  closeWorkspaceTab,
  createWorkspaceTab,
  defaultContentRoute,
  inferWorkspaceTabKind,
  moveWorkspaceTab,
  parseWorkspaceLocation,
  persistWorkspaceTabs,
  workspaceTabsStorageKey,
  workspaceTabsStorage,
  SESSION_WINDOW_PREFIX,
  workspaceTabTitle,
  workspaceTabRoute,
  type WorkspaceTab,
  type WorkspaceTabKind,
  type WorkspaceTabLabels,
} from './workspaceTabs'
import { createWorkspaceTabsStore } from './workspaceTabsStore'
import { createWorkspaceTabTitles, namedWorkspaceTab } from './workspaceTabTitles'
import { writeSettingsReturnPath } from './settingsReturnPath'
interface PersistedWorkspaceTabs {
  activeTabId: string
  tabs: WorkspaceTab[]
  focused?: boolean
  transferTarget?: string
}

interface WorkspaceTabsState extends PersistedWorkspaceTabs {
  closedTabs: WorkspaceTab[]
  lastMainTabId?: string
  previousTabId?: string
  previousTaskView?: WorkspaceTab
}

const EMPTY_FIXED_TABS: WorkspaceTab[] = []

// Survives in-memory tab copies until the pin settings arrive, never a JSON snapshot.
const LIVE_PIN_TRANSFER = Symbol('livePinTransfer')

function receivedTab(tab: WorkspaceTab) {
  return tab.fixed && tab.contentRoute.startsWith('/app/harness-')
    ? { ...tab, [LIVE_PIN_TRANSFER]: tab.contentRoute }
    : tab
}

type WorkspaceTabsAction =
  | { type: 'expandWindow' }
  | { type: 'routeChanged'; pathname: string; search: string; labels: WorkspaceTabLabels }
  | {
      type: 'select'
      tabId: string
      updates?: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>
    }
  | { type: 'open'; tab: WorkspaceTab }
  | { type: 'receive'; tab: WorkspaceTab }
  | { type: 'close'; tabId: string; fallback: WorkspaceTab; neighborId?: string }
  | { type: 'detach'; tabId: string; fallback: WorkspaceTab; neighborId?: string }
  | { type: 'closeTabs'; activeTab: WorkspaceTab; closingIds: ReadonlySet<string> }
  | { type: 'restoreClosed'; restored: WorkspaceTab; originalTabId: string }
  | { type: 'move'; sourceId: string; targetId: string }
  | {
      type: 'syncFixed'
      tabs: WorkspaceTab[]
      previousTabs: WorkspaceTab[]
    }
  | {
      type: 'update'
      tabId: string
      updates: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>
    }

export interface WorkspaceTabsProviderProps {
  pathname: string
  search: string
  storageScope: string
  labels: WorkspaceTabLabels
  startupTabKind?: Exclude<WorkspaceTabKind, 'auxiliary'>
  fixedTabs?: WorkspaceTab[]
  startupTabId?: string
  restoreSessionTabs?: boolean
  children: ReactNode
}

export function validTab(value: unknown): value is WorkspaceTab {
  if (!value || typeof value !== 'object') return false
  const candidate = value as WorkspaceTab
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.contentRoute === 'string' &&
    !isRetiredWorkspaceTabRoute(candidate.contentRoute) &&
    !isSettingsRoute(candidate.contentRoute.split('?', 1)[0]) &&
    ['task', 'board', 'agent', 'auxiliary'].includes(candidate.kind)
  )
}

function normalizePersistedTab(tab: WorkspaceTab, labels: WorkspaceTabLabels): WorkspaceTab {
  const isLegacyDefaultBoard =
    tab.kind === 'board' &&
    (tab.contentRoute === '/todo' || projectSpaceRouteRequestsDefaultProject(tab.contentRoute)) &&
    [
      '工作项',
      '项目空间',
      '工作空间',
      '协作',
      '协作 (Beta)',
      'Work items',
      'Project spaces',
      'Workspaces',
      'Collaboration',
      'Collaboration (Beta)',
    ].includes(tab.title)
  const normalized = {
    ...tab,
    fixed: tab.fixed === true,
  }
  if (
    normalized.fixed &&
    tab.kind !== 'auxiliary' &&
    tab.contentRoute === defaultContentRoute(tab.kind)
  ) {
    return { ...normalized, title: labels[tab.kind] }
  }
  return isLegacyDefaultBoard
    ? { ...normalized, title: labels.board, contentRoute: '/todo' }
    : normalized
}

function loadPersistedTabs(
  scope: string,
  pathname: string,
  search: string,
  labels: WorkspaceTabLabels,
  fixedTabs: WorkspaceTab[],
  restoreSessionTabs: boolean,
  titles: ReturnType<typeof createWorkspaceTabTitles>
): WorkspaceTabsState {
  const location = parseWorkspaceLocation(pathname, search)
  const sessionWindow = scope.startsWith(SESSION_WINDOW_PREFIX) && !fixedTabs.length
  if (restoreSessionTabs) {
    try {
      const parsed = JSON.parse(
        workspaceTabsStorage(scope).getItem(workspaceTabsStorageKey(scope)) ?? 'null'
      ) as PersistedWorkspaceTabs | null
      if (parsed && Array.isArray(parsed.tabs)) {
        // Only the snapshot staged for a new window carries its label. The first
        // committed projection replaces it with a normal session snapshot.
        const transferred =
          parsed.transferTarget === scope &&
          parsed.tabs.length === 1 &&
          parsed.activeTabId === location.tabId
        const tabs = parsed.tabs.filter(validTab).map(tab => {
          const normalized = normalizePersistedTab(tab, labels)
          return transferred &&
            tab.id === location.tabId &&
            tab.contentRoute === location.contentRoute &&
            tab.title === location.tabTitle
            ? receivedTab(normalized)
            : normalized
        })
        if (tabs.length > 0) {
          const activeId = titles.restore(tabs) ?? parsed.activeTabId
          const requested = location.tabId
            ? tabs.find(tab => tab.id === location.tabId)
            : tabs.find(tab => tab.contentRoute === location.contentRoute)
          return {
            tabs,
            focused: sessionWindow && parsed.focused === true,
            activeTabId: requested?.id ?? workspaceTabForId(tabs, activeId)?.id ?? tabs[0].id,
            closedTabs: [],
          }
        }
      }
    } catch {
      // Invalid persisted state is replaced by the route-derived tab below.
    }
  }

  const singleRoute = sessionWindow && Boolean(location.tabId) && !isSettingsRoute(pathname)
  const defaultTabs =
    singleRoute || fixedTabs.length > 0
      ? fixedTabs
      : (['task', 'board', 'agent'] as const).map(defaultKind =>
          createWorkspaceTab(defaultKind, labels)
        )
  if (isSettingsRoute(pathname)) {
    return { tabs: defaultTabs, activeTabId: defaultTabs[0].id, closedTabs: [] }
  }
  const kind = inferWorkspaceTabKind(pathname)
  const matchingDefault = defaultTabs.find(
    tab =>
      tab.kind === kind &&
      (kind !== 'auxiliary' || tab.contentRoute.split('?', 1)[0] === pathname) &&
      (!pathname.startsWith('/app/harness-') || !location.tabId || tab.id === location.tabId)
  )
  const routeTab = createWorkspaceTab(kind, labels, {
    id: location.tabId ?? matchingDefault?.id,
    title: location.tabTitle ?? workspaceTabTitle(kind, location.contentRoute, labels),
    contentRoute: location.contentRoute,
    fixed: matchingDefault?.fixed,
  })
  const tabs = matchingDefault
    ? defaultTabs.map(tab => (tab.id === matchingDefault.id ? routeTab : tab))
    : [...defaultTabs, routeTab]
  return { tabs, activeTabId: routeTab.id, closedTabs: [], focused: singleRoute }
}

function sessionRestorableTabs(tabs: WorkspaceTab[]): WorkspaceTab[] {
  const restorable: WorkspaceTab[] = []
  for (const tab of tabs) {
    const pathname = tab.contentRoute.split('?', 1)[0]
    if (resolveDshRoute(pathname)?.restorePolicy !== 'none') restorable.push(namedWorkspaceTab(tab))
  }
  return restorable
}

function workspaceTabsReducer(
  state: WorkspaceTabsState,
  action: WorkspaceTabsAction
): WorkspaceTabsState {
  let next = reduceTabs(state, action)
  // The task canvas and its retained assistant share one host. Remember only
  // the other route of this host, without persisting an interaction history.
  if (next.tabs !== state.tabs) {
    const from = primaryWorkspaceTab(state.tabs, 'task')
    const to = primaryWorkspaceTab(next.tabs, 'task')
    if (from?.id !== to?.id) {
      if (next.previousTaskView) next = { ...next, previousTaskView: undefined }
    } else if (
      from &&
      to &&
      from.contentRoute !== to.contentRoute &&
      (from.contentRoute.split('?', 1)[0] === '/stand-in') !==
        (to.contentRoute.split('?', 1)[0] === '/stand-in')
    ) {
      next = { ...next, previousTaskView: from }
    }
  }
  // Only the sidebar queue overlays the previous page. An independent queue owns its tab.
  const previousTabId = isMainWorkspaceTab(next.tabs, next.activeTabId)
    ? previousWorkspaceTabId(state, next.tabs, next.activeTabId)
    : undefined
  const previous = state.previousTabId ?? state.activeTabId
  const lastMainTabId =
    previous !== next.activeTabId && isMainWorkspaceTab(state.tabs, previous)
      ? previous
      : state.lastMainTabId
  if (next.lastMainTabId !== lastMainTabId || next.previousTabId !== previousTabId)
    next = { ...next, lastMainTabId, previousTabId }
  if (!next.focused) return next
  // Expanding is one-way for this window, even if navigation later returns to one tab.
  const [tab] = next.tabs
  if (next.tabs.length !== 1 || tab.fixed || tab.id !== state.activeTabId)
    return { ...next, focused: false }
  const [path, search] = tab.contentRoute.split('?')
  const route = action.type === 'routeChanged' ? action : { pathname: path, search }
  return parseRuntimeTaskRoute(route.pathname, route.search) ? next : { ...next, focused: false }
}

function reduceTabs(state: WorkspaceTabsState, action: WorkspaceTabsAction): WorkspaceTabsState {
  switch (action.type) {
    case 'expandWindow':
      return { ...state, focused: false }
    case 'routeChanged': {
      if (isSettingsRoute(action.pathname)) return state
      const location = parseWorkspaceLocation(action.pathname, action.search)
      const kind = inferWorkspaceTabKind(action.pathname)
      const smartApp = action.pathname.startsWith('/app/harness-')
      const requested = location.tabId ? workspaceTabForId(state.tabs, location.tabId) : undefined
      if (requested) {
        // History entries may still contain the title from before a background rename.
        const title =
          smartApp && requested.contentRoute === location.contentRoute
            ? requested.title
            : (location.tabTitle ?? workspaceTabTitle(kind, location.contentRoute, action.labels))
        if (
          requested.kind === kind &&
          requested.title === title &&
          requested.contentRoute === location.contentRoute
        ) {
          return state.activeTabId === requested.id
            ? state
            : { ...state, activeTabId: requested.id }
        }
        const updated = {
          ...requested,
          kind,
          title,
          contentRoute: location.contentRoute,
        }
        return {
          ...state,
          activeTabId: requested.id,
          tabs: state.tabs.map(tab => (tab.id === requested.id ? updated : tab)),
        }
      }
      if (!location.tabId) {
        const activeTab = workspaceTabForId(state.tabs, state.activeTabId)
        if (activeTab) {
          const title =
            (state.focused || smartApp) && activeTab.contentRoute === location.contentRoute
              ? activeTab.title
              : workspaceTabTitle(kind, location.contentRoute, action.labels)
          if (
            activeTab.kind === kind &&
            activeTab.title === title &&
            activeTab.contentRoute === location.contentRoute
          ) {
            return state
          }
          const updated = {
            ...activeTab,
            kind,
            title,
            contentRoute: location.contentRoute,
          }
          return {
            ...state,
            tabs: state.tabs.map(tab => (tab.id === activeTab.id ? updated : tab)),
          }
        }
      }
      const next = createWorkspaceTab(kind, action.labels, {
        id: location.tabId ?? undefined,
        title: location.tabTitle ?? workspaceTabTitle(kind, location.contentRoute, action.labels),
        contentRoute: location.contentRoute,
      })
      return { ...state, tabs: [...state.tabs, next], activeTabId: next.id }
    }
    case 'select': {
      const tab = workspaceTabForId(state.tabs, action.tabId)
      if (!tab) return state
      const current = namedWorkspaceTab(tab)
      const updated = action.updates ? { ...current, ...action.updates } : current
      if (updated.title === current.title && updated.contentRoute === current.contentRoute)
        return tab.id === state.activeTabId ? state : { ...state, activeTabId: tab.id }
      return {
        ...state,
        activeTabId: tab.id,
        tabs: state.tabs.map(current => (current === tab ? updated : current)),
      }
    }
    case 'open':
      return { ...state, tabs: [...state.tabs, action.tab], activeTabId: action.tab.id }
    case 'receive':
      return {
        ...state,
        tabs: [...state.tabs.filter(tab => tab.id !== action.tab.id), receivedTab(action.tab)],
        activeTabId: action.tab.id,
      }
    case 'close':
    case 'detach': {
      const closingTab = state.tabs.find(tab => tab.id === action.tabId)
      if (!closingTab || (action.type === 'close' && closingTab.fixed)) return state
      const next = closeWorkspaceTab(
        state.tabs,
        action.neighborId ?? state.activeTabId,
        action.tabId,
        action.fallback
      )
      return {
        ...next,
        closedTabs:
          action.type === 'detach'
            ? state.closedTabs
            : [closingTab, ...state.closedTabs].slice(0, 10),
      }
    }
    case 'closeTabs': {
      const retainedTabs: WorkspaceTab[] = []
      const closedTabs: WorkspaceTab[] = []
      for (const tab of state.tabs) {
        if (action.closingIds.has(tab.id)) closedTabs.push(tab)
        else retainedTabs.push(tab)
      }
      return {
        tabs: retainedTabs.length ? retainedTabs : [action.activeTab],
        activeTabId: action.activeTab.id,
        closedTabs: [...closedTabs.reverse(), ...state.closedTabs].slice(0, 10),
      }
    }
    case 'restoreClosed': {
      if (state.closedTabs.length === 0) return state
      return {
        tabs: state.tabs.some(tab => tab.id === action.restored.id)
          ? state.tabs
          : [...state.tabs, action.restored],
        activeTabId: action.restored.id,
        closedTabs: state.closedTabs.filter(tab => tab.id !== action.originalTabId),
      }
    }
    case 'move':
      return {
        ...state,
        tabs: moveWorkspaceTab(state.tabs, action.sourceId, action.targetId),
      }
    case 'syncFixed': {
      const fixedIds = new Set(action.tabs.map(tab => tab.id))
      const currentById = new Map(state.tabs.map(tab => [tab.id, namedWorkspaceTab(tab)]))
      const bootstrapReplacementById = new Map<string, string>()
      const bootstrapByFixedId = new Map<string, WorkspaceTab>()
      if (!state.tabs.some(tab => tab.fixed)) {
        const availableBootstrapTabs = state.tabs.filter(tab => !tab.fixed && !fixedIds.has(tab.id))
        for (const fixedTab of action.tabs) {
          // A different Smart app tab at the same URL owns a real canvas.
          if (currentById.has(fixedTab.id) || fixedTab.contentRoute.startsWith('/app/harness-'))
            continue
          const bootstrapTab = availableBootstrapTabs.find(
            tab =>
              !bootstrapReplacementById.has(tab.id) &&
              tab.kind === fixedTab.kind &&
              (fixedTab.kind !== 'auxiliary' || tab.contentRoute === fixedTab.contentRoute)
          )
          if (bootstrapTab) {
            bootstrapReplacementById.set(bootstrapTab.id, fixedTab.id)
            bootstrapByFixedId.set(fixedTab.id, bootstrapTab)
          }
        }
      }
      const syncedFixedTabs = action.tabs.map(tab => {
        const current = currentById.get(tab.id)
        if (current && tab.contentRoute.startsWith('/app/harness-')) {
          if (current.contentRoute !== tab.contentRoute || current.title === tab.title) return tab
          const previous = workspaceTabForId(action.previousTabs, tab.id)
          const keepTitle = previous
            ? previous.contentRoute === tab.contentRoute && previous.title === tab.title
            : LIVE_PIN_TRANSFER in current && current[LIVE_PIN_TRANSFER] === tab.contentRoute
          return keepTitle ? { ...tab, title: current.title } : tab
        }
        if (current) {
          return {
            ...tab,
            kind: current.kind,
            title:
              current.kind === tab.kind &&
              current.kind !== 'auxiliary' &&
              current.contentRoute === defaultContentRoute(current.kind)
                ? tab.title
                : current.title,
            contentRoute: current.contentRoute,
          }
        }
        const bootstrap = bootstrapByFixedId.get(tab.id)
        return bootstrap ? { ...tab, contentRoute: bootstrap.contentRoute } : tab
      })
      const ordinaryTabs = state.tabs
        .filter(tab => !fixedIds.has(tab.id) && !bootstrapReplacementById.has(tab.id))
        .map(tab => (tab.fixed ? { ...namedWorkspaceTab(tab), fixed: false } : tab))
      const tabs = [...syncedFixedTabs, ...ordinaryTabs]
      const replacedActiveTabId = bootstrapReplacementById.get(state.activeTabId)
      return {
        ...state,
        tabs,
        activeTabId: tabs.some(tab => tab.id === (replacedActiveTabId ?? state.activeTabId))
          ? (replacedActiveTabId ?? state.activeTabId)
          : (tabs[0]?.id ?? state.activeTabId),
      }
    }
    case 'update':
      return {
        ...state,
        tabs: state.tabs.map(tab =>
          tab.id === action.tabId ? { ...namedWorkspaceTab(tab), ...action.updates } : tab
        ),
      }
  }
}

type SessionOptions = Omit<WorkspaceTabsProviderProps, 'children'>

function persistSession(
  state: WorkspaceTabsState,
  options: SessionOptions,
  titles: ReturnType<typeof createWorkspaceTabTitles>
): void {
  const { restoreSessionTabs = true, storageScope } = options
  if (!restoreSessionTabs) return
  try {
    const tabs = sessionRestorableTabs(state.tabs)
    const activeTabId = tabs.some(tab => tab.id === state.activeTabId)
      ? state.activeTabId
      : (tabs[0]?.id ?? '')
    persistWorkspaceTabs(storageScope, tabs, activeTabId, { focused: state.focused })
    titles.saved()
  } catch {
    // Tabs remain usable in memory when persistence is unavailable.
  }
}

function projectSession(
  state: WorkspaceTabsState,
  options: SessionOptions,
  previous: SessionOptions | null,
  startupApplied: boolean
) {
  const { pathname, search, labels, startupTabId, startupTabKind } = options
  let next = state
  if (!previous || previous.fixedTabs !== options.fixedTabs || previous.labels !== labels) {
    const fixedTabs = (options.fixedTabs ?? EMPTY_FIXED_TABS).map(tab =>
      normalizePersistedTab(tab, labels)
    )
    next = workspaceTabsReducer(next, {
      type: 'syncFixed',
      tabs: fixedTabs,
      previousTabs: previous?.fixedTabs ?? EMPTY_FIXED_TABS,
    })
  }
  if (
    !previous ||
    previous.pathname !== pathname ||
    previous.search !== search ||
    previous.labels !== labels
  ) {
    next = workspaceTabsReducer(next, { type: 'routeChanged', pathname, search, labels })
  }
  const activeTab =
    workspaceTabForId(next.tabs, next.activeTabId) ??
    next.tabs[0] ??
    createWorkspaceTab('task', labels)
  if (activeTab.id !== next.activeTabId) {
    next = workspaceTabsReducer(
      next,
      workspaceTabForId(next.tabs, activeTab.id)
        ? { type: 'select', tabId: activeTab.id }
        : { type: 'open', tab: activeTab }
    )
  }
  let navigationRoute: string | null = null
  let applied = startupApplied
  if (!applied) {
    const location = parseWorkspaceLocation(pathname, search)
    if (pathname !== '/' || location.tabId || location.contentRoute !== '/') applied = true
    else if (startupTabId || startupTabKind) {
      if (
        !(
          startupTabId &&
          options.fixedTabs?.some(tab => tab.id === startupTabId) &&
          !next.tabs.some(tab => tab.id === startupTabId)
        )
      ) {
        applied = true
        const existing =
          next.tabs.find(tab => tab.id === startupTabId) ??
          next.tabs.find(tab => tab.kind === startupTabKind)
        if (existing?.id !== next.activeTabId) {
          const tab = existing ?? createWorkspaceTab(startupTabKind ?? 'task', labels)
          next = workspaceTabsReducer(
            next,
            existing ? { type: 'select', tabId: tab.id } : { type: 'open', tab }
          )
          navigationRoute = workspaceTabRoute(tab)
        }
      }
    }
  }
  return { state: next, startupApplied: applied, navigationRoute }
}

/** Own configuration, persistence and navigation for one window/account session. */
export function createWorkspaceTabsSession(initial: SessionOptions) {
  const titles = createWorkspaceTabTitles(initial.storageScope)
  let options = initial
  let committedOptions: SessionOptions | null = null
  let startupApplied = false
  let sessionObservers = 0
  let sessionActive = true
  const sessionListeners = new Set<() => void>()
  let sessionSnapshot: { active: boolean; state: WorkspaceTabsState } | null = null
  const publishSession = () => {
    for (const listener of sessionListeners) listener()
  }
  const store = createWorkspaceTabsStore(
    loadPersistedTabs(
      initial.storageScope,
      initial.pathname,
      initial.search,
      initial.labels,
      (initial.fixedTabs ?? EMPTY_FIXED_TABS).map(tab =>
        normalizePersistedTab(tab, initial.labels)
      ),
      initial.restoreSessionTabs ?? true,
      titles
    ),
    workspaceTabsReducer,
    (state, previous) => {
      if (state.tabs !== previous.tabs || state.focused !== previous.focused)
        persistSession(state, options, titles)
      else if (options.restoreSessionTabs !== false && state.activeTabId !== previous.activeTabId)
        titles.select(state.activeTabId)
      publishSession()
    }
  )
  const visibilityObservers = new Set<() => void>()
  let visibilityOwner: object | null = null
  return {
    getSessionSnapshot: () => {
      const state = store.getSnapshot()
      if (
        !sessionSnapshot ||
        sessionSnapshot.state !== state ||
        sessionSnapshot.active !== sessionActive
      )
        sessionSnapshot = { state, active: sessionActive }
      return sessionSnapshot
    },
    subscribeSession: (listener: () => void) => {
      sessionListeners.add(listener)
      return () => {
        sessionListeners.delete(listener)
      }
    },
    observeAvailableTabs: (kinds: readonly WorkspaceTabKind[]) => {
      const owner = {}
      let base: WorkspaceTabsState | null = null
      let labels: WorkspaceTabLabels | null = null
      let projected: WorkspaceTabsState
      let snapshot: { tabs: WorkspaceTab[]; activeTabId: string }
      const read = () => {
        const current = store.getSnapshot()
        if (current !== base || labels !== options.labels) {
          base = current
          labels = options.labels
          const tabs =
            kinds === DEFAULT_AVAILABLE_KINDS
              ? current.tabs
              : current.tabs.filter(tab => kinds.includes(tab.kind))
          const active = workspaceTabForId(tabs, current.activeTabId) ?? tabs[0]
          const fallbackKind =
            kinds.find(kind => kind !== 'auxiliary' && kind !== 'board') ?? kinds[0]
          const selected =
            active ?? (fallbackKind && createWorkspaceTab(fallbackKind, options.labels))
          projected =
            selected && selected.id !== current.activeTabId
              ? workspaceTabsReducer(
                  current,
                  active ? { type: 'select', tabId: selected.id } : { type: 'open', tab: selected }
                )
              : current
          snapshot = {
            tabs: active || !selected ? tabs : [...tabs, selected],
            activeTabId: selected?.id ?? current.activeTabId,
          }
        }
        return { state: projected, snapshot }
      }
      return {
        getSnapshot: () => read().snapshot,
        subscribe: (listener: () => void) => {
          let active = true
          let scheduled = false
          visibilityOwner = owner
          // Reconcile after the originating action has completed its own navigation.
          const reconcile = () => {
            if (scheduled) return
            scheduled = true
            queueMicrotask(() => {
              scheduled = false
              if (!active || visibilityOwner !== owner) return
              const current = store.getSnapshot()
              const next = read().state
              if (next === current) return
              store.replaceState(next)
              const selected = workspaceTabForId(next.tabs, next.activeTabId)
              if (selected) navigateTo(workspaceTabRoute(selected))
            })
          }
          const changed = () => {
            reconcile()
            listener()
          }
          const unsubscribe = store.subscribe(changed)
          visibilityObservers.add(changed)
          reconcile()
          return () => {
            active = false
            if (visibilityOwner === owner) visibilityOwner = null
            visibilityObservers.delete(changed)
            unsubscribe()
          }
        },
      }
    },
    dispatch: store.dispatch,
    renameTab: (tab: WorkspaceTab, title: string) =>
      titles.rename(tab, title, options.restoreSessionTabs ?? true),
    getSnapshot: store.getSnapshot,
    getMountedTabs: store.getMountedTabs,
    releaseStoppedSiblings: store.releaseStoppedSiblings,
    isObserved: store.isObserved,
    observe: (requested: SessionOptions, onStopped?: (id: string) => void) => {
      let base: WorkspaceTabsState | null = null
      let projection: ReturnType<typeof projectSession> | null = null
      const read = () => {
        const current = store.getSnapshot()
        if (current !== base || !projection) {
          base = current
          projection =
            requested === committedOptions
              ? { state: current, startupApplied, navigationRoute: null }
              : projectSession(current, requested, committedOptions, startupApplied)
        }
        return projection
      }
      return {
        getSnapshot: () => read().state,
        subscribe: (listener: () => void) => {
          sessionObservers += 1
          const reactivated = !sessionActive
          sessionActive = true
          const projected = read()
          const previous = committedOptions
          const before = store.getSnapshot()
          options = requested
          committedOptions = requested
          startupApplied = projected.startupApplied
          base = projected.state
          projection = { ...projected, navigationRoute: null }
          const unsubscribe = store.subscribe(listener)
          store.replaceState(projected.state)
          store.activate(onStopped)
          // A state replacement already notifies both sets of subscribers.
          if (before === projected.state) {
            if (previous?.labels !== requested.labels)
              visibilityObservers.forEach(listener => listener())
            if (reactivated) publishSession()
          }
          if (
            isSettingsRoute(requested.pathname) &&
            previous &&
            !isSettingsRoute(previous.pathname)
          ) {
            const active = workspaceTabForId(before.tabs, before.activeTabId)
            if (active) writeSettingsReturnPath(active.contentRoute)
          }
          if (
            before === projected.state &&
            (!previous ||
              previous.restoreSessionTabs !== requested.restoreSessionTabs ||
              previous.storageScope !== requested.storageScope)
          ) {
            persistSession(projected.state, requested, titles)
          }
          if (projected.navigationRoute) {
            navigateTo(projected.navigationRoute)
          }
          return () => {
            unsubscribe()
            sessionObservers -= 1
            if (!sessionObservers) {
              // Same-commit configuration changes keep their original session ownership.
              queueMicrotask(() => {
                if (sessionObservers) return
                sessionActive = false
                store.deactivate()
                publishSession()
              })
            }
          }
        },
      }
    },
  }
}
