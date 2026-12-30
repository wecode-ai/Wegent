import { useRef } from 'react'
import type { DragEvent } from 'react'
import type { NavigationWorkspace } from './workspaceNavigation'

export type Layout = {
  projectLists: string[]
  hidden: string[]
  pinned: string[]
  order: Record<string, string[]>
}
export const defaultLayout: Layout = { projectLists: [], hidden: [], pinned: [], order: {} }

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

export function validLayout(value: Layout) {
  return (
    value &&
    strings(value.projectLists) &&
    strings(value.hidden) &&
    strings(value.pinned) &&
    value.order &&
    typeof value.order === 'object' &&
    !Array.isArray(value.order) &&
    Object.values(value.order).every(strings)
  )
}

export function workspaceKey({ workspace, isDefault }: NavigationWorkspace) {
  return isDefault ? 'personal' : 'workspace:' + workspace.id
}

export function ordered<T>(items: T[], key: (item: T) => string, saved?: string[]) {
  if (!saved?.length) return items
  const remaining = new Map(items.map(item => [key(item), item]))
  const result: T[] = []
  for (const id of saved) {
    const item = remaining.get(id)
    if (item !== undefined) {
      result.push(item)
      remaining.delete(id)
    }
  }
  for (const item of remaining.values()) result.push(item)
  return result
}

export function moveItem(list: string[], source: string, target: string, saved: string[] = []) {
  const from = list.indexOf(source)
  const to = list.indexOf(target)
  if (from < 0 || to < 0 || from === to) return saved
  const next = list.slice()
  next.splice(from, 1)
  next.splice(to, 0, source)
  // Preserve entries missing during partial workspace refreshes.
  const visible = new Set(list)
  let index = 0
  const result = saved.map(key => (visible.has(key) ? next[index++] : key))
  return result.concat(next.slice(index))
}

export function useSidebarDrag() {
  const drag = useRef<{ list: string; key: string; target?: HTMLElement } | null>(null)
  function clear() {
    if (drag.current?.target) delete drag.current.target.dataset.sidebarDrop
    drag.current = null
  }
  return (list: string, key: string, drop: (from: string, to: string) => void) => ({
    draggable: true,
    onDragStart(event: DragEvent<HTMLElement>) {
      event.stopPropagation()
      clear()
      drag.current = { list, key }
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('application/x-collaboration-sidebar', 'move')
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      const current = drag.current
      if (!current || current.list !== list || current.key === key) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      if (current.target === event.currentTarget) return
      if (current.target) delete current.target.dataset.sidebarDrop
      current.target = event.currentTarget
      current.target.dataset.sidebarDrop = 'true'
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
        return
      if (drag.current?.target === event.currentTarget) {
        delete event.currentTarget.dataset.sidebarDrop
        drag.current.target = undefined
      }
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const current = drag.current
      if (!current || current.list !== list) return
      event.preventDefault()
      event.stopPropagation()
      clear()
      if (current.key !== key) drop(current.key, key)
    },
    onDragEnd: clear,
  })
}
