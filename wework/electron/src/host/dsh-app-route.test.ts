import { describe, expect, test } from 'vitest'
import { resolveDshAppRoute } from './dsh-app-route.js'
import { fixedWorkspaceWindowDescriptors } from './fixed-workspace-window-restore.js'
import { SmartAppWindows } from './smart-app-windows.js'

describe('resolveDshAppRoute', () => {
  test.each([
    ['http://127.0.0.1:8000', 'popout'],
    ['http://127.0.0.1:8000/', '/popout'],
  ])('routes auxiliary windows through the Wework DSH app', (baseUrl, route) => {
    expect(resolveDshAppRoute(baseUrl, route).toString()).toBe(
      'http://127.0.0.1:8000/wework/app/popout'
    )
  })

  test('removes stale query and hash values from the base URL', () => {
    expect(
      resolveDshAppRoute('http://127.0.0.1:8000/?old=value#section', 'system-drag').toString()
    ).toBe('http://127.0.0.1:8000/wework/app/system-drag')
  })

  test('preserves content query and hash when routing through the Wework app', () => {
    expect(
      resolveDshAppRoute(
        'http://127.0.0.1:8000/?old=value#stale',
        '/todo?projectId=project-1&workspaceTab=board-1#activity'
      ).toString()
    ).toBe(
      'http://127.0.0.1:8000/wework/app/todo?projectId=project-1&workspaceTab=board-1#activity'
    )
  })
})

