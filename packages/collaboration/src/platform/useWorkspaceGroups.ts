import { useMemo, useState } from 'react'
import type { CollaborationLocale } from '../i18n'
import { navigationMessages } from './navigationMessages'
import { platformMessages } from './platformMessages'
import { sidebarPreferences } from './sidebarPreferences'
import {
  defaultLayout,
  moveItem,
  ordered,
  useSidebarDrag,
  validLayout,
  workspaceKey,
  type Layout,
} from './sidebarLayout'
import type { NavigationWorkspace } from './workspaceNavigation'

export const defaultSection = 'workspaces'
type Category = { id: string; name: string }
type Data = { categories: Category[]; assignments: Record<string, string>; layout: Layout }
type Dialog = { category?: Category; remove?: boolean; moveKey?: string; manage?: boolean }
const empty: Data = { categories: [], assignments: {}, layout: defaultLayout }

function decode(raw: string | null): Data {
  if (!raw) return empty
  const data: Data = JSON.parse(raw)
  if (
    !Array.isArray(data.categories) ||
    !data.assignments ||
    typeof data.assignments !== 'object' ||
    Array.isArray(data.assignments) ||
    !validLayout(data.layout)
  )
    throw new Error('Invalid sidebar layout')
  const ids = new Set<string>()
  for (const category of data.categories) {
    if (
      typeof category?.id !== 'string' ||
      !category.id.startsWith('category:') ||
      ids.has(category.id) ||
      typeof category.name !== 'string'
    )
      throw new Error('Invalid sidebar category')
    ids.add(category.id)
  }
  if (Object.values(data.assignments).some(id => !ids.has(id)))
    throw new Error('Invalid workspace assignment')
  return data
}
const usePreferences = sidebarPreferences('collaboration:workspace-groups:', empty, decode)

function assign(data: Data, key: string, id: string) {
  if (id !== defaultSection && !data.categories.some(c => c.id === id))
    throw new Error('Missing category')
  const previous = data.assignments[key] ?? defaultSection
  data.assignments = { ...data.assignments }
  if (id === defaultSection) delete data.assignments[key]
  else data.assignments[key] = id
  const order = { ...data.layout.order }
  if (order[previous]) order[previous] = order[previous].filter(item => item !== key)
  data.layout = { ...data.layout, order, hidden: data.layout.hidden.filter(item => item !== id) }
}

