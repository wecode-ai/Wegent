import { useCallback, useRef, useState, type PointerEvent } from 'react'
import { SegmentedControl } from '@wegent/collaboration/controls'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'

interface AgentTabsProps {
  label: string
  panel: HTMLDivElement | null
  index: number
  count: number
  tabAt(position: number): {
    id: string
    label: string
    testId: string
    description?: string
    onSelect(): void
  }
}

interface Drag {
  pointer: number
  start: number
  width: number
  index: number
  count: number
  tabAt: AgentTabsProps['tabAt']
  thumb: HTMLElement
}

const swipeThreshold = 32
const gestureGapMs = 180

export function WorkbenchAgentTabs({ label, panel, index, count, tabAt }: AgentTabsProps) {
  const indicator = useRef<HTMLSpanElement>(null)
  const drag = useRef<Drag | null>(null)
  const wheel = useRef({ time: -Infinity, distance: 0, switched: false })
  const strip = useRef<HTMLDivElement | null>(null)
  const [offset, setOffset] = useState(0)
  const slots = Math.min(3, count)
  // Include the adjacent tabs so arrow keys can move beyond either edge.
  const first = Math.max(0, Math.min(offset - 1, count - 5))
  const tabs = Array.from({ length: Math.min(count, 5) }, (_, i) => tabAt(first + i))

  const reveal = useCallback(
    (node: HTMLDivElement | null) => {
      strip.current = node
      if (!node || count <= 3 || index < 0) return
      const width = node.clientWidth / slots
      node.scrollLeft = Math.max(0, Math.min(count - slots, index + 0.5 - slots / 2)) * width
      if (width) setOffset(Math.round(node.scrollLeft / width))
    },
    [count, index, slots]
  )

  function select(next: number) {
    if (next !== index && next >= 0 && next < count) tabAt(next).onSelect()
  }

  useDOMEvent<WheelEvent>(
    panel,
    'wheel',
    event => {
      if (
        drag.current ||
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('[role="slider"], input')) ||
        event.ctrlKey ||
        event.metaKey ||
        Math.abs(event.deltaX) <= Math.abs(event.deltaY)
      )
        return
      const state = wheel.current
      const delta =
        event.deltaX * (event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : swipeThreshold)
      // A trackpad sends a burst of momentum events after the fingers lift.
      if (event.timeStamp - state.time > gestureGapMs || state.distance * delta < 0) {
        state.distance = 0
        state.switched = false
      }
      state.time = event.timeStamp
      // Keep browsing a long strip without snapping back to an offscreen selection.
      if (
        count > slots &&
        (state.switched || (index >= 0 && (index < offset || index >= offset + slots))) &&
        event.target instanceof Node &&
        strip.current?.contains(event.target)
      )
        return
      event.preventDefault()
      if (state.switched) return
      state.distance += delta
      if (Math.abs(state.distance) < swipeThreshold) return
      state.switched = true
      select(index < 0 ? (delta > 0 ? 0 : count - 1) : index + Math.sign(delta))
    },
    { passive: false, enabled: count > 1 || index < 0 }
  )

  function start(event: PointerEvent<HTMLDivElement>) {
    const thumb = indicator.current
    if (drag.current || !thumb || !event.isPrimary || event.button !== 0 || count < 2) return
    if (!(event.target instanceof Element) || !event.target.closest('[data-checked]')) return
    const rect = thumb.getBoundingClientRect()
    if (!rect.width) return
    if (event.isTrusted) event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      pointer: event.pointerId,
      start: event.clientX,
      width: rect.width,
      index,
      count,
      tabAt,
      thumb,
    }
  }

  function cancel() {
    const active = drag.current
    if (!active) return
    drag.current = null
    active.thumb.style.removeProperty('transition')
    active.thumb.style.removeProperty('translate')
  }

  function move(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = drag.current
    if (!active || active.pointer !== event.pointerId) return
    if (active.count !== count || active.index !== index || active.thumb !== indicator.current)
      return cancel()
    const delta = (event.clientX - active.start) / active.width
    const position = Math.max(0, Math.min(count - 1, index + delta))
    if (commit) {
      cancel()
      const next = Math.round(position)
      if (active.tabAt(index).id === tabAt(index).id && active.tabAt(next).id === tabAt(next).id)
        select(next)
    } else {
      active.thumb.style.transition = 'none'
      active.thumb.style.translate = (position - index) * 100 + '%'
    }
  }

  useWindowEvent('blur', cancel)
  return (
    <div
      ref={reveal}
      data-testid="workbench-agent-tabs"
      className="min-w-0 flex-1 select-none [&_[data-checked]]:touch-pan-y overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-xl scrollbar-none"
      onPointerDownCapture={start}
      onPointerMove={event => move(event, false)}
      onPointerUp={event => move(event, true)}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onScroll={event => {
        const node = event.currentTarget
        if (node.clientWidth) setOffset(Math.round((node.scrollLeft * slots) / node.clientWidth))
      }}
    >
      <div style={{ width: (count / slots) * 100 + '%' }}>
        <div
          style={{
            width: (tabs.length / count) * 100 + '%',
            marginLeft: (first / count) * 100 + '%',
          }}
        >
          <SegmentedControl
            label={label}
            indicatorRef={indicator}
            loop={count <= tabs.length}
            className="md:w-full"
            value={tabs[index - first]?.id ?? ''}
            options={tabs.map(item => ({
              value: item.id,
              label: item.label,
              title: item.description ? item.label + ' · ' + item.description : item.label,
              testId: item.testId,
            }))}
            onChange={id => tabs.find(item => item.id === id)?.onSelect()}
          />
        </div>
      </div>
    </div>
  )
}