describe('Smart app window ownership', () => {
  test.each([true, false])(
    'defers cleanup through Core restart, main first %s',
    async mainFirst => {
      const windows = new SmartAppWindows()
      for (const id of [2, 4]) {
        windows.restore(id, [['pinned', ['one']]], 'one')
        windows.retainForLaunch(id, 'temporary')
        windows.beginRestore()
        expect(windows.takeUnused(windows.close(id))).toEqual([])
        if (mainFirst) windows.setMainReady(true)
        expect(windows.takeUnused([])).toEqual([])
        await expect(
          windows.finishRestore(async () => {
            throw new Error('Window restore interrupted')
          })
        ).rejects.toThrow('Window restore interrupted')
        expect(windows.takeUnused([])).toEqual([])
        const restore = async () => windows.retain(id + 1, 'pinned')
        expect(await windows.finishRestore(restore)).toBe(true)
        expect(await windows.finishRestore(restore)).toBe(false)
        if (!mainFirst) {
          expect(windows.takeUnused([])).toEqual([])
          windows.setMainReady(true)
        }
        expect(windows.takeUnused([])).toEqual(['temporary'])
        expect(windows.takeUnused([])).toEqual([])
        windows.setMainReady(false)
        windows.setMainReady(true)
        expect(windows.takeUnused([])).toEqual(['temporary'])
        expect(windows.cleaned('temporary')).toBe(true)
        windows.setMainReady(false)
        windows.setMainReady(true)
        expect(windows.takeUnused([])).toEqual([])
        expect(windows.close(id + 1)).toEqual(['pinned'])
      }
    }
  )

  test('reserves every live pinned app in a detached window before its renderer subscribes', async () => {
    const windows = new SmartAppWindows()
    const tabs = ['alpha', 'beta', 'alpha', 'stopped'].map((installationId, index) => ({
      id: 'tab-' + index,
      kind: 'smart_app',
      installationId,
      windowLabel: 'workspace-pinned',
    }))
    for (const windowId of [2, 3]) {
      windows.restore(
        windowId,
        [
          ['alpha', ['tab-0', 'tab-2']],
          ['beta', ['tab-1']],
        ],
        'tab-0'
      )
      windows.retainForLaunch(windowId, 'beta', 'tab-1')
      windows.retainForLaunch(windowId, 'temporary')
      windows.beginRestore()
      expect(windows.takeUnused(windows.close(windowId))).toEqual([])
      windows.setMainReady(true)
      await windows.finishRestore(async () => {
        const descriptors = fixedWorkspaceWindowDescriptors({ fixedWorkspaceTabs: tabs })
        expect(descriptors).toHaveLength(1)
        const [pinned] = descriptors
        windows.reserve(
          windowId + 1,
          new URL(pinned.route, 'https://example.test'),
          pinned.additionalRoutes
        )
      })
      expect(windows.takeUnused([])).toEqual(['temporary'])
      expect(windows.cleaned('temporary')).toBe(true)
      expect(windows.owners('stopped')).toBeUndefined()
      expect(
        windows.restore(
          windowId + 1,
          [
            ['alpha', ['tab-0', 'tab-2']],
            ['beta', ['tab-1']],
            ['stopped', ['tab-3']],
          ],
          'tab-0'
        )
      ).toEqual([])
      expect(windows.owners('stopped')).toBeUndefined()
    }
    expect(windows.close(4)).toEqual(['alpha', 'beta'])
  })

  test('does not restart a stopped sibling or clean up an app reclaimed during handoff', () => {
    const windows = new SmartAppWindows()
    windows.setMainReady(true)
    for (const detached of [2, 3]) {
      windows.retain(detached, 'canvas')
      windows.markStopped(detached, 'canvas')
      expect(windows.canStart(detached, 'canvas')).toBe(false)
      expect(windows.canStart(1, 'canvas')).toBe(true)
      expect(windows.canStart(detached, 'other')).toBe(true)
      expect(windows.confirmStop(detached, 'canvas')).toBe(true)
      expect(windows.canStart(detached, 'canvas')).toBe(true)
      windows.markStopped(detached, 'canvas')
      expect(windows.release(detached, 'canvas')).toBe(true)
      expect(windows.takeUnused(['canvas'])).toEqual(['canvas'])
      expect(windows.close(detached)).toEqual([])
      expect(windows.cleaningUnused('canvas')).toBe(true)
      windows.retain(1, 'canvas')
      expect(windows.cleaningUnused('canvas')).toBe(false)
      expect(windows.confirmStop(detached, 'canvas')).toBe(false)
      expect(windows.release(1, 'canvas')).toBe(true)
      expect(windows.claimCleanup('canvas')).toBe(true)
      windows.setMainReady(false)
      windows.setMainReady(true)
      expect(windows.takeUnused([])).toEqual(['canvas'])
      expect(windows.cleaned('canvas')).toBe(true)
    }
  })

  test('only a resumed pinned tab can reclaim a preview runtime after stop', () => {
    const windows = new SmartAppWindows()
    for (const owner of [1, 2]) {
      windows.retain(owner, 'canvas')
      windows.stopOwners('canvas')
      windows.retainPreview(1, 'canvas', 'preview')
      expect(windows.retainForLaunch(owner, 'canvas')).toBeNull()
      windows.abandonLaunch(owner, 'canvas')
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(true)
      expect(windows.confirmStop(owner, 'canvas')).toBe(true)
      expect(windows.retainForLaunch(owner, 'canvas')).toBe('acquired')
      windows.abandonLaunch(owner, 'canvas')
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(true)
      expect(windows.retainForLaunch(owner, 'canvas')).toBe('acquired')
      expect(windows.retainForLaunch(owner, 'canvas')).toBe('owned')
      expect(windows.confirmStop(owner, 'canvas')).toBe(false)
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(false)
      expect(windows.releasePreview(1, 'canvas', 'preview')).toBe(false)

      // A reload or close can overtake the stop notification.
      windows.stopOwners('canvas')
      expect(windows.restore(owner, [['canvas', ['selected']]], 'selected')).toEqual([])
      expect(windows.confirmStop(owner, 'canvas')).toBe(false)
      expect(windows.owners('canvas')).toEqual(new Set([owner]))
      windows.stopOwners('canvas')
      expect(windows.release(owner, 'canvas')).toBe(false)
      expect(windows.confirmStop(owner, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(true)
    }
  })

  test('keeps a shared runtime while previews or canvas tabs still own it', () => {
    const windows = new SmartAppWindows()
    for (const windowId of [1, 2]) {
      windows.retain(1, 'canvas')
      windows.retainPreview(windowId, 'canvas', 'first')
      windows.retainPreview(windowId, 'canvas', 'first')
      windows.retainPreview(windowId, 'canvas', 'second')
      expect(windows.exclusivePreview(windowId, 'canvas', 'first')).toBe(false)
      expect(windows.releasePreview(windowId, 'canvas', 'second')).toBe(false)
      expect(windows.exclusivePreview(windowId, 'canvas', 'first')).toBe(false)
      expect(windows.release(1, 'canvas')).toBe(false)
      expect(windows.exclusivePreview(windowId, 'canvas', 'first')).toBe(true)
      expect(windows.exclusivePreview(windowId, 'canvas', 'second')).toBe(false)
      expect(windows.owners('canvas')).toBeUndefined()
      expect(windows.unused('canvas')).toBe(false)
      expect(windows.releasePreview(windowId, 'canvas', 'first')).toBe(true)
      expect(windows.releasePreview(windowId, 'canvas', 'first')).toBe(false)
      windows.retainPreview(1, 'canvas', 'primary')
      windows.retainPreview(2, 'canvas', 'secondary')
      windows.retainPreview(2, 'other', 'separate')
      expect(windows.stopPreviews('canvas')).toEqual(
        new Map([
          [1, ['primary']],
          [2, ['secondary']],
        ])
      )
      expect(windows.unused('canvas')).toBe(true)
      expect(windows.releasePreview(2, 'other', 'separate')).toBe(true)
      expect(windows.stopPreviews('canvas').size).toBe(0)
      windows.retainPreview(windowId, 'canvas', 'third')
      windows.retain(1, 'canvas', 'active')
      expect(
        windows.restore(windowId, windowId === 1 ? [['canvas', ['active']]] : [], null)
      ).toEqual([])
      expect(windows.close(1)).toEqual(['canvas'])
    }
  })

  test('rejects inconsistent tab identities before changing a live window', () => {
    const windows = new SmartAppWindows()
    windows.restore(1, [['canvas', ['first', 'second']]], 'first')
    windows.retainForLaunch(1, 'canvas', 'second')
    expect(() =>
      windows.restore(
        1,
        [
          ['other', ['tab']],
          ['canvas', ['tab']],
        ],
        'tab'
      )
    ).toThrow()
    expect(() => windows.restore(1, [['other', ['tab']]], 'missing')).toThrow()
    expect(() =>
      windows.forgetTabs(1, [
        ['canvas', ['first']],
        ['other', [null]],
      ])
    ).toThrow()
    expect(windows.owners('other')).toBeUndefined()
    expect(windows.owners('canvas')).toEqual(new Set([1]))
    windows.forgetTabs(1, [['canvas', ['second']]])
    expect(windows.restore(1, [['canvas', ['first', 'second']]], null)).toEqual([])
    expect(windows.restore(1, [['canvas', ['second']]], null)).toEqual(['canvas'])
  })

  test('does not let a passive pin inherit a disappearing canvas on renderer reload', () => {
    const windows = new SmartAppWindows()
    for (const visited of [false, true, false, true]) {
      windows.retainPreview(2, 'canvas', 'preview')
      windows.retainForLaunch(1, 'canvas', 'ordinary')
      if (visited) windows.retainForLaunch(1, 'canvas', 'pinned')
      windows.restore(1, [['canvas', ['pinned']]], null)
      expect(windows.exclusivePreview(2, 'canvas', 'preview')).toBe(!visited)
      windows.close(1)
      expect(windows.releasePreview(2, 'canvas', 'preview')).toBe(true)
    }
  })

  test('releases an installation only after its last owning window closes', () => {
    const windows = new SmartAppWindows()
    const main = 1
    for (const detached of [2, 3]) {
      windows.retain(main, 'canvas')
      windows.reserve(
        detached,
        resolveDshAppRoute('https://example.test', '/app/harness-can%76as?workspaceTab=second')
      )
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(false)
      windows.retain(detached, 'canvas')
      windows.retain(detached, 'other')
      expect(windows.release(99, 'canvas')).toBe(false)
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(false)
      expect(windows.restore(detached, [['canvas', ['second']]], 'second')).toEqual(['other'])
      const returned = new Map(
        ['canvas', 'unrelated'].map(
          installationId =>
            [installationId, () => ({ installationId, isPinned: () => false })] as const
        )
      )
      windows.returnPinned(detached, main, returned)
      expect(windows.unused('unrelated')).toBe(true)
      expect(windows.close(detached)).toEqual([])
      expect(windows.release(detached, 'canvas')).toBe(false)
      expect(windows.release(main, 'canvas')).toBe(true)
      expect(windows.release(main, 'canvas')).toBe(false)
      expect(windows.unused('canvas')).toBe(true)
    }
  })
})
