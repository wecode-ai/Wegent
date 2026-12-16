import type { WebContents } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { expect, test, vi } from 'vitest'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { buildLibrarySearchIndexes, libraryRows } from './browser-library-search.js'
import { checkSiteAccess } from './browser-site-access.js'
import { trackStandaloneBrowserContents } from './browser-window.js'
import { EmbeddedBrowserManager } from './embedded-browser-manager.js'

test('a timed clear revokes only removed grants, respecting defaults, overrides and one-time access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-permissions-'))
  let cleared = 0
  const manager = new EmbeddedBrowserManager(directory, event => {
    if (event.type === 'site-rules-cleared') cleared++
  })
  const first = 'https://first.test'
  const second = 'https://second.test'
  const third = 'https://third.test'
  const hour = 3_600_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10 * hour - 1)
  const revoked: string[] = []
  try {
    await manager.setSiteRule({ origin: '*', permission: 'microphone', decision: 'block' })
    await manager.setSiteRule({ origin: first, permission: 'camera', decision: 'ask' })
    await manager.setSiteRule({ origin: second, permission: 'microphone', decision: 'allow' })
    await manager.setSiteRule({ origin: '*', permission: 'download', decision: 'ask' })
    await manager.setSiteRule({ origin: first, permission: 'download', decision: 'allow' })
    clock.mockReturnValue(10 * hour)
    await manager.setSiteRule({ origin: second, permission: 'download', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'download', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'browse', decision: 'block' })
    await manager.setSiteRule({ origin: '*', permission: 'camera', decision: 'allow' })
    await manager.setSiteRule({ origin: first, permission: 'microphone', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'microphone', decision: 'ask' })
    for (const origin of [first, second, third]) {
      const label = new URL(origin).hostname
      const page = Object.assign(new FakeWebContents(), {
        isCurrentlyAudible: () => false,
        isAudioMuted: () => false,
        send: (channel: string, device: string) => {
          if (channel === 'wework:browser-revoke-device') revoked.push(label + '/' + device)
        },
      })
      manager.attach(label, page as unknown as WebContents)
      await manager.open({
        label,
        url: origin,
        visible: false,
        navigateExisting: true,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
      })
      page.commitUrl(origin + '/meeting')
      manager.setMediaActivity(page.id, true, true)
    }

    clock.mockReturnValue(11 * hour)
    await expect(manager.clearData(['permissions', 'cookies'], 'hour')).rejects.toThrow(
      /time range/
    )
    expect(manager.profile.rule(first, 'microphone')).toBe('allow')
    expect(revoked).toEqual([])
    const hosts = new Set([first, second])
    expect(manager.profile.allowsDownloadFrom(hosts)).toBe(true)
    expect(manager.profile.allowsDownloadFrom(new Set([...hosts, third]))).toBe(false)
    await manager.clearData(['permissions'], 'hour')
    expect(cleared).toBe(1)
    expect(manager.profile.allowsDownloadFrom(hosts)).toBe(false)
    expect(manager.profile.allowsDownloadFrom(new Set([first]))).toBe(true)
    expect(revoked.sort()).toEqual([
      'first.test/microphone',
      'second.test/camera',
      'third.test/camera',
      'third.test/microphone',
    ])
    expect(manager.profile.rule(first, 'camera')).toBe('ask')
    expect(manager.profile.rule(first, 'microphone')).toBe('block')
    expect(manager.profile.rule(second, 'camera')).toBe('inherit')
    expect(manager.profile.rule(second, 'microphone')).toBe('allow')
    expect(manager.profile.rule(third, 'microphone')).toBe('block')

    const generation = manager.profile.version
    revoked.length = 0
    const clearing = manager.clearData(['downloads', 'permissions'], 'hour')
    await manager.setSiteRule({ origin: second, permission: 'upload', decision: 'block' })
    await clearing
    expect(manager.profile.rule(second, 'upload')).toBe('block')
    expect(manager.profile.version).toBe(generation + 1)
    expect(cleared).toBe(1)
    expect(revoked).toEqual([])
  } finally {
    clock.mockRestore()
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('retains wildcard rules in cache after evaluating more than 512 distinct origins', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-profile-lru-'))
  const manager = new EmbeddedBrowserManager(directory)
  try {
    await manager.setSiteRule({ origin: '*', permission: 'download', decision: 'block' })
    expect(manager.profile.rule('https://origin-0.test', 'download')).toBe('block')
    const many = Array.from({ length: 600 }, (_, i) => `https://origin-${i}.test`)
    for (const origin of many) {
      expect(manager.profile.rule(origin, 'download')).toBe('block')
    }
    expect(manager.profile.rule('https://origin-599.test', 'download')).toBe('block')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('view-source inherits site access blocks, callWebTool approval exposes submitted arguments, and revocation reaches subframes and standalone windows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-security-'))
  let latestApproval: Record<string, unknown> | null = null
  const manager = new EmbeddedBrowserManager(directory, event => {
    if (event.type === 'agent-state' && event.payload.approval) {
      latestApproval = event.payload.approval as Record<string, unknown>
    }
  })
  const sent: string[] = []
  const makeFrame = (name: string) => ({
    isDestroyed: () => false,
    send: (channel: string, device: string) => {
      if (channel === 'wework:browser-revoke-device') sent.push(`${name}/${device}`)
    },
  })
  try {
    const blocked = 'https://blocked.test'
    const allowed = 'https://allowed.test'
    await manager.setSiteRule({ origin: blocked, permission: 'browse', decision: 'block' })
    expect(
      manager.profile.readable(
        [
          { url: `view-source:${blocked}/secret` },
          { url: ` view-source:${blocked}/secret` },
          { url: `view-\tsource:${blocked}/secret` },
          { url: `blob:${blocked}/1234-5678` },
          { url: 'blob:null/opaque' },
          { url: `view-source:${allowed}/ok` },
          { url: `blob:${allowed}/ok` },
          { url: 'view-source:file:///etc/passwd' },
        ],
        item => item.url,
        true
      )
    ).toEqual([{ url: `view-source:${allowed}/ok` }, { url: `blob:${allowed}/ok` }])

    const tabPage = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
      isAudioMuted: () => false,
      mainFrame: { framesInSubtree: [makeFrame('tab-main'), makeFrame('tab-sub')] },
    })
    manager.attach('tab-a', tabPage as unknown as WebContents)
    await manager.open({
      label: 'tab-a',
      url: allowed,
      visible: false,
      navigateExisting: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    tabPage.commitUrl(`${allowed}/app`)

    const deniedViewSource = await checkSiteAccess(
      manager,
      'tab-a',
      { action: 'navigate', url: `view-source:${blocked}/secret` },
      new AbortController().signal
    )
    expect(deniedViewSource.failure?.error.code).toBe('site_denied')
    for (const bypassUrl of [
      ` view-source:${blocked}/secret`,
      `view-\tsource:${blocked}/secret`,
      `blob:${blocked}/doc-1`,
      'blob:null/opaque',
      'view-source:file:///etc/passwd',
    ]) {
      const denied = await checkSiteAccess(
        manager,
        'tab-a',
        { action: 'navigate', url: bypassUrl },
        new AbortController().signal
      )
      expect(denied.failure?.error.code).toBe('site_denied')
    }

    // Oversized callWebTool arguments fail closed before approval so no hidden payload can slip past review.
    const oversizedTool = await checkSiteAccess(
      manager,
      'tab-a',
      {
        action: 'callWebTool',
        options: { name: 'submit_order', arguments: { padding: 'x'.repeat(4001) } },
      },
      new AbortController().signal
    )
    expect(oversizedTool.failure?.error.code).toBe('invalid_arguments')

    // Verify callWebTool approval includes serialized submitted arguments.
    const approvalController = new AbortController()
    const pendingTool = checkSiteAccess(
      manager,
      'tab-a',
      {
        action: 'callWebTool',
        options: { name: 'submit_order', arguments: { amount: 42, currency: 'USD' } },
      },
      approvalController.signal
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(latestApproval?.target).toMatchObject({
      name: 'submit_order',
      arguments: '{"amount":42,"currency":"USD"}',
    })
    approvalController.abort()
    await pendingTool

    // Subframe capture in a tab and capture in a standalone browser window are both revoked.
    await manager.setSiteRule({ origin: allowed, permission: 'camera', decision: 'allow' })
    await manager.setSiteRule({ origin: allowed, permission: 'microphone', decision: 'allow' })
    // Spurious idle pagehide IPC on a frame without prior capture must not mutate entry media state.
    manager.setMediaActivity(tabPage.id, false, false, 999)
    expect(manager.state('tab-a').media).toBeUndefined()
    manager.setMediaActivity(tabPage.id, true, false, 7)

    const standalone = Object.assign(new FakeWebContents(), {
      mainFrame: { framesInSubtree: [makeFrame('win-main'), makeFrame('win-sub')] },
    })
    standalone.commitUrl(`${allowed}/popup`)
    const untrack = trackStandaloneBrowserContents(standalone as unknown as WebContents)
    try {
      manager.setMediaActivity(standalone.id, true, true, 3)
      await manager.setSiteRule({ origin: allowed, permission: 'camera', decision: 'block' })
      expect(sent.sort()).toEqual([
        'tab-main/camera',
        'tab-sub/camera',
        'win-main/camera',
        'win-sub/camera',
      ])
      sent.length = 0
      manager.setMediaActivity(tabPage.id, false, false, 7)
      manager.setMediaActivity(standalone.id, false, true, 3)
      await manager.clearData(['permissions'], 'all')
      expect(sent.sort()).toEqual(['win-main/microphone', 'win-sub/microphone'])

      // Authoritative main-process device grants and media suspend protection survive non-committing
      // navigations (e.g., 204 or aborted loads) and clear only on committed did-navigate.
      sent.length = 0
      await manager.setSiteRule({ origin: allowed, permission: 'camera', decision: 'allow' })
      manager.recordDeviceGrant(tabPage as unknown as WebContents, ['camera'])
      manager.setMediaActivity(tabPage.id, true, false, 7)
      tabPage.emit('did-start-navigation', {}, 'https://other.test/204', false, true)
      expect(manager.tabProtected('tab-a')).toBe('media')
      manager.setMediaActivity(tabPage.id, false, false, 7)
      await manager.setSiteRule({ origin: allowed, permission: 'camera', decision: 'block' })
      expect(sent.sort()).toEqual(['tab-main/camera', 'tab-sub/camera'])
      // Re-activate media and confirm committed did-navigate clears active media protection.
      manager.setMediaActivity(tabPage.id, true, false, 7)
      expect(manager.tabProtected('tab-a')).toBe('media')
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(0)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/form-a`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-a`)
      expect(manager.tabProtected('tab-a')).toBeNull()

      // History-indexed unsaved form protection survives Back/Forward (both Blink FormController
      // and early BFCache pageshow), clears on same-index Reload, purges on fresh same-URL reopen,
      // and prunes truncated forward state via the O(log k) max-heap.
      manager.markFormEdited(tabPage.id)
      expect(manager.tabProtected('tab-a')).toBe('unsaved_input')

      tabPage.navigationHistory.getActiveIndex.mockReturnValue(1)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/page-b`)
      tabPage.emit('did-navigate', {}, `${allowed}/page-b`)
      manager.noteNavigationCommitted(tabPage.id, false)
      expect(manager.tabProtected('tab-a')).toBeNull()

      // Early BFCache pageshow arriving before did-navigate on Back must preserve unsaved_input.
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(0)
      tabPage.navigationHistory.canGoForward.mockReturnValue(true)
      tabPage.commitUrl(`${allowed}/form-a`)
      manager.markFormEdited(tabPage.id)
      tabPage.emit('did-navigate', {}, `${allowed}/form-a`)
      expect(manager.tabProtected('tab-a')).toBe('unsaved_input')

      // Forward then non-BFCache Back restores unsaved_input via navigation-committed(backForward=true).
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(1)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/page-b`)
      tabPage.emit('did-navigate', {}, `${allowed}/page-b`)
      manager.noteNavigationCommitted(tabPage.id, false)
      expect(manager.tabProtected('tab-a')).toBeNull()
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(0)
      tabPage.navigationHistory.canGoForward.mockReturnValue(true)
      tabPage.commitUrl(`${allowed}/form-a`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-a`)
      expect(manager.tabProtected('tab-a')).toBeNull()
      manager.noteNavigationCommitted(tabPage.id, true)
      expect(manager.tabProtected('tab-a')).toBe('unsaved_input')

      // Same-index Reload clears unsaved_input protection.
      tabPage.emit('did-navigate', {}, `${allowed}/form-a`)
      manager.noteNavigationCommitted(tabPage.id, false)
      expect(manager.tabProtected('tab-a')).toBeNull()

      // Reopening the exact same URL as a fresh navigation must NOT inherit the old page's dirty flag.
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(1)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/form-b`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-b`)
      manager.noteNavigationCommitted(tabPage.id, false)
      manager.markFormEdited(tabPage.id)
      expect(manager.tabProtected('tab-a')).toBe('unsaved_input')
      // Back to index 0, then fresh navigate (NOT Forward) to the exact same URL at index 1.
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(0)
      tabPage.navigationHistory.canGoForward.mockReturnValue(true)
      tabPage.commitUrl(`${allowed}/form-a`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-a`)
      manager.noteNavigationCommitted(tabPage.id, true)
      expect(manager.tabProtected('tab-a')).toBeNull()
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(1)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/form-b`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-b`)
      manager.noteNavigationCommitted(tabPage.id, false)
      expect(manager.tabProtected('tab-a')).toBeNull()
      // Leaving index 1 and coming Back must still remain clean because the stale dirty entry was purged.
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(2)
      tabPage.commitUrl(`${allowed}/page-c`)
      tabPage.emit('did-navigate', {}, `${allowed}/page-c`)
      manager.noteNavigationCommitted(tabPage.id, false)
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(1)
      tabPage.navigationHistory.canGoForward.mockReturnValue(true)
      tabPage.commitUrl(`${allowed}/form-b`)
      tabPage.emit('did-navigate', {}, `${allowed}/form-b`)
      manager.noteNavigationCommitted(tabPage.id, true)
      expect(manager.tabProtected('tab-a')).toBeNull()
    } finally {
      untrack()
    }
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('short-keyword bookmark search uses the short-term B-tree index without scanning bookmarks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-short-search-'))
  const manager = new EmbeddedBrowserManager(directory)
  try {
    const first = await manager.profile.saveBookmark({
      url: 'https://docs.example.test/ai',
      title: '团队文档 AI 指南',
      folder: '研发',
    })
    await manager.profile.saveBookmark({
      url: 'https://news.example.test/morning',
      title: 'Morning notes',
      folder: 'Reading',
    })
    const db = new DatabaseSync(join(directory, 'browser-profile.sqlite'))
    try {
      buildLibrarySearchIndexes(db, 'bookmarks')
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT t.id,t.title,t.url,t.folder,t.updated
          FROM bookmarks_short_terms s JOIN bookmarks t ON t.rowid=s.item_rowid
          WHERE s.term=? AND (s.sort_time,s.item_rowid)<(?,?)
          ORDER BY s.sort_time DESC,s.item_rowid DESC LIMIT ?`
        )
        .all('文档', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 20)
        .map(row => String(row.detail))
      expect(plan.some(line => /SCAN bookmarks\b/.test(line))).toBe(false)
      expect(
        plan.some(line =>
          /SEARCH s USING PRIMARY KEY \(term=\? AND \(sort_time,item_rowid\)</.test(line)
        )
      ).toBe(true)

      const zhMatches = await libraryRows<{ id: string; updated: number }>(
        db,
        'bookmarks',
        'id,title,url,folder,updated',
        '文档',
        20
      )
      expect(zhMatches.map(row => row.id)).toEqual([first.id])
      const aiMatches = await libraryRows<{ id: string }>(
        db,
        'bookmarks',
        'id,title,url,folder,updated',
        'AI',
        20
      )
      expect(aiMatches.map(row => row.id)).toEqual([first.id])

      // Verify keyset pagination across tied timestamps returns every item without skips or duplicates.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
      try {
        const tiedA = await manager.profile.saveBookmark({
          url: 'https://tied.example.test/a',
          title: '文档 A',
        })
        const tiedB = await manager.profile.saveBookmark({
          url: 'https://tied.example.test/b',
          title: '文档 B',
        })
        const tiedC = await manager.profile.saveBookmark({
          url: 'https://tied.example.test/c',
          title: '文档 C',
        })
        const page1 = await manager.profile.bookmarks('文档', 2)
        const last1 = page1.at(-1)!
        // Deleting the last item of page 1 must not skip remaining tied-timestamp items on page 2.
        await manager.profile.removeBookmark(last1.id)
        const page2 = await manager.profile.bookmarks('文档', 2, {
          time: last1.updated,
          id: last1.id,
          rowid: last1.rowid,
        })
        const seen = [...page1, ...page2].map(row => row.id)
        expect(new Set(seen)).toEqual(new Set([first.id, tiedA.id, tiedB.id, tiedC.id]))
        expect(seen).toHaveLength(4)

        // Verify short-term coverage includes full titles (up to 512 chars), deep URL paths (>192 chars), and query params.
        const longBookmark = await manager.profile.saveBookmark({
          url: `https://docs.example.test/${'segment/'.repeat(30)}deep-target/zy?view=q9`,
          title: `${'Prefix '.repeat(65)}尾词`,
        })
        expect((await manager.profile.bookmarks('尾词', 10)).map(row => row.id)).toContain(
          longBookmark.id
        )
        expect((await manager.profile.bookmarks('zy', 10)).map(row => row.id)).toContain(
          longBookmark.id
        )
        expect((await manager.profile.bookmarks('q9', 10)).map(row => row.id)).toContain(
          longBookmark.id
        )
      } finally {
        clock.mockRestore()
      }
    } finally {
      db.close()
    }
    await manager.profile.removeBookmark(first.id)
    const afterRemove = await manager.profile.bookmarks('AI', 20)
    expect(afterRemove).toEqual([])
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('browser-media-preload revokes in-flight getUserMedia tracks, monitors srcdoc iframes, and restores BFCache dirty state', async () => {
  const preloadPath = fileURLToPath(new URL('../browser-media-preload.cts', import.meta.url))
  const source = await readFile(preloadPath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const sent: Array<{ channel: string; payload: unknown }> = []
  const ipcHandlers = new Map<string, (...args: unknown[]) => void>()
  const docTarget = new EventTarget()
  const winTarget = new EventTarget()
  let stoppedCount = 0
  let resolveStream!: (stream: { getTracks: () => unknown[] }) => void
  class FakeMediaStreamTrack extends EventTarget {
    kind = 'video'
    readyState = 'live'
    stop() {
      this.readyState = 'ended'
      stoppedCount++
    }
    clone() {
      return new FakeMediaStreamTrack()
    }
  }
  const mediaDevices = {
    getUserMedia: () =>
      new Promise<{ getTracks: () => unknown[] }>(resolve => {
        resolveStream = resolve
      }),
  }
  class FakeDiv {}
  const fakeWindow = Object.assign(winTarget, {
    origin: 'https://allowed.test',
    location: { origin: 'null' },
    top: { origin: 'https://allowed.test' },
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    addEventListener: winTarget.addEventListener.bind(winTarget),
  })
  const sandbox = {
    require: (id: string) => {
      if (id !== 'electron') throw new Error(`Unexpected require: ${id}`)
      return {
        ipcRenderer: {
          send: (channel: string, payload?: unknown) => sent.push({ channel, payload }),
          on: (channel: string, handler: (...args: unknown[]) => void) =>
            ipcHandlers.set(channel, handler),
        },
        contextBridge: {
          executeInMainWorld: ({
            func,
            args = [],
          }: {
            func: (...a: unknown[]) => void
            args?: unknown[]
          }) => {
            const wrapped = vm.runInContext(`(${func.toString()})`, context) as (
              ...a: unknown[]
            ) => void
            wrapped(...args)
          },
        },
      }
    },
    window: fakeWindow,
    document: docTarget,
    navigator: { mediaDevices },
    HTMLDivElement: FakeDiv,
    MediaStreamTrack: FakeMediaStreamTrack,
    EventTarget,
    CustomEvent,
    DOMException,
    performance: {
      getEntriesByType: (type: string) => (type === 'navigation' ? [{ type: 'back_forward' }] : []),
    },
    crypto: globalThis.crypto,
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(outputText, context)

  // 0. Subframe preload must NOT emit top-frame navigation-committed.
  expect(sent.filter(item => item.channel === 'wework:browser-navigation-committed')).toEqual([])

  // 1. In-flight getUserMedia revoked before stream resolution must stop the track and reject.
  const pendingCapture = (
    mediaDevices.getUserMedia as unknown as (constraints: unknown) => Promise<unknown>
  )({ video: true })
  ipcHandlers.get('wework:browser-revoke-device')?.({}, 'camera')
  resolveStream({ getTracks: () => [new FakeMediaStreamTrack()] })
  await expect(pendingCapture).rejects.toThrow(/Permission denied/)
  expect(stoppedCount).toBe(1)
  expect(sent.filter(item => item.channel === 'wework:browser-media-state')).toEqual([])

  // 2. Trusted form edit followed by BFCache pageshow(persisted=true) must re-emit dirty state.
  const trustedInput = new Event('input')
  Object.defineProperty(trustedInput, 'isTrusted', { value: true })
  docTarget.dispatchEvent(trustedInput)
  expect(sent.filter(item => item.channel === 'wework:browser-form-edited')).toHaveLength(1)
  const persistedShow = Object.assign(new Event('pageshow'), { persisted: true })
  winTarget.dispatchEvent(persistedShow)
  expect(sent.filter(item => item.channel === 'wework:browser-form-edited')).toHaveLength(2)

  // 3. Top-frame preload emits navigation-committed with backForward=true on back_forward navigations.
  const topSent: Array<{ channel: string; payload: unknown }> = []
  const topWindow = Object.assign(new EventTarget(), {
    origin: 'https://allowed.test',
    location: { origin: 'https://allowed.test' },
  })
  Object.defineProperty(topWindow, 'top', { value: topWindow })
  const topContext = vm.createContext({
    require: () => ({
      ipcRenderer: {
        send: (channel: string, payload?: unknown) => topSent.push({ channel, payload }),
        on: () => {},
      },
      contextBridge: { executeInMainWorld: () => {} },
    }),
    window: topWindow,
    document: new EventTarget(),
    navigator: {},
    HTMLDivElement: FakeDiv,
    EventTarget,
    performance: {
      getEntriesByType: (type: string) => (type === 'navigation' ? [{ type: 'back_forward' }] : []),
    },
  })
  vm.runInContext(outputText, topContext)
  expect(topSent).toEqual([
    { channel: 'wework:browser-navigation-committed', payload: { backForward: true } },
  ])
})
