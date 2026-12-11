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
import { PersonalIssueBlockLayout, ROWS_PER_BLOCK } from './personalIssueBlockLayout'
import { setPersonalHomeScrollTop } from './personalHomeScroll'

const BLOCK_OVERSCAN = ROWS_PER_BLOCK * ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT
const savedGroupMeasurements = new WeakMap<PersonalHomeGroupView, PersonalIssueBlockLayout>()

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
      listLayout.current =
        node?.closest<HTMLElement>('[data-personal-home-group-key]')?.parentElement ??
        node?.closest<HTMLElement>('[data-issue-count]')?.parentElement ??
        null
      if (node) updateOwner()
    },
    [updateOwner]
  )
  const [nearViewport, setNearViewport] = useState(false)
  const [focusedBlock, setFocusedBlock] = useState<number | null>(null)
  const onIntersection = useCallback<IntersectionObserverCallback>(
    entries => {
      const visible = entries.some(entry => entry.isIntersecting)
      if (visible) updateOwner()
      setNearViewport(visible)
    },
    [updateOwner]
  )
  useIntersectionEvent(region, onIntersection, { rootMargin: '400px' })
  const observe =
    nearViewport || Boolean(revealFirst || pinFirst || pinLast) || focusedBlock !== null
  useWindowEvent('resize', updateOwner, { enabled: observe })
  const geometry = useElementGeometry([region, ownerRef, listLayout], observe)
  const viewportStart =
    geometry?.elements[0] && geometry.elements[1] && owner
      ? geometry.elements[1].top + owner.clientTop - geometry.elements[0].top
      : 0
  const [layout, setLayout] = useState(
    () => savedGroupMeasurements.get(group) ?? new PersonalIssueBlockLayout(group.count)
  )
  const current = layout.resize(group.count)
  if (current !== layout) setLayout(current)
  const layoutRef = useRef(current)
  const pendingScrollCorrection = useRef(0)
  const scrollDirection = useRef({ offset: 0, backward: false })
  useLayoutEffect(() => {
    if (!observe || !owner) return
    scrollDirection.current = { offset: owner.scrollTop, backward: false }
    pendingScrollCorrection.current = 0
    let scrollEnd: ReturnType<typeof setTimeout> | undefined
    const onScroll = () => {
      const offset = owner.scrollTop
      if (offset !== scrollDirection.current.offset) {
        pendingScrollCorrection.current = 0
        scrollDirection.current = { offset, backward: offset < scrollDirection.current.offset }
      }
      clearTimeout(scrollEnd)
      scrollEnd = setTimeout(() => {
        scrollDirection.current.backward = false
      }, 150)
    }
    owner.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      owner.removeEventListener('scroll', onScroll)
      clearTimeout(scrollEnd)
    }
  }, [observe, owner])
  const measure = useCallback((index: number, rows: number, height: number) => {
    const previous = layoutRef.current
    const next = previous.measure(index, rows, height)
    if (next === previous) return
    const viewport = ownerRef.current
    const root = region.current
    if (viewport && root) {
      const start =
        viewport.getBoundingClientRect().top + viewport.clientTop - root.getBoundingClientRect().top
      const anchor = start + pendingScrollCorrection.current
      // Match the prior virtualizer's anchoring policy: an initial estimate can
      // shift the viewport; remeasurement only adjusts a fully preceding block.
      const adjust = previous.isMeasured(index)
        ? previous.offsetAt(index + 1) <= anchor && !scrollDirection.current.backward
        : previous.offsetAt(index) < anchor
      if (adjust) pendingScrollCorrection.current += next.height - previous.height
    }
    layoutRef.current = next
    setLayout(next)
  }, [])
  useLayoutEffect(() => {
    layoutRef.current = current
  }, [current])
  useLayoutEffect(() => {
    const delta = pendingScrollCorrection.current
    const viewport = ownerRef.current
    if (!delta || !viewport) return
    const previous = viewport.scrollTop
    setPersonalHomeScrollTop(viewport, previous + delta)
    scrollDirection.current.offset = viewport.scrollTop
    // A virtualized outer group may publish its new height after this commit.
    // Retry the unapplied forward correction when its scroll range grows.
    const remaining = delta - (viewport.scrollTop - previous)
    pendingScrollCorrection.current = remaining > 1 ? remaining : 0
  }, [current, geometry])
  useLayoutEffect(
    () => () => {
      if (layoutRef.current.rows === group.count)
        savedGroupMeasurements.set(group, layoutRef.current)
    },
    [group]
  )

  const indices = new Set<number>()
  if (observe && owner && geometry && current.count) {
    const start = current.indexAt(viewportStart - BLOCK_OVERSCAN)
    const end = current.indexAt(viewportStart + owner.clientHeight + BLOCK_OVERSCAN)
    for (let index = start; index <= end; index++) indices.add(index)
    if (revealFirst || pinFirst) indices.add(0)
    if (pinLast) indices.add(current.count - 1)
    if (focusedBlock !== null) {
      // Keep keyboard neighbours mounted across block boundaries.
      for (
        let index = Math.max(0, focusedBlock - 1);
        index <= Math.min(current.count - 1, focusedBlock + 1);
        index++
      ) {
        indices.add(index)
      }
    }
  }
  return (
    <div
      ref={bindRegion}
      className="relative"
      data-virtualized="true"
      style={{ height: current.height, overflowAnchor: 'none' }}
      onFocusCapture={event => {
        const block = event.target.closest<HTMLElement>('[data-personal-home-block-index]')
        setFocusedBlock(block ? Number(block.dataset.personalHomeBlockIndex) : null)
      }}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedBlock(null)
      }}
    >
      {[...indices]
        .sort((left, right) => left - right)
        .map(index => (
          <MeasuredIssueBlock
            key={index}
            index={index}
            rows={Math.min(ROWS_PER_BLOCK, group.count - index * ROWS_PER_BLOCK)}
            top={current.offsetAt(index)}
            measure={measure}
          >
            {children(group.slice(index * ROWS_PER_BLOCK, (index + 1) * ROWS_PER_BLOCK))}
          </MeasuredIssueBlock>
        ))}
    </div>
  )
}

function MeasuredIssueBlock({
  index,
  rows,
  top,
  measure,
  children,
}: {
  index: number
  rows: number
  top: number
  measure(index: number, rows: number, height: number): void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() =>
      measure(index, rows, element.getBoundingClientRect().height)
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [index, rows, measure])
  return (
    <div
      ref={ref}
      data-index={index}
      data-personal-home-block-index={index}
      className="absolute inset-x-0 top-0"
      style={{ transform: `translateY(${top}px)` }}
    >
      {children}
    </div>
  )
}
