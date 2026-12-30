import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fixedWorkspaceWindowDescriptors } from './fixed-workspace-window-restore.js'
import { PreferencesStore } from './preferences-store.js'
import { SmartAppWindows } from './smart-app-windows.js'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.mocked(rename).mockReset()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('PreferencesStore', () => {
  test('refuses a stale pin edit and preserves concurrent unrelated preferences', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const previous = await store.read()
    const edit = {
      fixedWorkspaceTabs: [{ id: 'fixed-task', kind: 'task' }],
      startupWorkspaceTabId: 'fixed-task',
    }
    await store.update({ theme: 'dark' })
    await store.editWorkspaceTabs(previous, edit, async () => {})
    await expect(
      store.editWorkspaceTabs(
        previous,
        { fixedWorkspaceTabs: [], startupWorkspaceTabId: '' },
        async () => {}
      )
    ).rejects.toThrow('stale')
    expect(await store.read()).toMatchObject({ ...edit, theme: 'dark' })
  })
  test('returns only the pinned tabs of a closed window to the main window', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const task = { id: 'fixed-task', kind: 'task', contentRoute: '/', windowLabel: 'workspace-a' }
    const board = { id: 'fixed-board', kind: 'board', windowLabel: 'workspace-b' }
    const agent = { id: 'fixed-agent', kind: 'agent' }
    await store.update({ theme: 'dark', fixedWorkspaceTabs: [task, board, agent] })

    await expect(store.returnWindowTabs('workspace-closed')).resolves.toBeNull()
    await expect(store.returnWindowTabs('workspace-a')).resolves.toMatchObject({
      preferences: { theme: 'dark' },
      returnedApps: new Map(),
    })

    expect((await store.read()).fixedWorkspaceTabs).toEqual([
      { id: 'fixed-task', kind: 'task', contentRoute: '/' },
      board,
      agent,
    ])
    await expect(store.returnWindowTabs('workspace-a')).resolves.toBeNull()

    // A pin that read the tabs before the return must not restore the closed window.
    await store.update({ fixedWorkspaceTabs: [task, board] })
    expect((await store.read()).fixedWorkspaceTabs).toEqual([
      { id: 'fixed-task', kind: 'task', contentRoute: '/' },
      board,
    ])
  })
  test('isolates concurrent returns from other windows and existing main pins', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const pin = { id: 'main', kind: 'smart_app', installationId: 'canvas' }
    const task = { id: 'task', kind: 'task', windowLabel: 'workspace-a' }
    const app = { id: 'fixed', kind: 'smart_app', installationId: 'other' }
    await store.update({
      fixedWorkspaceTabs: [pin, task, { ...app, windowLabel: 'workspace-b' }],
    })
    const [first, second] = await Promise.all([
      store.returnWindowTabs('workspace-a'),
      store.returnWindowTabs('workspace-b'),
    ])
    expect(first?.returnedApps.size).toBe(0)
    expect([...second!.returnedApps.keys()]).toEqual(['other'])
    expect((await store.read()).fixedWorkspaceTabs).toEqual([
      pin,
      { id: 'task', kind: 'task' },
      app,
    ])

    const windows = new SmartAppWindows()
    windows.retainForLaunch(2, 'canvas')
    windows.returnPinned(2, 1, first!.returnedApps)
    windows.returnPinned(3, 1, second!.returnedApps)
    expect(windows.close(2)).toEqual(['canvas'])
    expect(windows.owners('other')).toBeUndefined()
  })
  test('protects a live return from earlier releases until its last pin leaves the main window', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const windows = new SmartAppWindows()
    const pin = { id: 'existing', kind: 'smart_app', installationId: 'canvas' }
    const main = 1
    windows.setMainReady(true)
    for (const source of [2, 3]) {
      const windowLabel = 'workspace-' + source
      const returned = { ...pin, id: 'returned' }
      const other = { ...pin, id: 'second' }
      const secondLabel = 'workspace-' + (source + 10)
      await store.update({
        fixedWorkspaceTabs: [
          pin,
          { ...returned, windowLabel },
          { ...returned, id: 'sibling', windowLabel },
          { ...other, windowLabel: secondLabel },
        ],
      })
      windows.retainForLaunch(main, 'canvas')
      windows.retainForLaunch(source, 'canvas', returned.id)
      windows.retainForLaunch(source + 10, 'canvas', other.id)
      const result = await store.returnWindowTabs(windowLabel)
      windows.returnPinned(source, main, result!.returnedApps)
      expect(windows.close(source)).toEqual([])
      const second = await store.returnWindowTabs(secondLabel)
      windows.returnPinned(source + 10, main, second!.returnedApps)
      expect(windows.close(source + 10)).toEqual([])
      // A main renderer reloading before the preference notification can
      // still have neither of the two newly returned pins in its snapshot.
      expect(windows.restore(main, [], null)).toEqual([])
      expect(windows.owners('canvas')).toEqual(new Set([main]))
      expect(windows.release(main, 'canvas')).toBe(false)
      // Either window's pin can be the last survivor of the delayed close.
      await store.update({ fixedWorkspaceTabs: [pin, source === 2 ? returned : other] })
      vi.mocked(rename).mockRejectedValueOnce(new Error('Full'))
      await expect(store.update({ fixedWorkspaceTabs: [pin] })).rejects.toThrow('Full')
      const stop = vi.fn(async () => {})
      await windows.stopUnused(['canvas'], stop, undefined, main)
      expect(stop).not.toHaveBeenCalled()
      expect(windows.owners('canvas')).toEqual(new Set([main]))
      await store.update({ fixedWorkspaceTabs: [pin] })
      expect(windows.release(main, 'canvas')).toBe(true)
    }
  })
  test.each([false, true])(
    'only transfers a restored secondary pin after a visit (%s)',
    async visited => {
      const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
      roots.push(root)
      const store = new PreferencesStore(root)
      const windows = new SmartAppWindows()
      const windowLabel = 'workspace-restored'
      await store.update({
        fixedWorkspaceTabs: [
          { id: 'task', kind: 'task', windowLabel },
          { id: 'dormant', kind: 'smart_app', installationId: 'canvas', windowLabel },
        ],
      })
      const [descriptor] = fixedWorkspaceWindowDescriptors(await store.read())
      windows.reserve(
        2,
        new URL(descriptor.route, 'https://example.test'),
        descriptor.additionalRoutes
      )
      windows.restore(2, [['canvas', ['dormant']]], null)
      windows.retainPreview(1, 'canvas', 'preview')
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(true)
      windows.retainForLaunch(2, 'canvas')
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(false)
      windows.retainForLaunch(2, 'canvas', visited ? 'dormant' : 'temporary')
      const result = await store.returnWindowTabs(windowLabel)
      windows.returnPinned(2, 1, result!.returnedApps)
      windows.close(2)
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(!visited)
      await store.update({ fixedWorkspaceTabs: [] })
      windows.release(1, 'canvas')
      expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(true)
    }
  )
  test('only hands back pins used since the last stop of the installation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const windows = new SmartAppWindows()
    for (const [cycle, resumed] of [false, true, false, true].entries()) {
      const windowLabel = 'workspace-canvas-' + cycle
      await store.update({
        fixedWorkspaceTabs: [
          { id: 'pin', kind: 'smart_app', installationId: 'canvas', windowLabel },
        ],
      })
      const [descriptor] = fixedWorkspaceWindowDescriptors(await store.read())
      windows.reserve(2, new URL(descriptor.route, 'https://example.test'))
      windows.stopOwners('canvas')
      expect(windows.confirmStop(2, 'canvas')).toBe(true)
      windows.retainPreview(4, 'canvas', 'preview')
      windows.retainForLaunch(2, 'canvas', 'temporary')
      if (resumed) windows.retainForLaunch(2, 'canvas', 'pin')
      const result = await store.returnWindowTabs(windowLabel)
      windows.returnPinned(2, 1, result!.returnedApps)
      windows.close(2)
      expect(windows.exclusivePreview(4, 'canvas', 'preview')).toBe(!resumed)
      await store.update({ fixedWorkspaceTabs: [] })
      windows.release(1, 'canvas')
      expect(windows.releasePreview(4, 'canvas', 'preview')).toBe(true)
    }
  })
  test('keeps tabs assigned to a window whose return could not be saved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const task = { id: 'fixed-task', kind: 'task', windowLabel: 'workspace-a' }
    await store.update({ fixedWorkspaceTabs: [task] })
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('Full'), { code: 'ENOSPC' }))
    await expect(store.returnWindowTabs('workspace-a')).rejects.toThrow('Full')

    // The window reopens from the unchanged tabs, and another tab is pinned in it.
    const board = { id: 'fixed-board', kind: 'board', windowLabel: 'workspace-a' }
    await store.update({ fixedWorkspaceTabs: [task, board] })
    expect((await store.read()).fixedWorkspaceTabs).toEqual([task, board])
  })
  test('finishes returning the tabs of a closed window before shutdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    await store.update({ fixedWorkspaceTabs: [{ id: 'fixed-task', windowLabel: 'workspace-a' }] })

    const returned = store.returnWindowTabs('workspace-a')
    await store.close()

    await expect(returned).resolves.toMatchObject({
      preferences: { fixedWorkspaceTabs: [{ id: 'fixed-task' }] },
    })
    expect((await new PreferencesStore(root).read()).fixedWorkspaceTabs).toEqual([
      { id: 'fixed-task' },
    ])
  })
  test('commits after brief Windows contention and preserves the last snapshot on persistent denial', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-'))
    roots.push(root)
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const store = new PreferencesStore(root)
    await store.update({ theme: 'light' })
    const denied = Object.assign(new Error('File in use'), { code: 'EPERM' })
    vi.mocked(rename).mockRejectedValueOnce(denied)
    await store.update({ theme: 'dark' })
    vi.mocked(rename).mockRejectedValue(denied)
    await expect(store.update({ theme: 'light' })).rejects.toBe(denied)
    expect(await new PreferencesStore(root).read()).toEqual({ theme: 'dark' })
    expect(await readdir(root)).toEqual(['app-preferences.json'])
  })

  test('rejects a stale window opt-in after another window saves a refusal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-consent-order-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const oldWindowRevision = 0
    await store.update({ telemetryConsentAsked: true, telemetryEnabled: false }, 0)
    await expect(
      store.update({ telemetryConsentAsked: true, telemetryEnabled: true }, oldWindowRevision)
    ).rejects.toThrow('another window')
    expect(await store.read()).toMatchObject({
      telemetryEnabled: false,
      telemetryConsentRevision: 1,
    })
    await store.update({ locale: 'zh-CN' })
    await store.update({ telemetryConsentAsked: true, telemetryEnabled: true }, 1)
    expect(await store.read()).toMatchObject({
      telemetryEnabled: true,
      telemetryConsentRevision: 2,
    })
    await store.update({ telemetryConsentAsked: true, telemetryEnabled: false }, oldWindowRevision)
    expect(await store.read()).toMatchObject({
      telemetryEnabled: false,
      telemetryConsentRevision: 3,
    })
    await expect(new PreferencesStore(root).read()).resolves.toMatchObject({
      telemetryEnabled: false,
      telemetryConsentRevision: 3,
    })
  })
  test('distinguishes unavailable preferences from fresh defaults and explicit opt-out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-availability-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const path = join(root, 'app-preferences.json')
    await expect(store.readSnapshot()).resolves.toEqual({ preferences: {}, readable: true })
    await mkdir(path)
    await expect(store.readSnapshot()).resolves.toEqual({ preferences: {}, readable: false })
    await expect(store.update({ localCodexSubscriptionEnabled: true })).rejects.toThrow()
    await rm(path, { recursive: true })
    await store.update({ localCodexSubscriptionEnabled: false })
    await expect(store.readSnapshot()).resolves.toEqual({
      preferences: { localCodexSubscriptionEnabled: false },
      readable: true,
    })
  })
  test('drains accepted writes and rejects later writers before an upgrade snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-close-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    const first = store.update({ locale: 'zh-CN' })
    const second = store.update({ theme: 'dark' })
    await store.close()
    await Promise.all([first, second])
    await expect(store.update({ theme: 'light' })).rejects.toThrow('closed')
    await expect(store.clear()).rejects.toThrow('closed')
    expect(JSON.parse(await readFile(join(root, 'app-preferences.json'), 'utf8'))).toEqual({
      locale: 'zh-CN',
      theme: 'dark',
    })
  })

  test('persists merged updates atomically', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-'))
    roots.push(root)
    const store = new PreferencesStore(root)

    await expect(store.read()).resolves.toEqual({})
    await expect(store.update({ locale: 'zh-CN' })).resolves.toEqual({
      locale: 'zh-CN',
    })
    await expect(store.update({ theme: 'dark' })).resolves.toEqual({
      locale: 'zh-CN',
      theme: 'dark',
    })

    await expect(new PreferencesStore(root).read()).resolves.toEqual({
      locale: 'zh-CN',
      theme: 'dark',
    })
    expect(await readFile(join(root, 'app-preferences.json'), 'utf8')).toContain('"theme": "dark"')
  })

  test('clears persisted application preferences', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-'))
    roots.push(root)
    const store = new PreferencesStore(root)
    await store.update({ locale: 'zh-CN', appearanceMode: 'dark' })

    await store.clear()

    await expect(new PreferencesStore(root).read()).resolves.toEqual({})
  })

  test.each(['{"locale": "zh-CN"', 'null', '[]'])(
    'preserves damaged preferences and treats consent as unknown: %s',
    async damaged => {
      const root = await mkdtemp(join(tmpdir(), 'wework-preferences-'))
      roots.push(root)
      const path = join(root, 'app-preferences.json')
      await writeFile(path, damaged)
      const store = new PreferencesStore(root)
      await expect(store.readSnapshot()).resolves.toEqual({ preferences: {}, readable: false })
      await expect(store.update({ localCodexSubscriptionEnabled: true })).rejects.toMatchObject({
        path,
        code: expect.stringMatching(/^INVALID_(JSON|DATA)$/),
      })
      expect(await readFile(path, 'utf8')).toBe(damaged)
      await expect(new PreferencesStore(root).readSnapshot()).resolves.toEqual({
        preferences: {},
        readable: false,
      })
      await writeFile(path, '{"localCodexSubscriptionEnabled":false}')
      await expect(store.readSnapshot()).resolves.toEqual({
        preferences: { localCodexSubscriptionEnabled: false },
        readable: true,
      })
    }
  )

  test('opens with defaults but refuses to overwrite an unreadable file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-preferences-'))
    roots.push(root)
    const path = join(root, 'app-preferences.json')
    await mkdir(path)
    const store = new PreferencesStore(root)

    await expect(store.read()).resolves.toEqual({})
    const error = (await store
      .update({ theme: 'dark' })
      .catch(caught => caught)) as NodeJS.ErrnoException

    expect(['EISDIR', 'EPERM', 'EACCES']).toContain(error.code)
    expect((await stat(path)).isDirectory()).toBe(true)
    expect(await readdir(root)).toEqual(['app-preferences.json'])
  })
})

test('single phrase edits preserve unrelated changes and reject stale or revoked writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-phrases-'))
  roots.push(root)
  const store = new PreferencesStore(root)
  const first = { id: 'first', title: 'One', mode: 'normal', content: 'Read' }
  const second = { ...first, id: 'second', title: 'Two' }
  const next = { ...first, content: 'Read again' }
  const verify = async () => {}
  await store.update({ quickPhrases: [first, second] })
  await store.editQuickPhrase(first.id, { previous: first, next }, verify)
  await expect(
    store.editQuickPhrase(first.id, { previous: first, next: null }, verify)
  ).rejects.toThrow('changed')
  await expect(
    store.editQuickPhrase(second.id, { previous: second, next: null }, async () => {
      throw new Error('revoked')
    })
  ).rejects.toThrow('revoked')
  expect((await store.read()).quickPhrases).toEqual([next, second])
  await store.close()
})
