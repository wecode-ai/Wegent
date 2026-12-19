// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useState, useEffect, useId, useRef, useSyncExternalStore, ReactNode } from 'react'
import {
  DESKTOP_SIDEBAR_DEFAULT_WIDTH,
  DESKTOP_SIDEBAR_MIN_WIDTH,
  DESKTOP_SIDEBAR_MAX_WIDTH,
  DESKTOP_SIDEBAR_COLLAPSE_WIDTH,
  desktopSidebarMaxWidth,
} from '@wegent/collaboration/workbench-layout'
import { getPlatform } from '@wegent/collaboration/controls/platform'
import { useWeworkEmbedded } from '@/features/layout/hooks/useWeworkEmbedded'
import { useTranslation } from '@/hooks/useTranslation'

const subscribeViewport = (listener: () => void) => {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}
const readViewport = () => window.innerWidth

// Helper function to get initial width from localStorage
const getInitialWidth = (
  storageKey: string,
  defaultWidth: number,
  minWidth: number,
  maxWidth: number,
  clamp: boolean
): number => {
  if (typeof window === 'undefined') return defaultWidth
  let savedWidth: string | null
  try {
    savedWidth = localStorage.getItem(storageKey)
  } catch {
    return defaultWidth
  }
  if (savedWidth) {
    const width = Math.round(Number(savedWidth))
    if (clamp && Number.isFinite(width) && width > 0)
      return Math.max(minWidth, Math.min(maxWidth, width))
    if (width >= minWidth && width <= maxWidth) {
      return width
    }
  }
  return defaultWidth
}

interface ResizableSidebarProps {
  children: ReactNode
  minWidth?: number
  maxWidth?: number
  defaultWidth?: number
  storageKey?: string
  projectLayout?: boolean
  flush?: boolean
  isCollapsed?: boolean
  onToggleCollapsed?: () => void
}

