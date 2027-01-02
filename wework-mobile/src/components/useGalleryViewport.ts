import type { LegendListRef } from '@legendapp/list/react-native'
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react'

export const imageHeight = 280
export const imageGap = 10
export const imageStep = imageHeight + imageGap

// A single LegendList row may contain an entire gallery. Observe the list's own
// coordinates and only mount the visible slots plus one neighboring image.
export function useGalleryViewport(
  list: RefObject<LegendListRef | null>,
  topInset: number,
  dataKey: string
) {
  const selections = useMemo(createSelections, [dataKey])
  return useMemo(() => {
    const listeners = new Set<() => void>()
    return {
      list,
      selections,
      topInset,
      listeners,
      notify() {
        for (const update of listeners) update()
      },
    }
  }, [list, topInset, selections])
}

function createSelections() {
  const indices = new Map<string, number>()
  const listeners = new Map<string, Set<() => void>>()
  return (key: string) => ({
    get: () => indices.get(key) ?? 0,
    subscribe(listener: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>()
      group.add(listener)
      listeners.set(key, group)
      return () => {
        group.delete(listener)
        if (!group.size) listeners.delete(key)
      }
    },
    select(next: number) {
      if ((indices.get(key) ?? 0) === next) return
      if (next) indices.set(key, next)
      else indices.delete(key)
      listeners.get(key)?.forEach(listener => listener())
    },
  })
}

// A preview can outlive its virtualized row. Only notify that message when it returns.
export function useGallerySelection(messageId: string, scope: string) {
  const selections = useContext(GalleryViewportContext)?.selections
  const selection = useMemo(
    () => (selections ?? createSelections())(JSON.stringify([scope, messageId])),
    [selections, messageId, scope]
  )
  return [
    useSyncExternalStore(selection.subscribe, selection.get, selection.get),
    selection.select,
  ] as const
}

export const GalleryViewportContext = createContext<ReturnType<typeof useGalleryViewport> | null>(
  null
)

export function useGalleryWindow(messageId: string, count: number, step = imageStep, overscan = 1) {
  const viewport = useContext(GalleryViewportContext)
  const [offset, setOffset] = useState<number>()
  const [range, setRange] = useState({ start: 0, end: 0 })
  useEffect(() => {
    if (!viewport || offset === undefined) return
    let start = -1
    let end = -1
    const update = () => {
      const state = viewport.list.current?.getState()
      const position = state?.positionByKey(messageId)
      if (!state?.scrollLength || position === undefined) {
        if (!overscan && start !== end) {
          start = end = 0
          setRange({ start, end })
        }
        return
      }
      const top = state.scroll - viewport.topInset - position - offset
      const first = Math.max(0, Math.min(count, Math.floor(top / step) - overscan))
      const last = Math.max(
        0,
        Math.min(count, Math.ceil((top + state.scrollLength) / step) + overscan)
      )
      if (start === first && end === last) return
      start = first
      end = last
      setRange({ start, end })
    }
    const off = viewport.list.current?.getState().listenToPosition(messageId, update)
    viewport.listeners.add(update)
    update()
    return () => {
      viewport.listeners.delete(update)
      off?.()
    }
  }, [viewport, messageId, offset, count, step, overscan])
  return { start: range.start, end: viewport ? range.end : count, setOffset }
}
