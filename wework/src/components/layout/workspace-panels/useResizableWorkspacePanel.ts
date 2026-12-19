import { DEFAULT_CODE_FONT_SIZE } from '@/features/appearance/typography'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { usePanelResizeDrag } from '../usePanelResizeDrag'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import { createRightSplitResizeState } from './rightSplitResizeState'

const RIGHT_SPLIT_CHAT_DEFAULT_WIDTH = 420
export const RIGHT_WORKSPACE_COMPACT_PANEL_DEFAULT_WIDTH = 420
export const RIGHT_SPLIT_MAIN_MIN_WIDTH = 360
const RIGHT_SPLIT_CHAT_MIN_WIDTH = RIGHT_SPLIT_MAIN_MIN_WIDTH
const RIGHT_SPLIT_CHAT_MAX_WIDTH = 620
export const RIGHT_SPLIT_PANEL_MIN_WIDTH = 260
const RIGHT_PANEL_KEYBOARD_RESIZE_STEP = 16
const RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_STORAGE_KEY =
  'wework.desktop.right-workspace.panel-width-ratio'
const RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_EVENT = 'wework:right-workspace-panel-width-ratio'
const BOTTOM_DEFAULT_HEIGHT = 320
const BOTTOM_MAX_HEIGHT = 560
const BOTTOM_PANEL_BORDER_HEIGHT = 1
const BOTTOM_PANEL_TAB_BAR_HEIGHT = 40
const BOTTOM_TERMINAL_VERTICAL_PADDING = 24
const TERMINAL_LINE_HEIGHT = 1.2

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function getRightSplitChatMaxWidth(containerWidth: number) {
  if (containerWidth <= 0) return RIGHT_SPLIT_CHAT_MAX_WIDTH

  return Math.max(RIGHT_SPLIT_CHAT_MIN_WIDTH, containerWidth - RIGHT_SPLIT_PANEL_MIN_WIDTH)
}

function getRightPanelWidthRange(
  containerWidth: number,
  minPanelWidth = RIGHT_SPLIT_PANEL_MIN_WIDTH,
  minMainWidth = RIGHT_SPLIT_MAIN_MIN_WIDTH
) {
  const maximum = Math.max(minPanelWidth, containerWidth - minMainWidth)
  return {
    minimum: Math.min(minPanelWidth, maximum),
    maximum,
  }
}

function getRightSplitChatDefaultWidth(containerWidth: number, defaultPanelWidth?: number) {
  if (containerWidth <= 0) return RIGHT_SPLIT_CHAT_DEFAULT_WIDTH

  return clamp(
    defaultPanelWidth === undefined
      ? RIGHT_SPLIT_CHAT_DEFAULT_WIDTH
      : containerWidth - defaultPanelWidth,
    RIGHT_SPLIT_CHAT_MIN_WIDTH,
    getRightSplitChatMaxWidth(containerWidth)
  )
}

function getRightPanelWidthFromRatio(
  containerWidth: number,
  ratio: number,
  minPanelWidth = RIGHT_SPLIT_PANEL_MIN_WIDTH,
  minMainWidth = RIGHT_SPLIT_MAIN_MIN_WIDTH
) {
  const range = getRightPanelWidthRange(containerWidth, minPanelWidth, minMainWidth)
  return range.minimum + clamp(ratio, 0, 1) * (range.maximum - range.minimum)
}

function getRightSplitChatWidthFromPanelRatio(containerWidth: number, ratio: number) {
  if (containerWidth <= 0) return RIGHT_SPLIT_CHAT_DEFAULT_WIDTH

  const panelWidth = getRightPanelWidthFromRatio(containerWidth, ratio)
  return clamp(
    containerWidth - panelWidth,
    RIGHT_SPLIT_CHAT_MIN_WIDTH,
    getRightSplitChatMaxWidth(containerWidth)
  )
}

function getRightPanelRatio(
  panelWidth: number,
  containerWidth: number,
  minPanelWidth = RIGHT_SPLIT_PANEL_MIN_WIDTH,
  minMainWidth = RIGHT_SPLIT_MAIN_MIN_WIDTH
) {
  const range = getRightPanelWidthRange(containerWidth, minPanelWidth, minMainWidth)
  const span = range.maximum - range.minimum
  if (span <= 0) return 0
  return clamp((panelWidth - range.minimum) / span, 0, 1)
}

