import { beforeEach, describe, expect, test } from 'vitest'
import { createElement } from 'react'
import { act, render, renderHook } from '@testing-library/react'
import { RoutingHarness } from './workspaceTabsTestHarness'
import { fixedWorkspaceTabPreference } from './fixedWorkspaceTabs'
import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'
import { persistWorkspaceTabs, workspaceTabRoute, createWorkspaceRouteTab } from './workspaceTabs'
import { useNamedWorkspaceTab } from './workspaceTabTitles'
import {
  releaseUnusedRuntimes,
  runHarnessAppRuntimeOperation,
} from '../harness-apps/harnessAppRuntimeOperations'
import {
  clearStagedWorkspaceTabTransfer,
  consumeWorkspaceTabTransfer,
  publishWorkspaceTabTransferState,
  stageWorkspaceTabTransfer,
} from './workspaceTabTransfer'

describe('workspace tab transfer state', () => {
  test('holds a native window cleanup batch through the close and a queued reopen', async () => {
    const ids = Array.from({ length: 64 }, (_, i) => 'view-' + i)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const order: string[] = []
    const close = releaseUnusedRuntimes(ids, async batch => {
      entered.resolve()
      expect(new Set(batch)).toEqual(new Set(ids))
      await resume.promise
      order.push('closed')
    })
    try {
      await entered.promise
      const reopen = runHarnessAppRuntimeOperation(ids[1], async () => {
        order.push('reopened')
      })
      await runHarnessAppRuntimeOperation('sibling', async () => {
        order.push('unrelated')
      })
      expect(order).toEqual(['unrelated'])
      resume.resolve()
      await Promise.all([close, reopen])
      expect(order).toEqual(['unrelated', 'closed', 'reopened'])
    } finally {
      resume.resolve()
      await close
    }
  })

  test('batches busy locks and reopens finished apps while one close is still pending', async () => {
    const ids = Array.from({ length: 64 }, (_, i) => 'canvas-' + i)
    const launched = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const opening = ids.map(id => runHarnessAppRuntimeOperation(id, () => launched.promise))
    const batches: string[][] = []
    const close = releaseUnusedRuntimes(ids, async (batch, finish) => {
      batches.push(batch)
      finish(batch.filter(id => id !== ids[0]))
      if (batch.includes(ids[0])) await resume.promise
    })
    const reopened = new Set<string>()
    const reopen = ids.map(id => runHarnessAppRuntimeOperation(id, async () => reopened.add(id)))
    try {
      launched.resolve()
      await Promise.all(reopen.slice(1))
      expect(batches).toHaveLength(1)
      expect(new Set(batches[0])).toEqual(new Set(ids))
      expect(reopened).toEqual(new Set(ids.slice(1)))
    } finally {
      resume.resolve()
      await Promise.all([...opening, close, ...reopen])
    }
    expect(reopened).toEqual(new Set(ids))
  })

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  test('keeps the live title when pin settings arrive late, but not after a cold restore', () => {
    const pinned = createWorkspaceRouteTab('auxiliary', '/app/harness-example', 'Pinned', {
      id: 'canvas',
      fixed: true,
    })
    const pin = fixedWorkspaceTabPreference(pinned)
    const original = window.location.href
    let workspace!: WorkspaceTabsContextValue
    const windowWith = (fixedTabs: (typeof pinned)[]) =>
      createElement(RoutingHarness, {
        fixedTabs,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    try {
      for (const title of ['Sketch', 'Final']) {
        const incoming = { ...pinned, title }
        const moved = {
          ...fixedWorkspaceTabPreference(incoming, pin),
          windowLabel: 'workspace-canvas',
        }
        expect(moved.title).toBe('Pinned')
        persistWorkspaceTabs('context-test', [incoming], pinned.id)
        window.history.replaceState(null, '', workspaceTabRoute(incoming))
        const detached = render(windowWith([]))
        detached.rerender(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(incoming)
        expect(fixedWorkspaceTabPreference(workspace.activeTab, moved)).toEqual(pin)
        detached.unmount()

        // On restart the host opens the configured route over the last window snapshot.
        window.history.replaceState(null, '', workspaceTabRoute(pinned))
        const restored = render(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(pinned)
        restored.unmount()
      }
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  test('keeps an active canvas when a pinned sibling returns at the same URL', () => {
    const route = '/app/harness-example'
    const current = createWorkspaceRouteTab('auxiliary', route, 'Current', { id: 'current' })
    const pinned = createWorkspaceRouteTab('auxiliary', route, 'Pinned', {
      id: 'pinned',
      fixed: true,
    })
    let workspace!: WorkspaceTabsContextValue
    const windowWith = (fixedTabs: (typeof pinned)[]) =>
      createElement(RoutingHarness, {
        restoreSessionTabs: false,
        fixedTabs,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    const original = window.location.href
    window.history.replaceState(null, '', workspaceTabRoute(current))
    const view = render(windowWith([pinned]))
    try {
      for (const title of ['Sketch', 'Final']) {
        expect(workspace.tabs).toContainEqual(pinned)
        view.rerender(windowWith([]))
        act(() => workspace.detachTab!(pinned.id))
        act(() => workspace.updateTab(current.id, { title }))
        view.rerender(windowWith([pinned]))
        expect(workspace.activeTabId).toBe(current.id)
        expect(workspace.tabs.map(workspaceTabRoute)).toEqual([
          workspaceTabRoute(pinned),
          workspaceTabRoute({ ...current, title }),
        ])
      }
    } finally {
      view.unmount()
      window.history.replaceState(null, '', original)
    }
  })

  test('renames only one canvas without republishing a large window and restores it on reload', () => {
    const tabs = Array.from({ length: 1024 }, (_, index) =>
      createWorkspaceRouteTab('auxiliary', '/app/harness-example', 'Canvas', { id: `tab-${index}` })
    )
    const last = tabs.at(-1)!
    persistWorkspaceTabs('context-test', tabs, tabs[0].id)
    const original = window.location.href
    window.history.replaceState(null, '', workspaceTabRoute(tabs[0]))
    let workspace!: WorkspaceTabsContextValue
    const mount = () =>
      render(
        createElement(RoutingHarness, {
          onContextValue: (value: WorkspaceTabsContextValue) => {
            workspace = value
          },
        })
      )
    const view = mount()
    try {
      const before = workspace
      const active = renderHook(() => useNamedWorkspaceTab(before.activeTab))
      const background = renderHook(() => useNamedWorkspaceTab(before.tabs.at(-1)!))
      for (const title of ['Draft', 'Canvas', 'Draft', 'Canvas', 'Final', 'Final']) {
        act(() => workspace.updateTab(last.id, { title }))
        expect(background.result.current.title).toBe(title)
        expect(active.result.current.title).toBe('Canvas')
        expect(workspace).toBe(before)
      }
      act(() => workspace.updateTab(tabs[0].id, { title: 'Selected' }))
      expect(active.result.current.title).toBe('Selected')
      expect(window.location.search).toContain('workspaceTabTitle=Selected')
      expect(workspace).toBe(before)
      active.unmount()
      background.unmount()
      view.unmount()
      const restored = mount()
      expect(workspace.activeTab.title).toBe('Selected')
      expect(workspace.tabs.at(-1)?.title).toBe('Final')
      act(() => workspace.selectTab(last.id))
      expect(workspace.activeTab.title).toBe('Final')
      expect(window.location.search).toContain('workspaceTabTitle=Final')
      restored.unmount()
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  test('stages the live tab draft and consumes it exactly once', () => {
    publishWorkspaceTabTransferState('task-1', {
      draftInputByScope: {
        'blank:0': '保留到新窗口的草稿',
      },
    })

    stageWorkspaceTabTransfer('task-1')

    expect(consumeWorkspaceTabTransfer('task-1')).toEqual({
      draftInputByScope: {
        'blank:0': '保留到新窗口的草稿',
      },
    })
    expect(consumeWorkspaceTabTransfer('task-1')).toBeNull()
  })

  test('clears a staged transfer when window creation fails', () => {
    publishWorkspaceTabTransferState('task-2', {
      draftInputByScope: { 'blank:0': 'temporary' },
    })
    stageWorkspaceTabTransfer('task-2')

    clearStagedWorkspaceTabTransfer('task-2')

    expect(consumeWorkspaceTabTransfer('task-2')).toBeNull()
  })

  test.each([null, [], { 'blank:0': null }, { 'blank:0': 1 }])(
    'rejects invalid draft records without applying them',
    draftInputByScope => {
      localStorage.setItem(
        'wework.workspaceTabTransfer.v1:invalid',
        JSON.stringify({ draftInputByScope })
      )
      expect(consumeWorkspaceTabTransfer('invalid')).toBeNull()
    }
  )

  test.each([null, [], { task: 'true' }, { task: 1 }])(
    'rejects invalid goal mode records without applying them',
    goalDraftActiveByScope => {
      localStorage.setItem(
        'wework.workspaceTabTransfer.v1:invalid-goal',
        JSON.stringify({ draftInputByScope: {}, goalDraftActiveByScope })
      )
      expect(consumeWorkspaceTabTransfer('invalid-goal')).toBeNull()
    }
  )
})