export function useWorkspaceGroups(
  scope: string | null,
  locale: CollaborationLocale,
  entries: NavigationWorkspace[],
  revealSection: (id: string) => void
) {
  const labels = navigationMessages[locale]
  const title = platformMessages[locale].collaborationSpaces
  const { snapshot, write } = usePreferences(scope)
  const { categories, assignments, layout } = snapshot ?? empty
  const [dialog, setDialog] = useState<(Dialog & { scope: string | null }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [undo, setUndo] = useState<{
    scope: string | null
    key: string
    previous: string
    target: string
  } | null>(null)
  const open = (value: Dialog) => {
    setDialog({ ...value, scope })
    setUndo(null)
  }
  function save(edit: (data: Data) => void, modal = false) {
    try {
      write(edit)
      setError(null)
      setUndo(null)
      return true
    } catch (e) {
      if (modal)
        throw new Error(
          e instanceof Error && e.message === labels.duplicate ? labels.duplicate : labels.failed
        )
      setError(scope)
      return false
    }
  }
  const projectLists = useMemo(() => new Set(layout.projectLists), [layout.projectLists])
  const hidden = useMemo(() => new Set(layout.hidden), [layout.hidden])
  const pinned = useMemo(() => new Set(layout.pinned), [layout.pinned])
  const sections = useMemo(() => {
    function arrange<T>(items: T[], key: (item: T) => string, list: string) {
      const rows = ordered(items, key, layout.order[list])
      if (!pinned.size) return rows
      return [
        ...rows.filter(item => pinned.has(key(item))),
        ...rows.filter(item => !pinned.has(key(item))),
      ]
    }
    const all = arrange([...categories, { id: defaultSection, name: title }], c => c.id, 'sections')
    const buckets = new Map(all.map(c => [c.id, [] as NavigationWorkspace[]]))
    for (const entry of entries)
      buckets.get(assignments[workspaceKey(entry)] ?? defaultSection)!.push(entry)
    return all.map(c => ({ ...c, entries: arrange(buckets.get(c.id)!, workspaceKey, c.id) }))
  }, [assignments, categories, title, entries, pinned, layout.order])
  const drag = useSidebarDrag()
  const reorder = (list: string, ids: string[], from: string, to: string) => {
    save(data => {
      const { order } = data.layout
      data.layout = {
        ...data.layout,
        order: { ...order, [list]: moveItem(ids, from, to, order[list]) },
      }
    })
  }
  function toggle(field: 'hidden' | 'pinned', key: string) {
    save(data => {
      const values = data.layout[field]
      data.layout = {
        ...data.layout,
        [field]: values.includes(key) ? values.filter(v => v !== key) : [key, ...values],
      }
    })
  }
  const move = (key: string, target: string) => {
    const previous = assignments[key] ?? defaultSection
    if (save(data => assign(data, key, target))) {
      revealSection(target)
      setUndo({ scope, key, previous, target })
    }
  }
  return {
    labels,
    projectLists,
    register: (list: string) =>
      save(data => {
        if (!data.layout.projectLists.includes(list))
          data.layout = { ...data.layout, projectLists: [...data.layout.projectLists, list] }
      }),
    sections,
    assignments,
    hidden,
    pinned,
    reorder,
    draggable: (list: string, key: string, ids: () => string[]) =>
      drag(list + ':' + pinned.has(key), key, (from, to) => reorder(list, ids(), from, to)),
    move,
    open,
    close: () => setDialog(null),
    dialog: dialog?.scope === scope ? dialog : null,
    failed: !snapshot || (scope !== null && error === scope),
    undo:
      undo?.scope === scope && undo.target === (assignments[undo.key] ?? defaultSection)
        ? undo
        : null,
    revert: () => {
      if (undo?.scope === scope && save(data => assign(data, undo.key, undo.previous)))
        revealSection(undo.previous)
    },
    dismiss: () => setUndo(null),
    pin: (key: string) => toggle('pinned', key),
    hide: (key: string) => toggle('hidden', key),
    reset: () => {
      save(data => {
        data.layout = defaultLayout
        data.assignments = {}
      })
    },
    submit: (name: string) => {
      const id = dialog?.category?.id ?? 'category:' + crypto.randomUUID()
      const key = dialog?.moveKey
      save(data => {
        if (name === title || data.categories.some(c => c.name === name && c.id !== id))
          throw new Error(labels.duplicate)
        if (dialog?.category) {
          if (!data.categories.some(c => c.id === id)) throw new Error(labels.failed)
          data.categories = data.categories.map(c => (c.id === id ? { id, name } : c))
        } else data.categories = [{ id, name }, ...data.categories]
        if (key) assign(data, key, id)
      }, true)
      if (key) setUndo({ scope, key, previous: assignments[key] ?? defaultSection, target: id })
    },
    remove: async () => {
      const id = dialog?.category?.id
      if (!id || id === defaultSection) return
      save(data => {
        data.categories = data.categories.filter(c => c.id !== id)
        data.assignments = Object.fromEntries(
          Object.entries(data.assignments).filter(([, dest]) => dest !== id)
        )
        const { order, hidden, pinned } = data.layout
        const next = { ...order }
        delete next[id]
        if (next.sections) next.sections = next.sections.filter(key => key !== id)
        data.layout = {
          ...data.layout,
          order: next,
          hidden: hidden.filter(key => key !== id),
          pinned: pinned.filter(key => key !== id),
        }
      }, true)
    },
  }
}
export type WorkspaceGroups = ReturnType<typeof useWorkspaceGroups>
