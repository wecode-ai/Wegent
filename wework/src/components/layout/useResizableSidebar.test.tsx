// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { resizeDesktopSidebar, useResizableSidebar } from './useResizableSidebar'

it('persists a rounded width when the last sidebar has unmounted', () => {
  const key = 'wework.desktop.sidebar.width'
  const previousWidth = localStorage.getItem(key)
  const view = renderHook(useResizableSidebar)
  try {
    act(() => resizeDesktopSidebar(300))
    view.unmount()
    localStorage.setItem(key, '420')
    resizeDesktopSidebar(300)
    expect(localStorage.getItem(key)).toBe('300')
    resizeDesktopSidebar(340.6)
    expect(localStorage.getItem(key)).toBe('341')
  } finally {
    view.unmount()
    if (previousWidth === null) localStorage.removeItem(key)
    else localStorage.setItem(key, previousWidth)
  }
})

it('releases the embedded browser shield and pending SDK drag when its sidebar unmounts', async () => {
  const storageKey = 'wework.desktop.sidebar.width'
  const previousWidth = localStorage.getItem(storageKey)
  const previousCursor = document.body.style.cursor
  const previousSelection = document.body.style.userSelect
  const changed = vi.fn()
  function Sidebar() {
    const { handleResizeStart } = useResizableSidebar({ onResizeStateChange: changed })
    return (
      <button type="button" onPointerDown={handleResizeStart}>
        Resize
      </button>
    )
  }
  const view = render(<Sidebar />)
  try {
    fireEvent.pointerDown(view.getByRole('button'), { button: 0, pointerId: 1, clientX: 260 })
    expect(document.body.getAttribute('data-wework-panel-resizing')).toBe('true')
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 320 })
    await waitFor(() => expect(localStorage.getItem(storageKey)).toBe('320'))
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 360 })
    view.unmount()
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    expect(localStorage.getItem(storageKey)).toBe('320')
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
    expect(document.body.style.cursor).toBe(previousCursor)
    expect(document.body.style.userSelect).toBe(previousSelection)
    expect(changed).toHaveBeenLastCalledWith(false)
  } finally {
    view.unmount()
    if (previousWidth === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, previousWidth)
  }
})

it('flushes the final SDK drag position before committing the bottom panel height', async () => {
  const { useResizableBottomPanel } = await import('./workspace-panels/useResizableWorkspacePanel')
  function BottomPanel() {
    const { height, panelRef, handleResizeStart } = useResizableBottomPanel()
    return (
      <section ref={panelRef} data-testid="resized-panel" data-height={height}>
        <button type="button" onPointerDown={handleResizeStart}>
          Resize bottom
        </button>
      </section>
    )
  }
  const view = render(<BottomPanel />)
  try {
    fireEvent.pointerDown(view.getByRole('button'), { button: 0, pointerId: 2, clientY: 500 })
    fireEvent.pointerMove(document, { pointerId: 2, clientY: 450 })
    fireEvent.pointerUp(document, { pointerId: 2, clientY: 450 })
    expect(view.getByTestId('resized-panel').getAttribute('data-height')).toBe('370')
    expect(view.getByTestId('resized-panel').style.flexBasis).toBe('370px')
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
  } finally {
    view.unmount()
  }
})

it('does not persist a canceled right-panel drag and releases its shield on unmount', async () => {
  const { useResizableRightSplitChat } =
    await import('./workspace-panels/useResizableWorkspacePanel')
  const storageKey = 'wework.desktop.right-workspace.panel-width-ratio'
  const previousRatio = localStorage.getItem(storageKey)
  function RightPanel() {
    const { handleResizeStart } = useResizableRightSplitChat()
    return (
      <button type="button" onPointerDown={handleResizeStart}>
        Resize right
      </button>
    )
  }
  const view = render(<RightPanel />)
  try {
    fireEvent.pointerDown(view.getByRole('button'), { button: 0, pointerId: 3, clientX: 500 })
    fireEvent.pointerMove(document, { pointerId: 3, clientX: 450 })
    fireEvent.pointerCancel(document, { pointerId: 3, clientX: 450 })
    expect(localStorage.getItem(storageKey)).toBe(previousRatio)
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
    fireEvent.pointerDown(view.getByRole('button'), { button: 0, pointerId: 4, clientX: 500 })
    fireEvent.pointerMove(document, { pointerId: 4, clientX: 430 })
    view.unmount()
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    expect(localStorage.getItem(storageKey)).toBe(previousRatio)
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
  } finally {
    view.unmount()
  }
})

