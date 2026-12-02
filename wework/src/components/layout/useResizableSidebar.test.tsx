// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { DesktopSidebarResizeHandle } from './DesktopSidebarResizeHandle'
import { useResizableSidebar } from './useResizableSidebar'

it('shares the resized width with retained and reopened sidebars', async () => {
  const storageKey = 'wework.desktop.sidebar.width'
  const previousWidth = localStorage.getItem(storageKey)
  localStorage.setItem(storageKey, '260')
  function Sidebar() {
    const { sidebarWidth, handleResizeStart } = useResizableSidebar()
    return (
      <button type="button" onPointerDown={handleResizeStart}>
        {sidebarWidth}
      </button>
    )
  }
  const view = render(<Sidebar />)
  const retained = renderHook(useResizableSidebar)
  try {
    expect(retained.result.current.sidebarWidth).toBe(260)
    fireEvent.pointerDown(view.getByRole('button'), { button: 0, pointerId: 1, clientX: 260 })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 380 })
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 380 })
    expect(view.getByRole('button').textContent).toBe('380')
    expect(retained.result.current.sidebarWidth).toBe(380)
    expect(localStorage.getItem(storageKey)).toBe('380')
    retained.unmount()
    view.unmount()
    const reopened = renderHook(useResizableSidebar)
    expect(reopened.result.current.sidebarWidth).toBe(380)
    reopened.unmount()
  } finally {
    retained.unmount()
    view.unmount()
    if (previousWidth === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, previousWidth)
  }
})

it('supports keyboard resizing and restores the preferred width after a narrow viewport', () => {
  const storageKey = 'wework.desktop.sidebar.width'
  const previousWidth = localStorage.getItem(storageKey)
  const previousViewport = window.innerWidth
  const setViewport = (width: number) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    window.dispatchEvent(new Event('resize'))
  }
  localStorage.setItem(storageKey, '420')
  setViewport(1280)
  function Sidebar() {
    const { sidebarWidth, handleResizeStart } = useResizableSidebar()
    return (
      <aside id="test-sidebar" style={{ width: sidebarWidth }}>
        <DesktopSidebarResizeHandle
          testId="resize-handle"
          sidebarId="test-sidebar"
          width={sidebarWidth}
          onResizeStart={handleResizeStart}
        />
      </aside>
    )
  }
  const view = render(<Sidebar />)
  try {
    const handle = view.getByRole('separator')
    expect(handle.getAttribute('aria-controls')).toBe('test-sidebar')
    expect(handle.getAttribute('aria-valuenow')).toBe('420')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(handle.getAttribute('aria-valuenow')).toBe('436')
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(handle.getAttribute('aria-valuenow')).toBe('240')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle.getAttribute('aria-valuenow')).toBe('520')

    act(() => setViewport(800))
    expect(handle.getAttribute('aria-valuemax')).toBe('272')
    expect(handle.getAttribute('aria-valuenow')).toBe('272')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(localStorage.getItem(storageKey)).toBe('520')
    act(() => setViewport(1280))
    expect(handle.getAttribute('aria-valuenow')).toBe('520')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(localStorage.getItem(storageKey)).toBe('504')
  } finally {
    view.unmount()
    setViewport(previousViewport)
    if (previousWidth === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, previousWidth)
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
