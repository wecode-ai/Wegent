import { OrderedItemList } from '@wegent/collaboration/platform'
import {
  conversationExecutionTools,
  isAntigravityTool,
} from '@/features/workbench/runtimeModelSelection'
import type { ConversationExecutionTool } from '@/providers'

type Tool = ConversationExecutionTool

// The bound billing instance is supplied separately when a conversation owns it.
const inventoryTools = new WeakMap<ReadonlyMap<string, Tool>, Tool[]>()
const unboundTools = new WeakMap<ReadonlyMap<string, Tool>, Tool[]>()

// A conversation keeps its original tool ID even if the active billing source changes.
const boundTools = new WeakMap<Tool, { id: string; rows?: Tool['models']; bound?: Tool }>()

export function pickerToolForBinding(
  tool: Tool | undefined,
  id: string | undefined,
  rows?: Tool['models']
) {
  if (!tool?.preferredModel || !id) return
  if (tool.id === id && !rows) return tool
  const cached = boundTools.get(tool)
  if (cached?.id === id && cached.rows === rows) return cached.bound
  // Keep the paying tool's availability, but resolve choices using the session identity.
  const choices = rows ? conversationExecutionTools(rows, []).get(id) : tool
  const bound = choices && {
    ...tool,
    id,
    models: choices.models,
    preferredModel: choices.preferredModel,
    selectableModels: choices.selectableModels,
  }
  boundTools.set(tool, { id, rows, bound })
  return bound
}

export function pickerTools(index: ReadonlyMap<string, Tool>, boundAntigravity: boolean) {
  const catalog = boundAntigravity ? unboundTools : inventoryTools
  const cached = catalog.get(index)
  if (cached) return cached
  const choices: Tool[] = []
  for (const tool of index.values()) {
    if (!boundAntigravity || !isAntigravityTool(tool.id)) choices.push(tool)
  }
  catalog.set(index, choices)
  return choices
}

interface ToolPosition {
  index: number
  pinned: boolean
}

export interface ToolDirectory {
  duplicates: ReadonlySet<string>
  pinnedCount: number
  isPinned(id: string): boolean
  at(position: number): Tool | undefined
  position(id?: string): number
  togglePin(id: string): ToolDirectory
}

function orderedTools(tools: readonly Tool[]) {
  const positions = new Map<string, number>()
  const labels = new Set<string>()
  const duplicates = new Set<string>()
  const order = new OrderedItemList<ToolPosition>(
    (a, b) => Number(b.pinned) - Number(a.pinned) || a.index - b.index
  )
  for (const [index, tool] of tools.entries()) {
    if (labels.has(tool.label)) duplicates.add(tool.label)
    else labels.add(tool.label)
    positions.set(tool.id, index)
    order.insert({ index, pinned: false })
  }
  return { order, positions, duplicates }
}

type Catalog = ReturnType<typeof orderedTools>
const catalogs = new WeakMap<readonly Tool[], Catalog>()
const views = new WeakMap<
  readonly Tool[],
  { key: string; revision: string | null; view: ToolDirectory }
>()

// Dense slots keep a pin change independent of the number of pinned tools.
// Only a new inventory or a revision from another window needs the full set.
function readPins(key: string) {
  const slots = new Map<string, number>()
  for (let slot = 0; ; slot++) {
    const id = localStorage.getItem(key + ':' + slot)
    if (!id || slots.has(id)) return slots
    slots.set(id, slot)
  }
}

function writePin(key: string, slots: Map<string, number>, id: string, pinned: boolean) {
  const index = slots.get(id)
  if (pinned && index === undefined) {
    localStorage.setItem(key + ':' + slots.size, id)
    slots.set(id, slots.size)
  } else if (!pinned && index !== undefined) {
    const last = key + ':' + (slots.size - 1)
    if (index !== slots.size - 1) {
      const moved = localStorage.getItem(last)
      if (!moved) throw new Error('Missing pinned tool')
      localStorage.setItem(key + ':' + index, moved)
      slots.set(moved, index)
    }
    localStorage.removeItem(last)
    slots.delete(id)
  }
  const revision = slots.size ? crypto.randomUUID() : null
  if (revision) localStorage.setItem(key, revision)
  else localStorage.removeItem(key)
  return revision
}

export function toolDirectory(tools: readonly Tool[], scope?: string): ToolDirectory {
  return loadDirectory(tools, scope && 'wework.composer.tool-pins:' + JSON.stringify(scope))
}

function loadDirectory(tools: readonly Tool[], key?: string): ToolDirectory {
  let catalog = catalogs.get(tools)
  if (!catalog) {
    catalog = orderedTools(tools)
    catalogs.set(tools, catalog)
  }
  if (key) {
    try {
      const revision = localStorage.getItem(key)
      const cached = views.get(tools)
      if (cached?.key === key && cached.revision === revision) return cached.view
      const slots = revision ? readPins(key) : new Map<string, number>()
      const order = catalog.order.snapshot()
      for (const id of slots.keys()) {
        const index = catalog.positions.get(id)
        if (index === undefined) continue
        order.remove({ index, pinned: false })
        order.insert({ index, pinned: true })
      }
      const view = directoryView(tools, { ...catalog, order }, { key, revision, slots })
      views.set(tools, { key, revision, view })
      return view
    } catch {
      // Local preferences are optional when storage is unavailable.
    }
  }
  return directoryView(tools, catalog)
}

function directoryView(
  tools: readonly Tool[],
  catalog: Catalog,
  pins?: { key: string; revision: string | null; slots: Map<string, number> }
): ToolDirectory {
  const { order, positions, duplicates } = catalog
  const isPinned = (index: number) => order.indexOf({ index, pinned: true }) >= 0
  return {
    duplicates,
    isPinned: id => isPinned(positions.get(id) ?? -1),
    pinnedCount: order.lowerBoundIndex({ index: 0, pinned: false }),
    at(position: number) {
      const entry = order.getAt(position)
      return entry && tools[entry.index]
    },
    position(id?: string) {
      if (!id) return -1
      const index = positions.get(id)
      return index === undefined ? -1 : order.indexOf({ index, pinned: isPinned(index) })
    },
    togglePin(id: string) {
      const index = positions.get(id)!
      const pinned = isPinned(index)
      const next = order.snapshot()
      next.remove({ index, pinned })
      next.insert({ index, pinned: !pinned })
      const updated = { ...catalog, order: next }
      if (pins) {
        const { key, slots } = pins
        try {
          if (localStorage.getItem(key) !== pins.revision) {
            writePin(key, readPins(key), id, !pinned)
            return loadDirectory(tools, key)
          }
          const revision = writePin(key, slots, id, !pinned)
          const view = directoryView(tools, updated, { key, revision, slots })
          views.set(tools, { key, revision, view })
          return view
        } catch {
          views.delete(tools)
        }
      }
      return directoryView(tools, updated)
    },
  }
}
