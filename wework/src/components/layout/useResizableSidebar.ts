import { useState, useSyncExternalStore, type PointerEvent } from 'react'
import {
  DESKTOP_SIDEBAR_DEFAULT_WIDTH as DEFAULT_SIDEBAR_WIDTH,
  DESKTOP_SIDEBAR_MIN_WIDTH as MIN_SIDEBAR_WIDTH,
  DESKTOP_SIDEBAR_MAX_WIDTH as MAX_SIDEBAR_WIDTH,
  DESKTOP_SIDEBAR_COLLAPSE_WIDTH as COLLAPSE_SIDEBAR_WIDTH,
  desktopSidebarMaxWidth,
} from '@wegent/collaboration/workbench-layout'
import { usePanelResizeDrag } from './usePanelResizeDrag'
import { useStableEvent } from '@/features/workbench/useStableEvent'

export { DESKTOP_SIDEBAR_MIN_WIDTH as MIN_SIDEBAR_WIDTH } from '@wegent/collaboration/workbench-layout'
const SIDEBAR_WIDTH_STORAGE_KEY = 'wework.desktop.sidebar.width'

function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)))
}

function readSidebarMaxWidth() {
  return desktopSidebarMaxWidth(window.innerWidth)
}

function subscribeViewport(listener: () => void) {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}

export function useSidebarMaxWidth() {
  return useSyncExternalStore(subscribeViewport, readSidebarMaxWidth, () => MAX_SIDEBAR_WIDTH)
}

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH

  let storedWidth: string | null
  try {
    storedWidth = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
  } catch {
    return sidebarWidthSnapshot
  }
  const parsedWidth = storedWidth ? Number(storedWidth) : DEFAULT_SIDEBAR_WIDTH

  if (!Number.isFinite(parsedWidth)) {
    return DEFAULT_SIDEBAR_WIDTH
  }

  return clampSidebarWidth(parsedWidth)
}

let sidebarWidthSnapshot = DEFAULT_SIDEBAR_WIDTH
const sidebarWidthListeners = new Set<() => void>()

function publishSidebarWidth(width: number) {
  if (sidebarWidthSnapshot === width) return
  sidebarWidthSnapshot = width
  sidebarWidthListeners.forEach(listener => listener())
}

function storeSidebarWidth(width: number) {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width))
  } catch {
    // Resizing remains available when browser storage is unavailable.
  }
  publishSidebarWidth(width)
}

function readSidebarWidth() {
  return sidebarWidthListeners.size ? sidebarWidthSnapshot : readStoredSidebarWidth()
}

export function resizeDesktopSidebar(width: number) {
  const maximum = readSidebarMaxWidth()
  const nextWidth = Math.min(clampSidebarWidth(width), maximum)
  if (nextWidth !== Math.min(readSidebarWidth(), maximum)) storeSidebarWidth(nextWidth)
}

function handleSidebarWidthStorage(event: StorageEvent) {
  if (event.key == null || event.key === SIDEBAR_WIDTH_STORAGE_KEY) {
    publishSidebarWidth(readStoredSidebarWidth())
  }
}

function subscribeSidebarWidth(listener: () => void) {
  if (!sidebarWidthListeners.size) {
    sidebarWidthSnapshot = readStoredSidebarWidth()
    window.addEventListener('storage', handleSidebarWidthStorage)
  }
  sidebarWidthListeners.add(listener)
  return () => {
    sidebarWidthListeners.delete(listener)
    if (!sidebarWidthListeners.size) {
      window.removeEventListener('storage', handleSidebarWidthStorage)
    }
  }
}

interface ResizableSidebarOptions {
  onCollapse?: () => void
  onResizeStateChange?: (resizing: boolean) => void
}

export function useSidebarWidth() {
  const preferredWidth = useSyncExternalStore(
    subscribeSidebarWidth,
    readSidebarWidth,
    () => DEFAULT_SIDEBAR_WIDTH
  )
  return Math.min(preferredWidth, useSidebarMaxWidth())
}

export function useResizableSidebar({
  onCollapse,
  onResizeStateChange,
}: ResizableSidebarOptions = {}) {
  const sidebarWidth = useSidebarWidth()
  const [resizing, setResizing] = useState(false)
  const { startResize, stopResize } = usePanelResizeDrag()

  const handleResizeStart = useStableEvent((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    stopResize()
    setResizing(true)
    onResizeStateChange?.(true)
    startResize(event, {
      cursor: 'col-resize',
      onFinish: () => {
        setResizing(false)
        onResizeStateChange?.(false)
      },
      onMove: ({ x }) => {
        if (x <= COLLAPSE_SIDEBAR_WIDTH && onCollapse) {
          stopResize()
          onCollapse()
          return
        }
        resizeDesktopSidebar(x)
      },
    })
  })

  return {
    sidebarWidth,
    resizing,
    handleResizeStart,
  }
}