function readStoredPanelWidthRatio(storageKey: string) {
  if (typeof window === 'undefined') return undefined

  try {
    const value = window.localStorage.getItem(storageKey)?.trim()
    if (!value) return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? clamp(parsed, 0, 1) : undefined
  } catch {
    return undefined
  }
}

function storePanelWidthRatio(storageKey: string, eventName: string, ratio: number) {
  if (typeof window === 'undefined') return

  const clampedRatio = clamp(ratio, 0, 1)
  try {
    window.localStorage.setItem(storageKey, String(clampedRatio))
  } catch {
    // Ignore storage failures; the in-memory resize state still updates.
  }

  window.dispatchEvent(new CustomEvent(eventName, { detail: { ratio: clampedRatio } }))
}

function clearStoredPanelWidthRatio(storageKey: string, eventName: string) {
  if (typeof window === 'undefined') return

  try {
    window.localStorage.removeItem(storageKey)
  } catch {
    // Ignore storage failures; the in-memory resize state still resets.
  }

  window.dispatchEvent(new CustomEvent(eventName, { detail: { ratio: null } }))
}

interface ResizableRightSplitChatOptions {
  containerRef?: RefObject<HTMLElement | null>
  onCollapse?: () => void
  defaultPanelWidth?: number
}

export function useResizableRightSplitChat({
  containerRef,
  onCollapse,
  defaultPanelWidth,
}: ResizableRightSplitChatOptions = {}) {
  const [resizeState] = useState(() => createRightSplitResizeState(RIGHT_SPLIT_CHAT_DEFAULT_WIDTH))
  const { width, resizing } = useSyncExternalStore(
    resizeState.subscribe,
    resizeState.getSnapshot,
    resizeState.getSnapshot
  )
  const { setWidth, setResizing } = resizeState
  const { startResize, stopResize } = usePanelResizeDrag()
  const panelWidthRatioRef = useRef<number | undefined>(
    readStoredPanelWidthRatio(RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_STORAGE_KEY)
  )

  useLayoutEffect(() => {
    const container = containerRef?.current
    if (!container) return

    const applyDefaultWidth = () => {
      if (resizeState.getSnapshot().resizing) return
      const containerWidth = container.getBoundingClientRect().width
      setWidth(
        defaultPanelWidth !== undefined || panelWidthRatioRef.current === undefined
          ? getRightSplitChatDefaultWidth(containerWidth, defaultPanelWidth)
          : getRightSplitChatWidthFromPanelRatio(containerWidth, panelWidthRatioRef.current)
      )
    }

    applyDefaultWidth()
    if (typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(applyDefaultWidth)
    observer.observe(container)
    return () => observer.disconnect()
  }, [containerRef, defaultPanelWidth, resizeState, setWidth])

  const handleStoredPanelWidthRatioChange = (event: Event) => {
    if (defaultPanelWidth !== undefined) return
    const detail = (event as CustomEvent<{ ratio?: number }>).detail
    const ratio =
      detail?.ratio ?? readStoredPanelWidthRatio(RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_STORAGE_KEY)
    if (ratio === undefined) return
    panelWidthRatioRef.current = ratio
    const containerWidth = containerRef?.current?.getBoundingClientRect().width ?? 0
    setWidth(getRightSplitChatWidthFromPanelRatio(containerWidth, ratio))
  }
  useDOMEvent('window', RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_EVENT, handleStoredPanelWidthRatioChange)
  useWindowEvent('storage', handleStoredPanelWidthRatioChange)

  const persistWidth = (panelWidth: number, containerWidth: number) => {
    if (defaultPanelWidth !== undefined) return
    const nextRatio = getRightPanelRatio(panelWidth, containerWidth)
    panelWidthRatioRef.current = nextRatio
    storePanelWidthRatio(
      RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_STORAGE_KEY,
      RIGHT_WORKSPACE_PANEL_WIDTH_RATIO_EVENT,
      nextRatio
    )
  }

  const handleResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    stopResize()
    resizeState.cancelResize()
    const startX = event.clientX
    const startWidth = width
    const containerWidth = containerRef?.current?.getBoundingClientRect().width ?? 0
    const maxWidth = getRightSplitChatMaxWidth(containerWidth)
    let resizedPanelWidth = Math.max(RIGHT_SPLIT_PANEL_MIN_WIDTH, containerWidth - startWidth)
    let resized = false
    let collapsed = false

    function finishResize() {
      setResizing(false)
    }

    function collapsePanel() {
      if (collapsed) return

      collapsed = true
      stopResize()
      if (resizeState.getCollapseFrame() !== null) {
        window.cancelAnimationFrame(resizeState.getCollapseFrame()!)
      }
      const applyCollapse = () => {
        resizeState.setCollapseFrame(null)
        onCollapse?.()
        setWidth(
          defaultPanelWidth !== undefined || panelWidthRatioRef.current === undefined
            ? getRightSplitChatDefaultWidth(containerWidth, defaultPanelWidth)
            : getRightSplitChatWidthFromPanelRatio(containerWidth, panelWidthRatioRef.current)
        )
      }

      if (typeof window.requestAnimationFrame === 'function') {
        resizeState.setCollapseFrame(window.requestAnimationFrame(applyCollapse))
        return
      }

      applyCollapse()
    }

    function handleMove({ x }: { x: number }) {
      if (collapsed) return

      const rawWidth = startWidth + x - startX
      if (onCollapse && rawWidth > startWidth && rawWidth >= maxWidth) {
        collapsePanel()
        return
      }

      const nextWidth = clamp(rawWidth, RIGHT_SPLIT_CHAT_MIN_WIDTH, maxWidth)
      setWidth(nextWidth)
      resizedPanelWidth = Math.max(RIGHT_SPLIT_PANEL_MIN_WIDTH, containerWidth - nextWidth)
      resized = true
    }

    function handleUp() {
      if (collapsed) return
      if (resized) persistWidth(resizedPanelWidth, containerWidth)
    }

    setResizing(true)
    startResize(event, {
      cursor: 'col-resize',
      onMove: handleMove,
      onFinish: finishResize,
      onEnd: canceled => {
        if (!canceled) handleUp()
      },
    })
  }

  const handleKeyDown = useStableEvent((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || resizing) return
    const containerWidth = containerRef?.current?.getBoundingClientRect().width ?? 0
    if (containerWidth <= 0) return
    const maximum = getRightSplitChatMaxWidth(containerWidth)
    const current = resizeState.getSnapshot().width
    const targets: Record<string, number> = {
      ArrowLeft: current - RIGHT_PANEL_KEYBOARD_RESIZE_STEP,
      ArrowRight: current + RIGHT_PANEL_KEYBOARD_RESIZE_STEP,
      Home: maximum,
      End: RIGHT_SPLIT_CHAT_MIN_WIDTH,
    }
    if (!Object.hasOwn(targets, event.key)) return
    event.preventDefault()
    const next = clamp(targets[event.key], RIGHT_SPLIT_CHAT_MIN_WIDTH, maximum)
    if (next === current) return
    setWidth(next)
    persistWidth(containerWidth - next, containerWidth)
  })

  return { width, resizing, handleResizeStart, handleKeyDown }
}

