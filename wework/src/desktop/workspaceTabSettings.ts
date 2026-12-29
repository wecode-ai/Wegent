import {
  defaultAppPreferences,
  mergeAppPreferences,
  type FixedWorkspaceTabPreference,
} from './appPreferences'
import { InvalidServiceInput, type ServiceRequest } from './workbenchService'
import {
  fixedWorkspaceTabPreference,
  fixedWorkspaceTabsPatch,
} from '@/features/workspace-tabs/fixedWorkspaceTabs'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'

const schema = {
  pinned: { type: 'boolean' },
  startup: { enum: [true], description: 'Make this tab the startup tab and pin it.' },
  position: {
    type: 'integer',
    minimum: 0,
    description: 'Zero-based position in the fixed tab list. Also pins the tab.',
  },
}
function invalid(): never {
  throw new InvalidServiceInput('Invalid tab ID or pin settings')
}
function change(
  fixed: FixedWorkspaceTabPreference[],
  startup: string,
  tab: FixedWorkspaceTabPreference,
  patch: Record<string, unknown>
) {
  const { pinned, position } = patch
  if (
    !Object.keys(patch).length ||
    Object.keys(patch).some(key => !Object.hasOwn(schema, key)) ||
    ('pinned' in patch && typeof pinned !== 'boolean') ||
    ('startup' in patch && (patch.startup !== true || tab.windowLabel)) ||
    (pinned === false && Object.keys(patch).length !== 1)
  )
    invalid()
  const old = fixed.findIndex(item => item.id === tab.id)
  const next = fixed.filter(item => item.id !== tab.id)
  const index = position === undefined ? (old < 0 ? next.length : old) : position
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > next.length)
    invalid()
  if (pinned !== false) next.splice(index, 0, tab)
  return fixedWorkspaceTabsPatch(next, patch.startup ? tab.id : startup)
}

export function workspaceTabSettings(
  { target, offset = 0, patch, tabPreferences }: ServiceRequest,
  current: () => WorkspaceTabsContextValue
) {
  if (!tabPreferences) invalid()
  const preferences = mergeAppPreferences(tabPreferences)
  const tabs = current()
  const fixed = preferences.fixedWorkspaceTabs
  // Only an existing tab or built-in can supply a route. Never accept or return raw URLs.
  const available = new Map(fixed.map(tab => [tab.id, tab]))
  for (const tab of tabs.tabs)
    if (!available.has(tab.id)) available.set(tab.id, fixedWorkspaceTabPreference(tab))
  for (const tab of defaultAppPreferences.fixedWorkspaceTabs)
    if (!available.has(tab.id)) available.set(tab.id, tab)
  const tab = target ? available.get(target) : undefined
  if ((target !== undefined || patch) && !tab) invalid()
  const edit =
    patch && tab ? change(fixed, preferences.startupWorkspaceTabId, tab, patch) : undefined
  const { fixedWorkspaceTabs, startupWorkspaceTabId } = edit ?? preferences
  const positions = new Map<string, number>()
  let startupId: string | undefined
  for (const [index, item] of fixedWorkspaceTabs.entries()) {
    positions.set(item.id, index)
    if (!item.windowLabel && (!startupId || item.id === startupWorkspaceTabId)) startupId = item.id
  }
  if (edit) edit.startupWorkspaceTabId = startupId ?? ''
  const describe = ({ id, kind, title, installationId }: FixedWorkspaceTabPreference) => ({
    id,
    kind,
    title,
    installationId,
    pinned: positions.has(id),
    position: positions.get(id) ?? null,
    startup: startupId === id,
    active: tabs.activeTabId === id,
  })
  const settings = tab
    ? describe(tab)
    : {
        items: Array.from(available.values())
          .slice(offset, offset + 25)
          .map(describe),
        nextOffset: offset + 25 < available.size ? offset + 25 : null,
      }
  return {
    schema: tab?.windowLabel ? { pinned: schema.pinned, position: schema.position } : schema,
    settings,
    edit,
  }
}
