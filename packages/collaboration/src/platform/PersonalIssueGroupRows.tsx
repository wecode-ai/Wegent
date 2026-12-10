import {
  useVirtualizer,
  defaultRangeExtractor,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual'
import { useCallback, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useElementGeometry, useIntersectionEvent, useWindowEvent } from '../dom-events'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import type { PersonalHomeGroupView } from './personalHomeGroups'
import { ProjectIssueTable } from './ProjectIssueTable'

const ROWS_PER_BLOCK = 5
const ESTIMATED_ROW_HEIGHT = 76

function scrollOwner(node: HTMLElement | null): HTMLElement | null {
  for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return null
}

/** Mount only the viewport's blocks, measuring their actual (variable) table heights. */
export function PersonalIssueGroupRows({
  group,
  revealFirst,
  virtualized,
  ...table
}: Omit<ComponentProps<typeof ProjectIssueTable<WorkspaceMyWorkItem>>, 'issues'> & {
  group: PersonalHomeGroupView
  revealFirst?: boolean
  virtualized: boolean
}) {
  return virtualized ? (
    <VirtualGroupRows group={group} revealFirst={revealFirst}>
      {items => <ProjectIssueTable {...table} issues={items} />}
    </VirtualGroupRows>
  ) : (
    <ProjectIssueTable {...table} issues={group.slice(0, group.count)} />
  )
}

function VirtualGroupRows({
  group,
  revealFirst,
  children,
}: {
  group: PersonalHomeGroupView
  revealFirst?: boolean
  children(items: WorkspaceMyWorkItem[]): ReactNode
}) {
  const region = useRef<HTMLDivElement>(null)
  const listLayout = useRef<HTMLElement>(null)
  const ownerRef = useRef<HTMLElement>(null)
  const [owner, setOwner] = useState<HTMLElement | null>(null)
  const updateOwner = useCallback(() => {
    const next = scrollOwner(region.current)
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
  const measurements = useRef<VirtualItem[]>([])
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
  const observe = nearViewport || Boolean(revealFirst) || focusedBlock !== null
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
    estimateSize: index =>
      Math.min(ROWS_PER_BLOCK, group.count - index * ROWS_PER_BLOCK) * ESTIMATED_ROW_HEIGHT,
    scrollMargin,
    overscan: 1,
    enabled,
    initialMeasurementsCache: measurements.current,
    rangeExtractor: range => {
      const indices = defaultRangeExtractor(range)
      if (revealFirst && !indices.includes(0)) indices.unshift(0)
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
  const lastHeight = useRef(0)
  const lastCount = useRef(0)
  const blocks = enabled ? virtualizer.getVirtualItems() : []
  const estimate = lastHeight.current + (group.count - lastCount.current) * ESTIMATED_ROW_HEIGHT
  const height = enabled ? virtualizer.getTotalSize() : Math.max(0, estimate)
  if (enabled && height > 0) {
    lastHeight.current = height
    lastCount.current = group.count
  }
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