export interface ResizableRightPanelOptions {
  containerRef: RefObject<HTMLElement | null>
  panelRef: RefObject<HTMLElement | null>
  containerWidth: number
  dragCssVarName?: string
  minPanelWidth?: number
  minMainWidth?: number
  collapsePanelWidth?: number
  storageKey: string
  syncEventName: string
  expanded?: boolean
  enabled?: boolean
  onCollapse?: () => void
}

export function useResizableRightPanel({
  containerRef,
  panelRef,
  containerWidth,
  dragCssVarName = '--right-panel-drag-width',
  minPanelWidth = RIGHT_SPLIT_PANEL_MIN_WIDTH,
  minMainWidth = RIGHT_SPLIT_MAIN_MIN_WIDTH,
  collapsePanelWidth,
  storageKey,
  syncEventName,
  expanded = false,
  enabled = true,
  onCollapse,
}: ResizableRightPanelOptions) {
  const [storedRatio, setStoredRatio] = useState<number | undefined>(() =>
    readStoredPanelWidthRatio(storageKey)
  )
  const [prevStorageKey, setPrevStorageKey] = useState(storageKey)
  if (prevStorageKey !== storageKey) {
    setPrevStorageKey(storageKey)
    setStoredRatio(readStoredPanelWidthRatio(storageKey))
  }

  const [expandedRatio, setExpandedRatio] = useState<number | null>(null)
  const [prevExpanded, setPrevExpanded] = useState(expanded)
  if (prevExpanded !== expanded) {
    setPrevExpanded(expanded)
    setExpandedRatio(null)
  }

  const [resizing, setResizing] = useState(false)
  const { startResize, stopResize } = usePanelResizeDrag()
  const cancelResize = useStableEvent(stopResize)
  const latestExpandedRef = useRef(expanded)
  const latestContainerWidthRef = useRef(containerWidth)

  useLayoutEffect(() => {
    latestExpandedRef.current = expanded
    latestContainerWidthRef.current = containerWidth
  }, [expanded, containerWidth])

  useLayoutEffect(() => {
    if (!enabled) cancelResize()
  }, [enabled, cancelResize])

  useLayoutEffect(() => {
    cancelResize()
  }, [expanded, cancelResize])

  const handleStoredRatioChange = (event: Event) => {
    if (event instanceof StorageEvent) {
      if (event.key !== null && event.key !== storageKey) return
      setStoredRatio(readStoredPanelWidthRatio(storageKey))
      return
    }
    const detail = (event as CustomEvent<{ ratio?: unknown }>).detail
    if (detail?.ratio === null) {
      setStoredRatio(undefined)
      return
    }
    if (typeof detail?.ratio === 'number' && Number.isFinite(detail.ratio)) {
      setStoredRatio(clamp(detail.ratio, 0, 1))
      return
    }
    setStoredRatio(readStoredPanelWidthRatio(storageKey))
  }
  useDOMEvent('window', syncEventName, handleStoredRatioChange)
  useWindowEvent('storage', handleStoredRatioChange)

  const range =
    containerWidth > 0 ? getRightPanelWidthRange(containerWidth, minPanelWidth, minMainWidth) : null
  const activeRatio = expanded ? (expandedRatio ?? undefined) : storedRatio
  const width =
    activeRatio !== undefined && containerWidth > 0
      ? Math.round(
          getRightPanelWidthFromRatio(containerWidth, activeRatio, minPanelWidth, minMainWidth)
        )
      : null

  const readObservedContainerWidth = () => {
    if (latestContainerWidthRef.current > 0) return latestContainerWidthRef.current
    const measured = containerRef.current?.getBoundingClientRect().width ?? 0
    return measured > 0 ? measured : containerWidth
  }

  const setDragStyleWidth = (nextWidth: number | null) => {
    const panel = panelRef.current
    if (!panel) return
    if (nextWidth === null) panel.style.removeProperty(dragCssVarName)
    else panel.style.setProperty(dragCssVarName, `${nextWidth}px`)
  }

  const commitWidth = (nextWidth: number, liveContainerWidth: number, targetExpanded: boolean) => {
    const nextRatio = getRightPanelRatio(nextWidth, liveContainerWidth, minPanelWidth, minMainWidth)
    if (targetExpanded) {
      setExpandedRatio(nextRatio)
      return
    }
    setStoredRatio(nextRatio)
    storePanelWidthRatio(storageKey, syncEventName, nextRatio)
  }

  const handleReset = useStableEvent(() => {
    setDragStyleWidth(null)
    if (expanded) {
      setExpandedRatio(null)
      return
    }
    setStoredRatio(undefined)
    clearStoredPanelWidthRatio(storageKey, syncEventName)
  })

  const handleResizeStart = useStableEvent((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !enabled) return
    if (event.detail >= 2) {
      event.preventDefault()
      stopResize()
      handleReset()
      return
    }
    stopResize()
    const startContainerWidth = readObservedContainerWidth()
    if (startContainerWidth <= 0) return

    const measuredPanelWidth = panelRef.current?.getBoundingClientRect().width ?? 0
    const startPanelWidth = measuredPanelWidth > 0 ? measuredPanelWidth : (width ?? minPanelWidth)
    const startRange = getRightPanelWidthRange(startContainerWidth, minPanelWidth, minMainWidth)
    const initialWidth = Math.round(clamp(startPanelWidth, startRange.minimum, startRange.maximum))
    const startX = event.clientX
    const startedExpanded = expanded
    let currentWidth = initialWidth
    let lastAppliedWidth = initialWidth
    let resized = false
    let collapsed = false

    setDragStyleWidth(initialWidth)
    setResizing(true)

    startResize(event, {
      cursor: 'col-resize',
      onMove: ({ x }) => {
        if (collapsed) return
        const liveContainerWidth =
          latestContainerWidthRef.current > 0
            ? latestContainerWidthRef.current
            : startContainerWidth
        if (liveContainerWidth <= 0) return
        const liveRange = getRightPanelWidthRange(liveContainerWidth, minPanelWidth, minMainWidth)
        const rawWidth = initialWidth + startX - x
        if (
          onCollapse &&
          collapsePanelWidth !== undefined &&
          rawWidth < initialWidth &&
          rawWidth <= collapsePanelWidth
        ) {
          collapsed = true
          stopResize()
          onCollapse()
          return
        }
        currentWidth = Math.round(clamp(rawWidth, liveRange.minimum, liveRange.maximum))
        resized = true
        if (currentWidth !== lastAppliedWidth) {
          lastAppliedWidth = currentWidth
          setDragStyleWidth(currentWidth)
        }
      },
      onFinish: () => {
        setDragStyleWidth(null)
        setResizing(false)
      },
      onEnd: canceled => {
        if (collapsed || canceled || !resized) return
        if (latestExpandedRef.current !== startedExpanded) return
        const liveContainerWidth =
          latestContainerWidthRef.current > 0
            ? latestContainerWidthRef.current
            : startContainerWidth
        if (liveContainerWidth <= 0) return
        const liveRange = getRightPanelWidthRange(liveContainerWidth, minPanelWidth, minMainWidth)
        const finalWidth = Math.round(clamp(currentWidth, liveRange.minimum, liveRange.maximum))
        commitWidth(finalWidth, liveContainerWidth, startedExpanded)
      },
    })
  })

  const handleKeyDown = useStableEvent((event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const liveContainerWidth = readObservedContainerWidth()
    if (liveContainerWidth <= 0) return

    const liveRange = getRightPanelWidthRange(liveContainerWidth, minPanelWidth, minMainWidth)
    const measuredPanelWidth = panelRef.current?.getBoundingClientRect().width ?? 0
    const rawCurrent = measuredPanelWidth > 0 ? measuredPanelWidth : (width ?? minPanelWidth)
    const current = Math.round(clamp(rawCurrent, liveRange.minimum, liveRange.maximum))
    const targets: Record<string, number> = {
      ArrowLeft: current + RIGHT_PANEL_KEYBOARD_RESIZE_STEP,
      ArrowRight: current - RIGHT_PANEL_KEYBOARD_RESIZE_STEP,
      Home: liveRange.minimum,
      End: liveRange.maximum,
    }
    if (!Object.hasOwn(targets, event.key)) return
    event.preventDefault()
    const nextWidth = Math.round(clamp(targets[event.key], liveRange.minimum, liveRange.maximum))
    commitWidth(nextWidth, liveContainerWidth, expanded)
  })

  return {
    width,
    resizing,
    minWidth: range?.minimum,
    maxWidth: range?.maximum,
    handleResizeStart,
    handleKeyDown,
    handleReset,
  }
}

