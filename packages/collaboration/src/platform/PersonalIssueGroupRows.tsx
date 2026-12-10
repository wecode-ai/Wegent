import {
  useVirtualizer,
  defaultRangeExtractor,
  observeElementOffset,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { useElementGeometry, useIntersectionEvent, useWindowEvent } from '../dom-events'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import type { PersonalHomeGroupView } from './personalHomeGroups'
import { ProjectIssueTable } from './ProjectIssueTable'
import { ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT } from './personalHomeGroupLayout'

const ROWS_PER_BLOCK = 5

const savedGroupMeasurements = new WeakMap<
  PersonalHomeGroupView,
  {
    blocks: VirtualItem[]
    height: number
  }
>()

export function personalHomeScrollOwner(node: HTMLElement | null): HTMLElement | null {
  for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return null
}

/** Mount only the viewport's blocks, measuring their actual (variable) table heights. */
export function PersonalIssueGroupRows({
  group,
  revealFirst,
  pinFirst,
  pinLast,
  virtualized,
  ...table
}: Omit<ComponentProps<typeof ProjectIssueTable<WorkspaceMyWorkItem>>, 'issues'> & {
  group: PersonalHomeGroupView
  revealFirst?: boolean
  pinFirst?: boolean
  pinLast?: boolean
  virtualized: boolean
}) {
  const [focused, setFocused] = useState(false)
  const [mode, setMode] = useState(virtualized)
  if (!focused && mode !== virtualized) setMode(virtualized)
  return (
    <div
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      {mode ? (
        <VirtualGroupRows
          group={group}
          revealFirst={revealFirst}
          pinFirst={pinFirst}
          pinLast={pinLast}
        >
          {items => <ProjectIssueTable {...table} issues={items} />}
        </VirtualGroupRows>
      ) : (
        <ProjectIssueTable {...table} issues={group.slice(0, group.count)} />
      )}
    </div>
  )
}

function VirtualGroupRows({
  group,
  revealFirst,
  pinFirst,
  pinLast,
  children,
}: {
  group: PersonalHomeGroupView
  revealFirst?: boolean
  pinFirst?: boolean
  pinLast?: boolean
  children(items: WorkspaceMyWorkItem[]): ReactNode
}) {
  const region = useRef<HTMLDivElement>(null)
  const listLayout = useRef<HTMLElement>(null)
  const ownerRef = useRef<HTMLElement>(null)
  const [owner, setOwner] = useState<HTMLElement | null>(null)
  const updateOwner = useCallback(() => {
    const next = personalHomeScrollOwner(region.current)
    ownerRef.current = next
    setOwner(next)
  }, [])
  const bindRegion = useCallback(
    (node: HTMLDivElement | null) => {
      region.current = node
      listLayout.current = node?.closest<HTMLElement>('[data-issue-count]')?.parentElement ?? null
      if (node) updateOwner()
    },
    [updateOwner]
  )
  const [nearViewport, setNearViewport] = useState(false)
  const [focusedBlock, setFocusedBlock] = useState<number | null>(null)
  const saved = savedGroupMeasurements.get(group)
  const measurements = useRef<VirtualItem[]>(saved?.blocks ?? [])
  const virtualizerRef = useRef<Virtualizer<HTMLElement, HTMLDivElement> | null>(null)
  const onIntersection = useCallback<IntersectionObserverCallback>(
    entries => {
      const visible = entries.some(entry => entry.isIntersecting)
      if (!visible && virtualizerRef.current?.options.enabled) {
        measurements.current = virtualizerRef.current.takeSnapshot()
      }
      if (visible) updateOwner()
      setNearViewport(visible)
    },
    [updateOwner]
  )
  useIntersectionEvent(region, onIntersection, { rootMargin: '400px' })
  const observe =
    nearViewport || Boolean(revealFirst || pinFirst || pinLast) || focusedBlock !== null
  useWindowEvent('resize', updateOwner, { enabled: observe })
  // Capture both the scroll offset and bounds in the same observation. The content
  // coordinate must remain constant as the user scrolls within the viewport.
  const readContentRect = useCallback((element: HTMLElement) => {
    const rect = element.getBoundingClientRect()
    const viewport = ownerRef.current
    const top = viewport
      ? rect.top - viewport.getBoundingClientRect().top + viewport.scrollTop - viewport.clientTop
      : rect.top
    return DOMRectReadOnly.fromRect({ x: 0, y: top, width: rect.width, height: rect.height })
  }, [])
  const geometry = useElementGeometry([region, listLayout], observe, readContentRect)
  const scrollMargin = geometry?.elements[0]?.top ?? 0
  const enabled = observe && Boolean(owner && geometry)
  const blockCount = Math.ceil(group.count / ROWS_PER_BLOCK)
  const blockKey = useCallback(
    (index: number) => `${index}:${Math.min(ROWS_PER_BLOCK, group.count - index * ROWS_PER_BLOCK)}`,
    [group.count]
  )
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: blockCount,
    getItemKey: blockKey,
    getScrollElement: () => owner,
    // Each group borrows the same scrolling element. Attaching an observer must
    // start at its live offset, including after an offscreen group reactivates.
    initialOffset: () => ownerRef.current?.scrollTop ?? 0,
    observeElementOffset(instance, onOffset) {
      const unsubscribe = observeElementOffset(instance, onOffset)
      if (instance.scrollElement) onOffset(instance.scrollElement.scrollTop, false)
      return unsubscribe
    },
    estimateSize: index =>
      Math.min(ROWS_PER_BLOCK, group.count - index * ROWS_PER_BLOCK) *
      ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT,
    scrollMargin,
    overscan: 1,
    enabled,
    initialMeasurementsCache: measurements.current,
    rangeExtractor: range => {
      const indices = defaultRangeExtractor(range)
      if ((revealFirst || pinFirst) && !indices.includes(0)) indices.unshift(0)
      if (pinLast && blockCount > 0 && !indices.includes(blockCount - 1))
        indices.push(blockCount - 1)
      // Keep the focused block and its adjacent blocks in DOM order so native
      // Tab / Shift+Tab can reach the next or previous row across block boundaries.
      if (focusedBlock !== null) {
        for (
          let index = Math.max(0, focusedBlock - 1);
          index <= Math.min(blockCount - 1, focusedBlock + 1);
          index++
        ) {
          if (!indices.includes(index)) indices.push(index)
        }
        indices.sort((left, right) => left - right)
      }
      return indices
    },
    useAnimationFrameWithResizeObserver: true,
  })
  virtualizerRef.current = virtualizer
  const lastHeight = useRef(saved?.height ?? 0)
  const lastCount = useRef(saved ? group.count : 0)
  const blocks = enabled ? virtualizer.getVirtualItems() : []
  const estimate =
    lastHeight.current + (group.count - lastCount.current) * ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT
  const height = enabled ? virtualizer.getTotalSize() : Math.max(0, estimate)
  if (enabled && height > 0) {
    lastHeight.current = height
    lastCount.current = group.count
  }
  useLayoutEffect(
    () => () => {
      // The outer group range may unmount this table while its immutable view is
      // still loaded. Reuse measured rows when it returns to the viewport.
      const activeVirtualizer = virtualizerRef.current
      if (lastCount.current !== group.count || lastHeight.current <= 0) return
      const blocks = activeVirtualizer?.options.enabled
        ? activeVirtualizer.takeSnapshot()
        : measurements.current
      savedGroupMeasurements.set(group, { blocks, height: lastHeight.current })
    },
    [group]
  )
  return (
    <div
      ref={bindRegion}
      className="relative"
      data-virtualized="true"
      style={{ height }}
      onFocusCapture={event => {
        const block = event.target.closest<HTMLElement>('[data-personal-home-block-index]')
        setFocusedBlock(block ? Number(block.dataset.personalHomeBlockIndex) : null)
      }}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedBlock(null)
      }}
    >
      {blocks.map(block => (
        <div
          key={block.index}
          data-index={block.index}
          data-personal-home-block-index={block.index}
          ref={virtualizer.measureElement}
          className="absolute inset-x-0 top-0"
          style={{ transform: `translateY(${block.start - scrollMargin}px)` }}
        >
          {children(group.slice(block.index * ROWS_PER_BLOCK, (block.index + 1) * ROWS_PER_BLOCK))}
        </div>
      ))}
    </div>
  )
}
