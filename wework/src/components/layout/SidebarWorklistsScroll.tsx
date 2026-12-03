import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
} from '@wegent/collaboration/controls/ScrollArea'

import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { navigationModifierHeld, navigationShortcutKey } from '@/lib/keybindings'
import { cn } from '@/lib/utils'
import { useState, type ReactNode, type RefObject, type UIEventHandler } from 'react'
import { WorkbenchScrollbar } from './WorkbenchScrollbar'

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
  useWindowEvent('keyup', event => setShowNumbers(navigationModifierHeld(event)))
  useWindowEvent('blur', () => setShowNumbers(false))
  useWindowEvent('keydown', event => {
    setShowNumbers(navigationModifierHeld(event))
    if (event.shiftKey) return
    const key = navigationShortcutKey(event)
    const viewport = viewportRef.current
    if (!/^[1-9]$/.test(key) || !viewport) return
    const tasks = viewport.querySelectorAll<HTMLButtonElement>(
      '[data-sidebar-shortcut-task]:not([inert] *, [aria-hidden="true"] *)'
    )
    const target = tasks[Number(key) - 1]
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
        <ScrollAreaContent>{children}</ScrollAreaContent>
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