it('resizes, clamps, persists, collapses, and isolates expanded drags in useResizableRightPanel', async () => {
  const { useResizableRightPanel } = await import('./workspace-panels/useResizableWorkspacePanel')
  const { RightPanelResizeHandle } = await import('./workspace-panels/RightPanelResizeHandle')
  const { useRef } = await import('react')
  const storageKey = 'wework.test.right-panel.width-ratio'
  const syncEventName = 'wework:test-right-panel-width-ratio'
  // Whitespace-only stored values must be ignored instead of coercing to ratio 0.
  localStorage.setItem(storageKey, '   ')
  const onCollapse = vi.fn()

  function TestRightPanel({
    containerWidth = 1000,
    initialPanelWidth = 384,
    expanded = false,
    enabled = true,
  }: {
    containerWidth?: number
    initialPanelWidth?: number
    expanded?: boolean
    enabled?: boolean
  }) {
    const containerRef = useRef<HTMLDivElement>(null)
    const panelRef = useRef<HTMLElement>(null)
    const { width, resizing, minWidth, maxWidth, handleResizeStart, handleKeyDown, handleReset } =
      useResizableRightPanel({
        containerRef,
        panelRef,
        containerWidth,
        dragCssVarName: '--test-right-panel-drag-width',
        minPanelWidth: 260,
        minMainWidth: 360,
        collapsePanelWidth: 180,
        storageKey,
        syncEventName,
        expanded,
        enabled,
        onCollapse,
      })
    return (
      <div
        ref={node => {
          containerRef.current = node
          if (node) {
            node.getBoundingClientRect = () => ({ width: containerWidth }) as DOMRect
          }
        }}
      >
        <RightPanelResizeHandle
          testId="test-right-resize-handle"
          ariaLabel="Resize right panel"
          controlsId="test-right-panel"
          resizing={resizing}
          width={width ?? initialPanelWidth}
          minWidth={minWidth}
          maxWidth={maxWidth}
          onPointerDown={handleResizeStart}
          onKeyDown={handleKeyDown}
          onDoubleClick={handleReset}
        />
        <aside
          id="test-right-panel"
          data-testid="test-right-panel"
          data-width={width ?? ''}
          style={
            width !== null
              ? ({ '--test-right-panel-width': `${width}px` } as React.CSSProperties)
              : undefined
          }
          ref={node => {
            panelRef.current = node
            if (node) {
              node.getBoundingClientRect = () => ({ width: width ?? initialPanelWidth }) as DOMRect
            }
          }}
        />
      </div>
    )
  }

  const view = render(<TestRightPanel />)
  try {
    const handle = view.getByTestId('test-right-resize-handle')
    const panel = view.getByTestId('test-right-panel')
    expect(panel.getAttribute('data-width')).toBe('')

    // Drag left by 116px: 384 -> 500, clamped within [260, 640], persisted as ratio.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 10, clientX: 600, detail: 1 })
    expect(document.body.getAttribute('data-wework-panel-resizing')).toBe('true')
    fireEvent.pointerMove(document, { pointerId: 10, clientX: 484 })
    await waitFor(() =>
      expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('500px')
    )
    fireEvent.pointerUp(document, { pointerId: 10, clientX: 484 })
    expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('')
    expect(panel.style.getPropertyValue('--test-right-panel-width')).toBe('500px')
    expect(panel.getAttribute('data-width')).toBe('500')
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
    const savedNormalRatio = localStorage.getItem(storageKey)
    expect(savedNormalRatio).not.toBeNull()

    // Dragging while expanded with an oversized initial width (750 > max 640) has zero dead zone
    // and adjusts expanded width without overwriting the saved normal ratio.
    view.rerender(<TestRightPanel expanded initialPanelWidth={750} />)
    expect(panel.getAttribute('data-width')).toBe('')
    fireEvent.pointerDown(handle, { button: 0, pointerId: 11, clientX: 360, detail: 1 })
    fireEvent.pointerMove(document, { pointerId: 11, clientX: 410 })
    await waitFor(() =>
      expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('590px')
    )
    fireEvent.pointerUp(document, { pointerId: 11, clientX: 410 })
    expect(localStorage.getItem(storageKey)).toBe(savedNormalRatio)
    expect(panel.getAttribute('data-width')).toBe('590')

    // Mid-drag expanded flip cancels the drag cleanly without committing to the stale mode.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 14, clientX: 410, detail: 1 })
    fireEvent.pointerMove(document, { pointerId: 14, clientX: 460 })
    view.rerender(<TestRightPanel expanded={false} />)
    expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('')
    expect(panel.style.getPropertyValue('--test-right-panel-width')).toBe('500px')
    expect(panel.getAttribute('data-width')).toBe('500')
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)

    // Mid-drag enabled=false (hidden tab) cancels drag and restores body shield cleanly.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 15, clientX: 500, detail: 1 })
    expect(document.body.getAttribute('data-wework-panel-resizing')).toBe('true')
    view.rerender(<TestRightPanel enabled={false} />)
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
    expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('')
    view.rerender(<TestRightPanel enabled />)

    // Canceled drag removes drag CSS var and leaves React's declarative style intact.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 12, clientX: 500, detail: 1 })
    fireEvent.pointerMove(document, { pointerId: 12, clientX: 420 })
    await waitFor(() =>
      expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('580px')
    )
    fireEvent.pointerCancel(document, { pointerId: 12, clientX: 420 })
    expect(panel.style.getPropertyValue('--test-right-panel-drag-width')).toBe('')
    expect(panel.style.getPropertyValue('--test-right-panel-width')).toBe('500px')
    expect(localStorage.getItem(storageKey)).toBe(savedNormalRatio)

    // Keyboard ArrowLeft widens by 16px, End clamps to max (640), Home clamps to min (260).
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(panel.getAttribute('data-width')).toBe('516')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(panel.getAttribute('data-width')).toBe('640')
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(panel.getAttribute('data-width')).toBe('260')

    // Dragging right past collapse threshold collapses without clobbering saved ratio.
    const ratioBeforeCollapse = localStorage.getItem(storageKey)
    fireEvent.pointerDown(handle, { button: 0, pointerId: 13, clientX: 740, detail: 1 })
    fireEvent.pointerMove(document, { pointerId: 13, clientX: 840 })
    await waitFor(() => expect(onCollapse).toHaveBeenCalledTimes(1))
    expect(localStorage.getItem(storageKey)).toBe(ratioBeforeCollapse)
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)

    // Native double-click (pointerdown detail >= 2) resets without starting a drag.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 16, clientX: 740, detail: 2 })
    expect(document.body.hasAttribute('data-wework-panel-resizing')).toBe(false)
    expect(panel.getAttribute('data-width')).toBe('')
    expect(localStorage.getItem(storageKey)).toBeNull()
  } finally {
    view.unmount()
    localStorage.removeItem(storageKey)
  }
})

