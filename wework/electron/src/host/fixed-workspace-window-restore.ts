import { resolveDshAppRoute } from './dsh-app-route.js'

export function isRetiredWorkspaceTabRoute(contentRoute: string): boolean {
  return /^\/(?:portable-history|collaboration-exp)(?:[?#]|$)/.test(contentRoute)
}

export interface FixedWorkspaceWindowDescriptor {
  label: string
  route: string
  additionalRoutes: string[]
  title: string
}

export interface ReturnedAppPin {
  installationId: string
  isPinned(): boolean
}

export type ClaimReturnedPins = (
  current: ReturnedAppPin | undefined,
  unvisited: ReadonlyMap<string, string> | undefined
) => ReturnedAppPin | undefined

function defaultContentRoute(kind: string): string | null {
  if (kind === 'task') return '/'
  if (kind === 'board') return '/todo'
  if (kind === 'agent') return '/app/wegent'
  return null
}

function workspaceTabRoute(contentRoute: string, id: string, title: string): string {
  const target = resolveDshAppRoute('https://wework.invalid', contentRoute)
  target.searchParams.set('workspaceTab', id)
  target.searchParams.set('workspaceTabTitle', title)
  return `${target.pathname}${target.search}${target.hash}`
}

/**
 * Moves the pinned tabs of a closed separate window back to the main window.
 * Returns `null` when no pinned tab still belongs to that window.
 */
export function fixedTabsReturnedFromWindow(
  fixedWorkspaceTabs: unknown,
  windowLabels: ReadonlySet<string>,
  visitMainApp?: (tabId: string, installationId: string, moved: boolean) => void
): unknown[] | null {
  if (!Array.isArray(fixedWorkspaceTabs)) return null
  let returned = false
  const tabs = fixedWorkspaceTabs.map(tab => {
    if (!tab || typeof tab !== 'object') return tab
    const label = typeof tab.windowLabel === 'string' ? tab.windowLabel.trim() : ''
    const moved = windowLabels.has(label)
    if (
      (!label || moved) &&
      tab.kind === 'smart_app' &&
      typeof tab.id === 'string' &&
      typeof tab.installationId === 'string'
    )
      visitMainApp?.(tab.id.trim(), tab.installationId.trim(), moved)
    if (!moved) return tab
    returned = true
    const preference = { ...tab }
    delete preference.windowLabel
    return preference
  })
  return returned ? tabs : null
}

export function fixedWorkspaceWindowDescriptors(
  preferences: Record<string, unknown>
): FixedWorkspaceWindowDescriptor[] {
  if (!Array.isArray(preferences.fixedWorkspaceTabs)) return []
  const windows = new Map<string, FixedWorkspaceWindowDescriptor>()
  for (const value of preferences.fixedWorkspaceTabs) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const kind = typeof record.kind === 'string' ? record.kind : ''
    const label = typeof record.windowLabel === 'string' ? record.windowLabel.trim() : ''
    const title =
      typeof record.title === 'string' && record.title.trim() ? record.title.trim() : kind
    const installationId =
      typeof record.installationId === 'string' ? record.installationId.trim() : ''
    const configuredRoute =
      typeof record.contentRoute === 'string' ? record.contentRoute.trim() : ''
    const contentRoute =
      kind === 'smart_app' && installationId
        ? `/app/${encodeURIComponent(`harness-${installationId}`)}`
        : configuredRoute || defaultContentRoute(kind)
    if (
      !id ||
      !contentRoute ||
      isRetiredWorkspaceTabRoute(contentRoute) ||
      !/^workspace-[a-zA-Z0-9_-]+$/.test(label)
    ) {
      continue
    }
    try {
      const route = workspaceTabRoute(contentRoute, id, title)
      const existing = windows.get(label)
      if (existing) existing.additionalRoutes.push(route)
      else windows.set(label, { label, route, title, additionalRoutes: [] })
    } catch {
      console.warn('[workspace-window] Ignoring a pinned tab with an invalid route')
    }
  }
  return [...windows.values()]
}
