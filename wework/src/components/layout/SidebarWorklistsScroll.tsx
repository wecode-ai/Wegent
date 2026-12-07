import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
} from '@wegent/collaboration/controls/ScrollArea'

import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { navigationModifierHeld, navigationShortcutKey } from '@/lib/keybindings'
import { cn } from '@/lib/utils'
import {
  useCallback,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type UIEventHandler,
} from 'react'
import { WorkbenchScrollbar } from './WorkbenchScrollbar'

const SHORTCUT_TASK_ATTRIBUTE = 'data-sidebar-shortcut-task'
const SHORTCUT_NUMBERED_ATTRIBUTE = 'data-sidebar-shortcut-numbered'
const MAX_SHORTCUT_TASKS = 9

function clearNumberedShortcutTasks(previous: HTMLElement[]): HTMLElement[] {
  for (const task of previous) {
    task.removeAttribute(SHORTCUT_NUMBERED_ATTRIBUTE)
  }
  return []
}

function collectNumberedShortcutTasks(viewport: HTMLDivElement): HTMLElement[] {
  if (viewport.closest('[inert], [aria-hidden="true"]')) return []
  const walker = viewport.ownerDocument.createTreeWalker(viewport, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const element = node as Element
      if (element.hasAttribute('inert') || element.getAttribute('aria-hidden') === 'true') {
        return NodeFilter.FILTER_REJECT
      }
      return element.hasAttribute(SHORTCUT_TASK_ATTRIBUTE)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP
    },
  })
  const next: HTMLElement[] = []
  while (next.length < MAX_SHORTCUT_TASKS) {
    const node = walker.nextNode()
    if (!node) break
    next.push(node as HTMLElement)
  }
  return next
}

function syncNumberedShortcutTasks(
  viewport: HTMLDivElement,
  previous: HTMLElement[]
): HTMLElement[] {
  const next = collectNumberedShortcutTasks(viewport)
  const nextSet = new Set(next)
  for (const task of previous) {
    if (!nextSet.has(task)) task.removeAttribute(SHORTCUT_NUMBERED_ATTRIBUTE)
  }
  for (const task of next) {
    if (!task.hasAttribute(SHORTCUT_NUMBERED_ATTRIBUTE)) {
      task.setAttribute(SHORTCUT_NUMBERED_ATTRIBUTE, '')
    }
  }
  return next
}

interface SidebarWorklistsScrollProps {
  children: ReactNode
  viewportRef: RefObject<HTMLDivElement | null>
  scrolled: boolean
  locked: boolean
  onScroll: UIEventHandler<HTMLDivElement>
}

export function SidebarWorklistsScroll({
  children,
  viewportRef,
  scrolled,
  locked,
  onScroll,
}: SidebarWorklistsScrollProps) {
  const [showNumbers, setShowNumbers] = useState(false)
  const numberedTasksRef = useRef<HTMLElement[]>([])
  const observerRef = useRef<MutationObserver | null>(null)

  const clearNumberedTasks = useCallback(() => {
    if (observerRef.current) {
      observerRef.current.disconnect()
      observerRef.current = null
    }
    if (numberedTasksRef.current.length > 0) {
      numberedTasksRef.current = clearNumberedShortcutTasks(numberedTasksRef.current)
    }
  }, [])

  const updateShowNumbers = (visible: boolean, repeat = false): HTMLElement[] => {
    const viewport = viewportRef.current
    if (!visible || !viewport) {
      clearNumberedTasks()
      setShowNumbers(false)
      return []
    }
    if (repeat && observerRef.current) return numberedTasksRef.current
    const numbered = syncNumberedShortcutTasks(viewport, numberedTasksRef.current)
    numberedTasksRef.current = numbered
    if (!observerRef.current && typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(() => {
        const currentViewport = viewportRef.current
        if (!currentViewport) return
        numberedTasksRef.current = syncNumberedShortcutTasks(
          currentViewport,
          numberedTasksRef.current
        )
      })
      observer.observe(viewport, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [SHORTCUT_TASK_ATTRIBUTE, 'inert', 'aria-hidden'],
      })
      for (let ancestor = viewport.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, {
          attributes: true,
          attributeFilter: ['inert', 'aria-hidden'],
        })
      }
      observerRef.current = observer
    }
    setShowNumbers(true)
    return numbered
  }

  const handleContentMount = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) clearNumberedTasks()
    },
    [clearNumberedTasks]
  )

  useWindowEvent('keyup', event => updateShowNumbers(navigationModifierHeld(event)))
  useWindowEvent('blur', () => updateShowNumbers(false))
  useWindowEvent('keydown', event => {
    const numbered = updateShowNumbers(navigationModifierHeld(event), event.repeat)
    if (event.shiftKey) return
    const key = navigationShortcutKey(event)
    if (!/^[1-9]$/.test(key)) return
    const target = numbered[Number(key) - 1]
    if (!target) return
    event.preventDefault()
    target.click()
  })
  return (
    <ScrollArea
      type="auto"
      data-testid="sidebar-worklists-scroll-area"
      className="relative -mr-1.5 mb-2 mt-0.5 min-h-0 flex-1 pr-1.5"
    >
      <ScrollAreaViewport
        ref={viewportRef}
        data-testid="sidebar-worklists-scroll"
        data-scrolled={scrolled}
        data-show-task-numbers={showNumbers || undefined}
        onScroll={onScroll}
        style={{ overflowY: locked ? 'hidden' : 'scroll' }}
        className={cn(
          'sidebar-worklists-viewport h-full w-full border-t border-transparent pb-3 [overflow-anchor:none] [mask-image:linear-gradient(to_bottom,black_0,black_calc(100%_-_16px),transparent_100%)]',
          scrolled &&
            'border-border [mask-image:linear-gradient(to_bottom,transparent_0,black_12px,black_calc(100%_-_16px),transparent_100%)]'
        )}
      >
        <ScrollAreaContent ref={handleContentMount}>{children}</ScrollAreaContent>
      </ScrollAreaViewport>
      <WorkbenchScrollbar
        orientation="vertical"
        testId="sidebar-worklists-scrollbar"
        thumbTestId="sidebar-worklists-scrollbar-thumb"
        className="sidebar-worklists-scrollbar w-[8px] -translate-x-[3px] px-px opacity-0 transition-opacity duration-150 group-hover/sidebar:opacity-100 group-has-[:focus-visible]/sidebar:opacity-100 active:opacity-100 motion-reduce:transition-none"
        thumbClassName="sidebar-worklists-scrollbar-thumb"
      />
    </ScrollArea>
  )
}