export default function ResizableSidebar({
  children,
  minWidth = 200,
  maxWidth = 500,
  defaultWidth = 244, // 增加 20px，原来是 224px
  storageKey = 'task-sidebar-width',
  projectLayout = false,
  flush = false,
  isCollapsed = false,
  onToggleCollapsed,
}: ResizableSidebarProps) {
  const embedded = useWeworkEmbedded()
  const { t } = useTranslation('common')
  const viewportWidth = useSyncExternalStore(subscribeViewport, readViewport, () => 1280)
  const breakpoint = projectLayout ? 768 : 1024
  const desktopSizing = embedded || projectLayout
  const minimum = desktopSizing ? DESKTOP_SIDEBAR_MIN_WIDTH : minWidth
  const maximum = desktopSizing ? desktopSidebarMaxWidth(viewportWidth) : maxWidth
  const preferenceMaximum = desktopSizing ? DESKTOP_SIDEBAR_MAX_WIDTH : maxWidth
  const initialWidth = desktopSizing ? DESKTOP_SIDEBAR_DEFAULT_WIDTH : defaultWidth
  const preferenceKey = embedded ? 'wework.desktop.sidebar.width' : storageKey
  const collapseThreshold = embedded ? DESKTOP_SIDEBAR_COLLAPSE_WIDTH : 80

  // Use lazy initialization to get width from localStorage immediately
  const [preferredWidth, setPreferredWidth] = useState(() =>
    getInitialWidth(preferenceKey, initialWidth, minimum, preferenceMaximum, projectLayout)
  )
  const [isResizing, setIsResizing] = useState(false)
  // Track if initial render is complete to enable transitions
  const [isInitialized, setIsInitialized] = useState(false)
  const sidebarId = useId()
  const sidebarRef = useRef<HTMLDivElement>(null)
  const dragPointer = useRef<number | null>(null)
  const widthRef = useRef(preferredWidth)
  const sidebarWidth = isCollapsed ? 0 : Math.min(preferredWidth, maximum)

  // Mark as initialized after first render
  useEffect(() => {
    setIsInitialized(true)
  }, [])

  // The embedded application has its own desktop layout preference.
  useEffect(() => {
    const next = getInitialWidth(
      preferenceKey,
      initialWidth,
      minimum,
      preferenceMaximum,
      projectLayout
    )
    widthRef.current = next
    setPreferredWidth(next)
  }, [preferenceKey, initialWidth, minimum, preferenceMaximum, projectLayout])

  // Save width to localStorage
  const saveWidth = React.useCallback(
    (width: number) => {
      try {
        localStorage.setItem(preferenceKey, width.toString())
      } catch {
        // Keep the in-memory width when storage is unavailable.
      }
    },
    [preferenceKey]
  )
  const resizeTo = React.useCallback(
    (width: number) => {
      if (width === Math.min(widthRef.current, maximum)) return
      widthRef.current = width
      setPreferredWidth(width)
    },
    [maximum]
  )

  useEffect(() => {
    if (!embedded || viewportWidth < breakpoint || !onToggleCollapsed) return
    const mac = getPlatform() === 'mac'
    const toggle = (event: KeyboardEvent) => {
      const target = event.target
      const matchesModifier = mac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (
        event.defaultPrevented ||
        event.key.toLowerCase() !== 'b' ||
        !matchesModifier ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('input,textarea,select')))
      )
        return
      event.preventDefault()
      onToggleCollapsed()
    }
    window.addEventListener('keydown', toggle)
    return () => window.removeEventListener('keydown', toggle)
  }, [embedded, viewportWidth, breakpoint, onToggleCollapsed])

  const finishResize = React.useCallback(() => {
    const pointerId = dragPointer.current
    if (pointerId === null) return
    dragPointer.current = null
    const sidebar = sidebarRef.current
    if (sidebar?.hasPointerCapture(pointerId)) sidebar.releasePointerCapture(pointerId)
    setIsResizing(false)
    saveWidth(widthRef.current)
  }, [saveWidth])

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const sidebar = sidebarRef.current
    if (event.button !== 0 || dragPointer.current !== null || !sidebar) return
    event.preventDefault()
    // Capture on the persistent container so collapsing the handle cannot interrupt the drag.
    sidebar.setPointerCapture(event.pointerId)
    dragPointer.current = event.pointerId
    setIsResizing(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== dragPointer.current || !sidebarRef.current) return
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      finishResize()
      return
    }
    const sidebarLeft = sidebarRef.current.getBoundingClientRect().left
    const newWidth = Math.round(event.clientX - sidebarLeft)

    if (newWidth <= collapseThreshold && !isCollapsed && onToggleCollapsed) {
      if (embedded) finishResize()
      onToggleCollapsed()
      return
    }
    const width = desktopSizing ? Math.min(maximum, Math.max(minimum, newWidth)) : newWidth
    if (width >= minimum && width <= maximum) {
      resizeTo(width)
      if (width > collapseThreshold && isCollapsed && onToggleCollapsed) onToggleCollapsed()
    }
  }

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId === dragPointer.current) finishResize()
  }

  useEffect(() => {
    if (!isResizing) return
    if (viewportWidth < breakpoint) {
      finishResize()
      return
    }
    const { style } = document.body
    const previousCursor = style.cursor
    const previousSelection = style.userSelect
    style.userSelect = 'none'
    style.cursor = 'col-resize'
    window.addEventListener('blur', finishResize)
    return () => {
      window.removeEventListener('blur', finishResize)
      style.userSelect = previousSelection
      style.cursor = previousCursor
    }
  }, [isResizing, viewportWidth, breakpoint, finishResize])

  return (
    <div
      className={`web-workbench-sidebar hidden ${projectLayout ? 'md:flex' : 'lg:flex'} relative ${isInitialized && !isResizing ? 'transition-all duration-200' : ''} ${flush ? '' : 'pl-3'} z-20`}
      style={{ width: `${sidebarWidth}px`, overflow: 'visible' }}
      ref={sidebarRef}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onLostPointerCapture={handlePointerEnd}
    >
      {/* Keep children mounted so global shortcuts remain available when collapsed. */}
      <div id={sidebarId} className={isCollapsed ? 'hidden' : 'flex flex-col w-full h-full'}>
        {children}
      </div>

      {/* Resizer handle - disabled when collapsed */}
      {!isCollapsed && (
        <div
          role={desktopSizing ? 'separator' : undefined}
          tabIndex={desktopSizing ? 0 : undefined}
          aria-orientation={desktopSizing ? 'vertical' : undefined}
          aria-controls={desktopSizing ? sidebarId : undefined}
          aria-label={desktopSizing ? t('sidebar.resize') : undefined}
          aria-valuemin={desktopSizing ? minimum : undefined}
          aria-valuemax={desktopSizing ? maximum : undefined}
          aria-valuenow={desktopSizing ? sidebarWidth : undefined}
          aria-valuetext={
            desktopSizing ? t('sidebar.width_pixels', { width: sidebarWidth }) : undefined
          }
          data-testid={
            embedded
              ? 'wework-web-sidebar-resize'
              : projectLayout
                ? 'collaboration-sidebar-resize-handle'
                : undefined
          }
          className="web-workbench-resize absolute top-0 right-0 bottom-0 z-[80] w-1 cursor-col-resize touch-none hover:bg-primary/30 transition-colors group"
          onPointerDown={handlePointerDown}
          onKeyDown={
            desktopSizing
              ? event => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                  const widths: Record<string, number> = {
                    ArrowLeft: sidebarWidth - 16,
                    ArrowRight: sidebarWidth + 16,
                    Home: minimum,
                    End: maximum,
                  }
                  if (!Object.hasOwn(widths, event.key)) return
                  event.preventDefault()
                  const width = Math.min(maximum, Math.max(minimum, widths[event.key]))
                  if (width === sidebarWidth) return
                  resizeTo(width)
                  saveWidth(width)
                }
              : undefined
          }
        >
          {/* Visual indicator on hover */}
          {!embedded && (
            <div className="absolute inset-y-0 -left-1 -right-1 opacity-0 group-hover:opacity-100 transition-opacity" />
          )}
        </div>
      )}
    </div>
  )
}