it('resizes the workspace split by keyboard with the same bounds and saved ratio as dragging', async () => {
  const { useResizableRightSplitChat } =
    await import('./workspace-panels/useResizableWorkspacePanel')
  const container = document.createElement('div')
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ width: 1000.5 } as DOMRect)
  const containerRef = { current: container }
  const storageKey = 'wework.desktop.right-workspace.panel-width-ratio'
  const previous = localStorage.getItem(storageKey)
  localStorage.removeItem(storageKey)
  function Split() {
    const { width, handleKeyDown } = useResizableRightSplitChat({ containerRef })
    return <div role="separator" tabIndex={0} onKeyDown={handleKeyDown} data-width={width} />
  }
  const view = render(<Split />)
  const changed = vi.fn()
  const event = 'wework:right-workspace-panel-width-ratio'
  window.addEventListener(event, changed)
  try {
    const handle = view.getByRole('separator')
    expect(handle.getAttribute('data-width')).toBe('420')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(handle.getAttribute('data-width')).toBe('404')
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(handle.getAttribute('data-width')).toBe('740.5')
    expect(localStorage.getItem(storageKey)).toBe('0')
    changed.mockClear()
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(changed).not.toHaveBeenCalled()
    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle.getAttribute('data-width')).toBe('360')
    expect(localStorage.getItem(storageKey)).toBe('1')
  } finally {
    window.removeEventListener(event, changed)
    view.unmount()
    if (previous === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, previous)
  }
})
