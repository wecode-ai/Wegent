import { useCallback, useMemo, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import {
  RIGHT_PANEL_FLOW_TRANSITION_CLASS,
  RIGHT_PANEL_SHELL_TRANSITION_CLASS,
} from '../desktopWorkbenchMainHelpers'
import {
  findPanelSlideTransition,
  getPanelSlideTransition,
  RIGHT_PANEL_TRANSITION_FALLBACK_MS,
} from './rightWorkspacePanelGeometry'
import { RightWorkspacePanelOpenContext } from './rightWorkspacePanelContext'

interface Props {
  open: boolean
  slideOpen?: boolean
  present: boolean
  settled?: boolean
  useMotionVar?: boolean
  expanded: boolean
  width: string
  innerWidth?: string
  closedFlowWidth?: string
  envFlowRatio?: number
  transitionDisabled: boolean
  showWorkbenchBackground: boolean
  onRevealReady?: () => void
  onCloseReady?: () => void
  onEnterComplete?: () => void
  onExitComplete: () => void
  children: ReactNode
}

/** An in-flow clipping shell expands smoothly while keeping its inner panel at fixed width. */
export function RightWorkspacePanelMotion({
  open,
  slideOpen,
  present,
  settled = true,
  useMotionVar = false,
  expanded,
  width,
  innerWidth,
  closedFlowWidth = '0px',
  envFlowRatio = 0,
  transitionDisabled,
  showWorkbenchBackground,
  onRevealReady,
  onCloseReady,
  onEnterComplete,
  onExitComplete,
  children,
}: Props) {
  const visualOpen = slideOpen ?? open
  const awaitingReveal = open && present && !visualOpen && !transitionDisabled
  const awaitingClose =
    !open && present && visualOpen && !transitionDisabled && Boolean(onCloseReady)
  const animateFallbackWidth = !useMotionVar && !transitionDisabled && !expanded && !settled
  const shellWidth = expanded
    ? width
    : !present
      ? '0px'
      : useMotionVar
        ? 'var(--right-panel-w)'
        : visualOpen
          ? width
          : '0px'
  const contentWidth = expanded
    ? '100%'
    : settled && open
      ? '100%'
      : innerWidth && innerWidth !== '100%'
        ? `calc(${innerWidth} - 1px)`
        : (innerWidth ?? width)
  const envHandoffWidth =
    !present || expanded || closedFlowWidth === '0px'
      ? '0px'
      : useMotionVar
        ? envFlowRatio > 0
          ? `max(0px, calc(${closedFlowWidth} - var(--right-panel-w) * ${envFlowRatio}))`
          : `max(0px, calc(${closedFlowWidth} - var(--right-panel-w)))`
        : visualOpen
          ? '0px'
          : closedFlowWidth
  const panelMotionState = useMemo(() => ({ open, slideOpen: visualOpen }), [open, visualOpen])

  const bindShell = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || !present) return
      if (transitionDisabled || expanded) {
        element.style.willChange = ''
        if (open && !visualOpen) onRevealReady?.()
        else if (!open && visualOpen) onCloseReady?.()
        else if (open) onEnterComplete?.()
        else onExitComplete()
        return
      }
      if (awaitingReveal || awaitingClose) {
        element.style.willChange = 'width'
        let fired = false
        let frameA: number | null = null
        let frameB: number | null = null
        let fallbackTimer: number | null = null
        const triggerMotion = () => {
          if (fired) return
          fired = true
          if (frameA !== null && typeof window !== 'undefined') window.cancelAnimationFrame(frameA)
          if (frameB !== null && typeof window !== 'undefined') window.cancelAnimationFrame(frameB)
          if (fallbackTimer !== null && typeof window !== 'undefined')
            window.clearTimeout(fallbackTimer)
          frameA = null
          frameB = null
          fallbackTimer = null
          if (awaitingReveal) onRevealReady?.()
          else onCloseReady?.()
        }
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          if (useMotionVar) {
            frameA = window.requestAnimationFrame(triggerMotion)
          } else {
            frameA = window.requestAnimationFrame(() => {
              frameA = null
              frameB = window.requestAnimationFrame(triggerMotion)
            })
          }
          // Occluded secondary Electron windows can pause rAF; ensure panel reveal/close never stalls.
          fallbackTimer = window.setTimeout(triggerMotion, 32)
        } else {
          triggerMotion()
        }
        return () => {
          fired = true
          if (frameA !== null) window.cancelAnimationFrame(frameA)
          if (frameB !== null) window.cancelAnimationFrame(frameB)
          if (fallbackTimer !== null) window.clearTimeout(fallbackTimer)
        }
      }
      let current = true
      let fallbackTimer: number | null = null
      const clearFallbackTimer = () => {
        if (fallbackTimer !== null && typeof window !== 'undefined') {
          window.clearTimeout(fallbackTimer)
        }
        fallbackTimer = null
      }
      const settle = () => {
        if (!current) return
        current = false
        clearFallbackTimer()
        element.style.willChange = ''
        if (open) onEnterComplete?.()
        else onExitComplete()
      }
      const followTransition = async () => {
        const readTransition = () =>
          findPanelSlideTransition(element) ??
          (element.firstElementChild instanceof HTMLElement
            ? getPanelSlideTransition(element.firstElementChild)
            : undefined)
        let transition = readTransition()
        if (transition) {
          element.style.willChange = 'width'
          if (typeof window !== 'undefined') {
            // Occluded secondary Electron windows can freeze compositor frames so
            // transition.finished never resolves; bound the wait so layout settles.
            fallbackTimer = window.setTimeout(settle, RIGHT_PANEL_TRANSITION_FALLBACK_MS)
          }
        }
        while (transition) {
          await transition.finished.catch(() => undefined)
          if (!current) return
          transition = readTransition()
        }
        settle()
      }
      void followTransition()
      return () => {
        current = false
        clearFallbackTimer()
      }
    },
    [
      awaitingClose,
      awaitingReveal,
      expanded,
      onCloseReady,
      onEnterComplete,
      onExitComplete,
      onRevealReady,
      open,
      present,
      transitionDisabled,
      useMotionVar,
      visualOpen,
    ]
  )

  return (
    <>
      <div
        aria-hidden="true"
        data-testid="right-workspace-panel-spacer"
        className={cn(
          'shrink-0',
          animateFallbackWidth && !awaitingReveal && !awaitingClose
            ? RIGHT_PANEL_FLOW_TRANSITION_CLASS
            : 'transition-none'
        )}
        style={{ width: envHandoffWidth }}
      />
      <div
        ref={bindShell}
        id="right-workspace-panel-shell"
        data-testid="right-workspace-panel-shell"
        data-panel-present={present}
        data-panel-settled={settled}
        className={cn(
          'z-popover flex h-full min-h-0 min-w-0 shrink-0 overflow-hidden',
          expanded ? 'absolute inset-y-0 right-0' : 'relative',
          animateFallbackWidth && !awaitingReveal && !awaitingClose
            ? RIGHT_PANEL_SHELL_TRANSITION_CLASS
            : 'transition-none',
          !present && 'invisible pointer-events-none',
          present && open ? 'pointer-events-auto' : 'pointer-events-none',
          showWorkbenchBackground && !expanded ? 'bg-background/20' : 'bg-background',
          present && !awaitingReveal && !expanded && 'border-l border-border/60'
        )}
        style={{ width: shellWidth }}
        aria-hidden={!(open && visualOpen)}
        inert={!(open && visualOpen)}
      >
        <div
          data-testid="right-workspace-panel-motion"
          className="flex h-full min-w-0 shrink-0 overflow-hidden [contain:style]"
          style={{ width: contentWidth }}
        >
          <RightWorkspacePanelOpenContext.Provider value={panelMotionState}>
            {children}
          </RightWorkspacePanelOpenContext.Provider>
        </div>
      </div>
    </>
  )
}