function getBottomPanelMinHeight(codeFontSize: number) {
  return (
    BOTTOM_PANEL_BORDER_HEIGHT +
    BOTTOM_PANEL_TAB_BAR_HEIGHT +
    BOTTOM_TERMINAL_VERTICAL_PADDING +
    Math.ceil(codeFontSize * TERMINAL_LINE_HEIGHT)
  )
}

export function useResizableBottomPanel(codeFontSize = DEFAULT_CODE_FONT_SIZE) {
  const [height, setHeight] = useState(BOTTOM_DEFAULT_HEIGHT)
  const [resizing, setResizing] = useState(false)
  const panelElementRef = useRef<HTMLElement | null>(null)
  const minimumHeight = getBottomPanelMinHeight(codeFontSize)
  const resolvedHeight = Math.max(height, minimumHeight)
  const { startResize, stopResize } = usePanelResizeDrag()

  const panelRef = useCallback((panel: HTMLElement | null) => {
    panelElementRef.current = panel
  }, [])

  const handleResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    stopResize()
    const startY = event.clientY
    let nextHeight = resolvedHeight
    setResizing(true)
    startResize(event, {
      cursor: 'row-resize',
      onMove: ({ y }) => {
        nextHeight = clamp(resolvedHeight + startY - y, minimumHeight, BOTTOM_MAX_HEIGHT)
        if (panelElementRef.current) {
          panelElementRef.current.style.flexBasis = `${nextHeight}px`
          panelElementRef.current.style.height = `${nextHeight}px`
        }
      },
      onFinish: () => setResizing(false),
      onEnd: () => setHeight(nextHeight),
    })
  }

  return { height: resolvedHeight, resizing, panelRef, handleResizeStart }
}
