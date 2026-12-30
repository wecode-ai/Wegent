import { useCallback, type RefObject } from 'react'
import { observeChildLayout } from '@wegent/collaboration/dom-events'
import { WORKBENCH_SIDE_HEADER_PORTAL_ID } from './TitlebarActionsPortal'
import { usePortalTarget } from './workspaceTabPortalOwnership'

// Body panels end at the window edge. Their titlebar stops at the fixed window actions.
export function rightPanelTitlebarWidth(panelWidth: string) {
  return `max(0px, ${panelWidth} - var(--titlebar-end-inset, 0px))`
}

/** Pair with <WorkbenchSideHeaderPortal active={active}> around the panel's title or tab list. */
export function useRightPanelTitlebarRef(panelRef: RefObject<HTMLElement | null>, active: boolean) {
  const header = usePortalTarget(active ? WORKBENCH_SIDE_HEADER_PORTAL_ID : null, false)
  return useCallback(
    (element: HTMLElement | null) => {
      panelRef.current = element
      if (!element || !header) return
      // Dragging resizes the panel directly in CSS. Mirror it without a React render per frame.
      const stop = observeChildLayout(element, () => {
        header.style.setProperty(
          '--titlebar-side-panel-width',
          `${element.getBoundingClientRect().width}px`
        )
      })
      return () => {
        panelRef.current = null
        stop?.()
        header.style.removeProperty('--titlebar-side-panel-width')
      }
    },
    [panelRef, header]
  )
}
