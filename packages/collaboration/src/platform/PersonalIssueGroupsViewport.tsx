import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { readElementSizeRect, useElementGeometry, useWindowEvent } from '../dom-events'
import type { PersonalHomeGroupList, PersonalHomeGroupView } from './personalHomeGroups'
import type { PersonalHomeGroupLayoutItem } from './personalHomeGroupLayout'
import { personalHomeScrollOwner } from './PersonalIssueGroupRows'
import { setPersonalHomeScrollTop } from './personalHomeScroll'

const GROUP_VIRTUALIZATION_THRESHOLD = 30
const GROUP_OVERSCAN = 400

function GroupSection({
  item,
  top,
  measure,
  children,
}: {
  item: PersonalHomeGroupLayoutItem
  top?: number
  measure(item: PersonalHomeGroupLayoutItem, height: number, innerVirtualized: boolean): void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const virtualized = top !== undefined
  const geometry = useElementGeometry([ref], virtualized, readElementSizeRect)
  const height = geometry?.elements[0]?.height
  useLayoutEffect(() => {
    if (virtualized && ref.current) {
      measure(
        item,
        ref.current.getBoundingClientRect().height,
        Boolean(ref.current.querySelector('[data-virtualized="true"]'))
      )
    }
  }, [item, height, measure, virtualized])
  return (
    <div
      ref={ref}
      data-personal-home-group-key={item.view.key}
      className={top === undefined ? 'flow-root' : 'absolute inset-x-0 top-0 flow-root'}
      style={top === undefined ? undefined : { transform: `translateY(${top}px)` }}
    >
      {children}
    </div>
  )
}

/** Use the weighted group index to mount only viewport groups and keyboard neighbours. */
export function PersonalIssueGroupsViewport({
  groups,
  recentGroupKey,
  renderGroup,
}: {
  groups: PersonalHomeGroupList
  recentGroupKey?: string
  renderGroup(group: PersonalHomeGroupView, pinFirst: boolean, pinLast: boolean): ReactNode
}) {
  const layout = groups.layout
  const snapshot = useSyncExternalStore(layout.subscribe, layout.getSnapshot, layout.getSnapshot)
  const virtualized = snapshot.length > GROUP_VIRTUALIZATION_THRESHOLD
  const region = useRef<HTMLDivElement>(null)
  const owner = useRef<HTMLElement>(null)
  const [focusedKey, setFocusedKey] = useState<string>()
  const [ownerRevision, setOwnerRevision] = useState(0)
  const updateOwner = useCallback(() => {
    const next = personalHomeScrollOwner(region.current)
    if (next !== owner.current) {
      owner.current = next
      setOwnerRevision(revision => revision + 1)
    }
  }, [])
  const bindRegion = useCallback(
    (element: HTMLDivElement | null) => {
      region.current = element
      if (element) updateOwner()
    },
    [updateOwner]
  )
  useWindowEvent('resize', updateOwner, { enabled: virtualized })
  // Re-observe when a narrow viewport changes the scrolling ancestor.
  const geometry = useElementGeometry([region, owner], virtualized && ownerRevision > 0)
  const viewportStart =
    virtualized && geometry?.elements[0] && geometry.elements[1] && owner.current
      ? geometry.elements[1].top + owner.current.clientTop - geometry.elements[0].top
      : 0
  const viewportHeight = virtualized ? (owner.current?.clientHeight ?? 0) : 0
  const focusedIndex = focusedKey ? snapshot.indexOfKey(focusedKey) : -1
  const recentIndex = recentGroupKey ? snapshot.indexOfKey(recentGroupKey) : -1
  const indices = new Set<number>()
  if (snapshot.length) {
    const start = virtualized ? snapshot.indexAt(viewportStart - GROUP_OVERSCAN) : 0
    const end = virtualized
      ? snapshot.indexAt(viewportStart + viewportHeight + GROUP_OVERSCAN)
      : snapshot.length - 1
    for (let index = start; index <= end; index++) indices.add(index)
    indices.add(0)
    indices.add(snapshot.length - 1)
    if (recentIndex >= 0) indices.add(recentIndex)
    if (focusedIndex >= 0) {
      for (
        let index = Math.max(0, focusedIndex - 1);
        index <= Math.min(snapshot.length - 1, focusedIndex + 1);
        index++
      ) {
        indices.add(index)
      }
    }
  }

  const pendingScrollCorrection = useRef(0)
  const measure = useCallback(
    (item: PersonalHomeGroupLayoutItem, height: number, innerVirtualized: boolean) => {
      const current = layout.getSnapshot()
      const index = current.indexOfKey(item.view.key)
      const viewport = owner.current
      const root = region.current
      const start =
        viewport && root
          ? viewport.getBoundingClientRect().top +
            viewport.clientTop -
            root.getBoundingClientRect().top
          : 0
      const previous = current.getAt(index)
      const aboveViewport = previous && current.offsetAt(index) + previous.height <= start
      const delta = layout.measure(item.view, item.collapsed, height)
      // The inner virtualizer already compensates row measurements above the fold.
      if (aboveViewport && !innerVirtualized) pendingScrollCorrection.current += delta
    },
    [layout]
  )
  useLayoutEffect(() => {
    const delta = pendingScrollCorrection.current
    pendingScrollCorrection.current = 0
    if (delta && owner.current)
      setPersonalHomeScrollTop(owner.current, owner.current.scrollTop + delta)
  }, [snapshot])

  return (
    <div
      ref={virtualized ? bindRegion : undefined}
      className={virtualized ? 'relative' : undefined}
      style={virtualized ? { height: snapshot.totalHeight, overflowAnchor: 'none' } : undefined}
      onFocusCapture={event => {
        const group = event.target.closest<HTMLElement>('[data-personal-home-group-key]')
        if (group) setFocusedKey(group.dataset.personalHomeGroupKey)
      }}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(undefined)
      }}
    >
      {[...indices]
        .sort((left, right) => left - right)
        .map(index => {
          const item = snapshot.getAt(index)!
          const pinFirst =
            (virtualized && index === 0) ||
            index === focusedIndex ||
            (focusedIndex >= 0 && index === focusedIndex + 1)
          const pinLast =
            (virtualized && index === snapshot.length - 1) ||
            (focusedIndex >= 0 && index === focusedIndex - 1)
          return (
            <GroupSection
              key={item.view.key}
              item={item}
              top={virtualized ? snapshot.offsetAt(index) : undefined}
              measure={measure}
            >
              {renderGroup(item.view, pinFirst, pinLast)}
            </GroupSection>
          )
        })}
    </div>
  )
}
