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
  maxWidth: number
): number => {
  if (typeof window === 'undefined') return defaultWidth
  let savedWidth: string | null
  try {
    savedWidth = localStorage.getItem(storageKey)
  } catch {
    return defaultWidth
  }
  if (savedWidth) {
    const width = parseInt(savedWidth, 10)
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
  flush = false,
  isCollapsed = false,
  onToggleCollapsed,
}: ResizableSidebarProps) {
  const embedded = useWeworkEmbedded()
  const { t } = useTranslation('common')
  const viewportWidth = useSyncExternalStore(subscribeViewport, readViewport, () => 1280)
  const minimum = embedded ? DESKTOP_SIDEBAR_MIN_WIDTH : minWidth
  const maximum = embedded ? desktopSidebarMaxWidth(viewportWidth) : maxWidth
  const preferenceMaximum = embedded ? DESKTOP_SIDEBAR_MAX_WIDTH : maxWidth
  const initialWidth = embedded ? DESKTOP_SIDEBAR_DEFAULT_WIDTH : defaultWidth
  const preferenceKey = embedded ? 'wework.desktop.sidebar.width' : storageKey
  const collapseThreshold = embedded ? DESKTOP_SIDEBAR_COLLAPSE_WIDTH : 80

  // Use lazy initialization to get width from localStorage immediately
  const [preferredWidth, setPreferredWidth] = useState(() =>
    getInitialWidth(preferenceKey, initialWidth, minimum, preferenceMaximum)
  )
  const [isResizing, setIsResizing] = useState(false)
  // Track if initial render is complete to enable transitions
  const [isInitialized, setIsInitialized] = useState(false)
  const sidebarId = useId()
  const sidebarRef = useRef<HTMLDivElement>(null)
  const widthRef = useRef(preferredWidth)
  const sidebarWidth = isCollapsed ? 0 : Math.min(preferredWidth, maximum)

  // Mark as initialized after first render
  useEffect(() => {
    setIsInitialized(true)
  }, [])

  // The embedded application has its own desktop layout preference.
  useEffect(() => {
    const next = getInitialWidth(preferenceKey, initialWidth, minimum, preferenceMaximum)
    widthRef.current = next
    setPreferredWidth(next)
  }, [preferenceKey, initialWidth, minimum, preferenceMaximum])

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
    if (!embedded || viewportWidth < 1024 || !onToggleCollapsed) return
    const toggle = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key.toLowerCase() !== 'b' ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        (event.target instanceof HTMLElement &&
          event.target.closest('input,textarea,[contenteditable=true]'))
      )
        return
      event.preventDefault()
      onToggleCollapsed()
    }
    window.addEventListener('keydown', toggle)
    return () => window.removeEventListener('keydown', toggle)
  }, [embedded, viewportWidth, onToggleCollapsed])

  // Handle mouse down on resizer
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsResizing(true)
  }

  // Handle mouse move and mouse up
  useEffect(() => {
    if (!isResizing) return

    const handleMouseMove = (e: MouseEvent) => {
      if (!sidebarRef.current) return

      // Calculate width based on mouse position relative to sidebar's left edge
      const sidebarLeft = sidebarRef.current.getBoundingClientRect().left
      const newWidth = e.clientX - sidebarLeft

      if (newWidth <= collapseThreshold && !isCollapsed && onToggleCollapsed) {
        // Finish the desktop drag when the sidebar collapses.
        if (embedded) {
          setIsResizing(false)
          saveWidth(widthRef.current)
        }
        onToggleCollapsed()
        return
      }
      const width = embedded ? Math.min(maximum, Math.max(minimum, newWidth)) : newWidth
      if (width >= minimum && width <= maximum) {
        resizeTo(width)
        if (width > collapseThreshold && isCollapsed && onToggleCollapsed) {
          onToggleCollapsed()
        }
      }
    }

    const handleMouseUp = () => {
      setIsResizing(false)
      saveWidth(widthRef.current)
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    // Prevent text selection while resizing
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }, [
    isResizing,
    embedded,
    minimum,
    maximum,
    collapseThreshold,
    saveWidth,
    resizeTo,
    isCollapsed,
    onToggleCollapsed,
  ])

  return (
    <div
      className={`web-workbench-sidebar hidden lg:flex relative ${isInitialized && !isResizing ? 'transition-all duration-200' : ''} ${flush ? '' : 'pl-3'} z-20`}
      style={{ width: `${sidebarWidth}px`, overflow: 'visible' }}
    >
      {/* Keep children mounted so global shortcuts remain available when collapsed. */}
      <div
        id={sidebarId}
        ref={sidebarRef}
        className={isCollapsed ? 'hidden' : 'flex flex-col w-full h-full'}
      >
        {children}
      </div>

      {/* Resizer handle - disabled when collapsed */}
      {!isCollapsed && (
        <div
          role={embedded ? 'separator' : undefined}
          tabIndex={embedded ? 0 : undefined}
          aria-orientation={embedded ? 'vertical' : undefined}
          aria-controls={embedded ? sidebarId : undefined}
          aria-label={embedded ? t('sidebar.resize') : undefined}
          aria-valuemin={embedded ? minimum : undefined}
          aria-valuemax={embedded ? maximum : undefined}
          aria-valuenow={embedded ? sidebarWidth : undefined}
          data-testid={embedded ? 'wework-web-sidebar-resize' : undefined}
          className="web-workbench-resize absolute top-0 right-0 bottom-0 w-1 cursor-col-resize hover:bg-primary/30 transition-colors group"
          onMouseDown={handleMouseDown}
          onKeyDown={
            embedded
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
          style={{
            zIndex: embedded ? 80 : 10,
          }}
        >
          {/* Visual indicator on hover */}
          <div className="absolute inset-y-0 -left-1 -right-1 opacity-0 group-hover:opacity-100 transition-opacity" />
        </div>
      )}

      {/* Overlay while resizing to prevent interference */}
      {isResizing && (
        <div
          className="fixed inset-0 z-50"
          style={{
            cursor: 'col-resize',
            userSelect: 'none',
          }}
        />
      )}
    </div>
  )
}
