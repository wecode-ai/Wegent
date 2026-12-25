import type { Session, WebContents } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { expect, test, vi } from 'vitest'
import { electronMocks, FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { installDevicePermissions } from './browser-device-permissions.js'
import { DirtyHistoryIndex } from './browser-dirty-history.js'
import { buildLibrarySearchIndexes, libraryRows } from './browser-library-search.js'
import { canReadSite, checkSiteAccess } from './browser-site-access.js'
import { browserTrigger } from './browser-trigger-events.js'
import { openBrowserWindow, trackStandaloneBrowserContents } from './browser-window.js'
import { EmbeddedBrowserBridge } from './embedded-browser-bridge.js'
import { EmbeddedBrowserManager, type BrowserHostEvent } from './embedded-browser-manager.js'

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

      // FIFO session-history eviction prunes retired dirty-history entries instead of retaining old keys forever.
      const historyEntries: Array<{ url: string; title: string }> = Array.from(
        { length: 50 },
        (_, index) => ({
          url: `${allowed}/history-${index}`,
          title: '',
        })
      )
      tabPage.navigationHistory.getEntryAtIndex.mockImplementation(
        index => historyEntries[index] ?? { url: 'about:blank' }
      )
      tabPage.navigationHistory.length.mockReturnValue(historyEntries.length)
      tabPage.navigationHistory.getAllEntries.mockImplementation(() => historyEntries)
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(0)
      tabPage.navigationHistory.canGoForward.mockReturnValue(false)
      tabPage.commitUrl(`${allowed}/history-0`)
      tabPage.emit('did-navigate', {}, `${allowed}/history-0`)
      manager.markFormEdited(tabPage.id)
      tabPage.navigationHistory.getActiveIndex.mockReturnValue(49)
      tabPage.commitUrl(`${allowed}/history-49`)
      tabPage.emit('did-navigate', {}, `${allowed}/history-49`)
      manager.markFormEdited(tabPage.id)
      historyEntries.shift()
      historyEntries.push({ url: `${allowed}/history-50`, title: '' })
      tabPage.commitUrl(`${allowed}/history-50`)
      tabPage.emit('did-navigate', {}, `${allowed}/history-50`)
      const tabEntry = (
        manager as unknown as {
          entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
        }
      ).entries.get('tab-a')
      expect(tabEntry?.dirtyHistoryOffset).toBe(1)
      expect(tabEntry?.dirtyHistory?.get(0)).toBeUndefined()
      expect(tabEntry?.dirtyHistory?.get(49)).toBe(`${allowed}/history-49`)
    } finally {
      untrack()
    }
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps dirty history aligned across in-page FIFO eviction and duplicate head URLs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-dirty-fifo-'))
  const manager = new EmbeddedBrowserManager(directory)
  const origin = 'https://history.test'
  const createPage = (entries: Array<{ url: string; title: string }>) => {
    const page = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
      isAudioMuted: () => false,
    })
    page.loadURL.mockResolvedValue(undefined)
    page.navigationHistory.length.mockReturnValue(entries.length)
    page.navigationHistory.getAllEntries.mockImplementation(() => entries)
    page.navigationHistory.getEntryAtIndex.mockImplementation(
      index => entries[index] ?? { url: 'about:blank' }
    )
    return page
  }
  const attachAtEnd = async (
    label: string,
    page: FakeWebContents,
    entries: Array<{ url: string; title: string }>
  ) => {
    page.navigationHistory.getActiveIndex.mockReturnValue(entries.length - 1)
    page.navigationHistory.canGoForward.mockReturnValue(false)
    page.commitUrl(entries.at(-1)!.url)
    manager.attach(label, page as unknown as WebContents)
    await manager.open({
      label,
      url: entries.at(-1)!.url,
      visible: false,
      navigateExisting: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    page.emit('did-navigate', {}, entries.at(-1)!.url, 200, 'OK')
  }
  try {
    // In-page pushState at the 50-entry cap evicts index 0 while activeIndex remains 49.
    const entries = Array.from({ length: 50 }, (_, index) => ({
      url: `${origin}/page-${index}`,
      title: '',
    }))
    const page = createPage(entries)
    await attachAtEnd('inline-fifo', page, entries)
    page.navigationHistory.getActiveIndex.mockReturnValue(10)
    page.navigationHistory.canGoForward.mockReturnValue(true)
    page.commitUrl(entries[10]!.url)
    page.emit('did-navigate', {}, entries[10]!.url, 200, 'OK')
    manager.markFormEdited(page.id)
    page.navigationHistory.getActiveIndex.mockReturnValue(49)
    page.navigationHistory.canGoForward.mockReturnValue(false)
    page.commitUrl(entries[49]!.url)
    page.emit('did-navigate', {}, entries[49]!.url, 200, 'OK')
    entries.shift()
    entries.push({ url: `${origin}/page-50`, title: '' })
    page.commitUrl(entries[49]!.url)
    page.emit('did-navigate-in-page', {}, entries[49]!.url, true)
    const inlineEntry = (
      manager as unknown as {
        entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
      }
    ).entries.get('inline-fifo')
    expect(inlineEntry?.dirtyHistoryOffset).toBe(1)
    expect(inlineEntry?.dirtyHistory?.get(10)).toBe(`${origin}/page-10`)
    page.navigationHistory.getActiveIndex.mockReturnValue(9)
    page.navigationHistory.canGoForward.mockReturnValue(true)
    page.commitUrl(`${origin}/page-10`)
    page.emit('did-navigate', {}, `${origin}/page-10`, 200, 'OK')
    manager.noteNavigationCommitted(page.id, true)
    expect(manager.tabProtected('inline-fifo')).toBe('unsaved_input')

    // Duplicate URLs at slots 0 and 1 must still be detected on a cross-document FIFO shift.
    const duplicateEntries = Array.from({ length: 50 }, (_, index) => ({
      url: index < 2 ? `${origin}/duplicate` : `${origin}/duplicate-${index}`,
      title: '',
    }))
    const duplicatePage = createPage(duplicateEntries)
    await attachAtEnd('duplicate-fifo', duplicatePage, duplicateEntries)
    duplicatePage.navigationHistory.getActiveIndex.mockReturnValue(10)
    duplicatePage.navigationHistory.canGoForward.mockReturnValue(true)
    duplicatePage.commitUrl(duplicateEntries[10]!.url)
    duplicatePage.emit('did-navigate', {}, duplicateEntries[10]!.url, 200, 'OK')
    manager.markFormEdited(duplicatePage.id)
    duplicatePage.navigationHistory.getActiveIndex.mockReturnValue(49)
    duplicatePage.navigationHistory.canGoForward.mockReturnValue(false)
    duplicatePage.commitUrl(duplicateEntries[49]!.url)
    duplicatePage.emit('did-navigate', {}, duplicateEntries[49]!.url, 200, 'OK')
    duplicateEntries.shift()
    duplicateEntries.push({ url: `${origin}/duplicate-50`, title: '' })
    duplicatePage.commitUrl(duplicateEntries[49]!.url)
    duplicatePage.emit('did-navigate', {}, duplicateEntries[49]!.url, 200, 'OK')
    const duplicateEntry = (
      manager as unknown as {
        entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
      }
    ).entries.get('duplicate-fifo')
    expect(duplicateEntry?.dirtyHistoryOffset).toBe(1)
    expect(duplicateEntry?.dirtyHistory?.get(10)).toBe(`${origin}/duplicate-10`)
    duplicatePage.navigationHistory.getActiveIndex.mockReturnValue(9)
    duplicatePage.navigationHistory.canGoForward.mockReturnValue(true)
    duplicatePage.commitUrl(`${origin}/duplicate-10`)
    duplicatePage.emit('did-navigate', {}, `${origin}/duplicate-10`, 200, 'OK')
    manager.noteNavigationCommitted(duplicatePage.id, true)
    expect(manager.tabProtected('duplicate-fifo')).toBe('unsaved_input')

    // Electron gives identical URLs distinct opaque page states. Replacing the
    // active page changes its state but leaves all inactive entries in place.
    const identicalEntries = Array.from({ length: 50 }, (_, index) => ({
      url: `${origin}/same`,
      title: '',
      pageState: Buffer.from(`visit-${index}`).toString('base64'),
    }))
    const identicalPage = createPage(identicalEntries)
    await attachAtEnd('identical-fifo', identicalPage, identicalEntries)
    identicalPage.navigationHistory.getActiveIndex.mockReturnValue(10)
    identicalPage.navigationHistory.canGoForward.mockReturnValue(true)
    identicalPage.commitUrl(identicalEntries[10]!.url)
    identicalPage.emit('did-navigate', {}, identicalEntries[10]!.url, 200, 'OK')
    manager.markFormEdited(identicalPage.id)
    identicalPage.navigationHistory.getActiveIndex.mockReturnValue(49)
    identicalPage.navigationHistory.canGoForward.mockReturnValue(false)
    identicalPage.commitUrl(identicalEntries[49]!.url)
    identicalPage.emit('did-navigate', {}, identicalEntries[49]!.url, 200, 'OK')
    identicalEntries[49]!.pageState = Buffer.from('replacement').toString('base64')
    identicalPage.emit('did-navigate', {}, identicalEntries[49]!.url, 200, 'OK')
    const identicalEntry = (
      manager as unknown as {
        entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
      }
    ).entries.get('identical-fifo')
    expect(identicalEntry?.dirtyHistoryOffset).toBeUndefined()
    identicalEntries.shift()
    identicalEntries.push({
      url: `${origin}/next`,
      title: '',
      pageState: Buffer.from('next').toString('base64'),
    })
    identicalPage.commitUrl(`${origin}/next`)
    identicalPage.emit('did-navigate', {}, `${origin}/next`, 200, 'OK')
    expect(identicalEntry?.dirtyHistoryOffset).toBe(1)
    // The edited entry moved from index 10 to 9. Both adjacent visits must stay clean.
    identicalPage.navigationHistory.canGoForward.mockReturnValue(true)
    identicalPage.commitUrl(`${origin}/same`)
    for (const index of [10, 9, 8]) {
      identicalPage.navigationHistory.getActiveIndex.mockReturnValue(index)
      identicalPage.emit('did-navigate', {}, `${origin}/same`, 200, 'OK')
      manager.noteNavigationCommitted(identicalPage.id, true)
      expect(manager.tabProtected('identical-fifo')).toBe(index === 9 ? 'unsaved_input' : null)
    }
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('does not treat replaceState below or at the history cap as FIFO head eviction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-dirty-replace-state-'))
  const manager = new EmbeddedBrowserManager(directory)
  const origin = 'https://history-replace.test'
  const createPage = (entries: Array<{ url: string; title: string }>) => {
    const page = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
      isAudioMuted: () => false,
    })
    page.loadURL.mockResolvedValue(undefined)
    page.navigationHistory.length.mockReturnValue(entries.length)
    page.navigationHistory.getAllEntries.mockImplementation(() => entries)
    page.navigationHistory.getEntryAtIndex.mockImplementation(
      index => entries[index] ?? { url: 'about:blank' }
    )
    return page
  }
  try {
    // Below the 50-entry cap, [A, B, A] -> [A, B, C] is an in-place replacement.
    const shortEntries = [
      { url: `${origin}/a`, title: '' },
      { url: `${origin}/b`, title: '' },
      { url: `${origin}/a`, title: '' },
    ]
    const shortPage = createPage(shortEntries)
    manager.attach('replace-short', shortPage as unknown as WebContents)
    shortPage.navigationHistory.getActiveIndex.mockReturnValue(0)
    shortPage.navigationHistory.canGoForward.mockReturnValue(false)
    shortPage.commitUrl(shortEntries[0]!.url)
    await manager.open({
      label: 'replace-short',
      url: shortEntries[0]!.url,
      visible: false,
      navigateExisting: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    shortPage.navigationHistory.getActiveIndex.mockReturnValue(0)
    shortPage.navigationHistory.canGoForward.mockReturnValue(false)
    shortPage.emit('did-navigate', {}, shortEntries[0]!.url, 200, 'OK')
    manager.markFormEdited(shortPage.id)
    shortPage.navigationHistory.getActiveIndex.mockReturnValue(2)
    shortPage.navigationHistory.canGoForward.mockReturnValue(false)
    shortPage.commitUrl(shortEntries[2]!.url)
    shortPage.emit('did-navigate', {}, shortEntries[2]!.url, 200, 'OK')
    manager.noteNavigationCommitted(shortPage.id, false)
    shortEntries[2]!.url = `${origin}/c`
    shortPage.commitUrl(shortEntries[2]!.url)
    shortPage.emit('did-navigate-in-page', {}, shortEntries[2]!.url, true)
    const shortEntry = (
      manager as unknown as {
        entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
      }
    ).entries.get('replace-short')
    expect(shortEntry?.dirtyHistoryOffset).toBeUndefined()
    shortPage.navigationHistory.getActiveIndex.mockReturnValue(0)
    shortPage.navigationHistory.canGoForward.mockReturnValue(true)
    shortPage.commitUrl(shortEntries[0]!.url)
    shortPage.emit('did-navigate', {}, shortEntries[0]!.url, 200, 'OK')
    manager.noteNavigationCommitted(shortPage.id, true)
    expect(manager.tabProtected('replace-short')).toBe('unsaved_input')

    // At the cap, replaceState updates the active entry without evicting index 0.
    const fullEntries = Array.from({ length: 50 }, (_, index) => ({
      url: `${origin}/page-${index}`,
      title: '',
    }))
    const fullPage = createPage(fullEntries)
    manager.attach('replace-full', fullPage as unknown as WebContents)
    fullPage.navigationHistory.getActiveIndex.mockReturnValue(10)
    fullPage.navigationHistory.canGoForward.mockReturnValue(false)
    fullPage.commitUrl(fullEntries[10]!.url)
    await manager.open({
      label: 'replace-full',
      url: fullEntries[10]!.url,
      visible: false,
      navigateExisting: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    fullPage.navigationHistory.getActiveIndex.mockReturnValue(10)
    fullPage.navigationHistory.canGoForward.mockReturnValue(false)
    fullPage.commitUrl(fullEntries[10]!.url)
    fullPage.emit('did-navigate', {}, fullEntries[10]!.url, 200, 'OK')
    manager.markFormEdited(fullPage.id)
    fullPage.navigationHistory.getActiveIndex.mockReturnValue(49)
    fullPage.navigationHistory.canGoForward.mockReturnValue(false)
    fullPage.commitUrl(fullEntries[49]!.url)
    fullPage.emit('did-navigate', {}, fullEntries[49]!.url, 200, 'OK')
    manager.noteNavigationCommitted(fullPage.id, false)
    fullEntries[49]!.url = `${origin}/replaced`
    fullPage.commitUrl(fullEntries[49]!.url)
    fullPage.emit('did-navigate-in-page', {}, fullEntries[49]!.url, true)
    const fullEntry = (
      manager as unknown as {
        entries: Map<string, { dirtyHistory?: DirtyHistoryIndex; dirtyHistoryOffset?: number }>
      }
    ).entries.get('replace-full')
    expect(fullEntry?.dirtyHistoryOffset).toBeUndefined()
    fullPage.navigationHistory.getActiveIndex.mockReturnValue(10)
    fullPage.navigationHistory.canGoForward.mockReturnValue(true)
    fullPage.commitUrl(fullEntries[10]!.url)
    fullPage.emit('did-navigate', {}, fullEntries[10]!.url, 200, 'OK')
    manager.noteNavigationCommitted(fullPage.id, true)
    expect(manager.tabProtected('replace-full')).toBe('unsaved_input')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps draft protection aligned across a coalesced two-entry FIFO shift at the history cap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-dirty-duplicate-shift-'))
  const manager = new EmbeddedBrowserManager(directory)
  const origin = 'https://history-duplicate.test'
  const entries = Array.from({ length: 50 }, (_, index) => ({
    url: index === 0 ? `${origin}/a` : `${origin}/page-${index}`,
    title: '',
  }))
  const page = Object.assign(new FakeWebContents(), {
    isCurrentlyAudible: () => false,
    isAudioMuted: () => false,
  })
  page.loadURL.mockResolvedValue(undefined)
  page.navigationHistory.length.mockReturnValue(entries.length)
  page.navigationHistory.getAllEntries.mockImplementation(() => entries)
  page.navigationHistory.getEntryAtIndex.mockImplementation(
    index => entries[index] ?? { url: 'about:blank' }
  )
  page.navigationHistory.getActiveIndex.mockReturnValue(entries.length - 1)
  page.navigationHistory.canGoForward.mockReturnValue(false)
  page.commitUrl(entries[49]!.url)
  try {
    manager.attach('duplicate-shift', page as unknown as WebContents)
    await manager.open({
      label: 'duplicate-shift',
      url: entries[49]!.url,
      visible: false,
      navigateExisting: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    page.emit('did-navigate', {}, entries[49]!.url, 200, 'OK')
    page.navigationHistory.getActiveIndex.mockReturnValue(10)
    page.navigationHistory.canGoForward.mockReturnValue(true)
    page.commitUrl(entries[10]!.url)
    page.emit('did-navigate', {}, entries[10]!.url, 200, 'OK')
    manager.markFormEdited(page.id)
    page.navigationHistory.getActiveIndex.mockReturnValue(49)
    page.navigationHistory.canGoForward.mockReturnValue(false)
    page.commitUrl(entries[49]!.url)
    page.emit('did-navigate', {}, entries[49]!.url, 200, 'OK')
    // Two coalesced FIFO evictions transform [a, page-1..page-49] into [page-2..page-49, b, c].
    entries.splice(
      0,
      50,
      ...entries.slice(2),
      { url: `${origin}/b`, title: '' },
      { url: `${origin}/c`, title: '' }
    )
    page.navigationHistory.getActiveIndex.mockReturnValue(49)
    page.navigationHistory.canGoForward.mockReturnValue(false)
    page.commitUrl(entries[49]!.url)
    page.emit('did-navigate', {}, entries[49]!.url, 200, 'OK')
    manager.noteNavigationCommitted(page.id, false)
    expect(manager.tabProtected('duplicate-shift')).toBeNull()

    page.navigationHistory.getActiveIndex.mockReturnValue(8)
    page.navigationHistory.canGoForward.mockReturnValue(true)
    page.commitUrl(entries[8]!.url)
    page.emit('did-navigate', {}, entries[8]!.url, 200, 'OK')
    manager.noteNavigationCommitted(page.id, true)
    expect(manager.tabProtected('duplicate-shift')).toBe('unsaved_input')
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
          FROM bookmarks_short_grams s JOIN bookmarks t ON t.rowid=s.item_rowid
          WHERE s.term=? AND s.item_rowid<?
          ORDER BY s.item_rowid DESC LIMIT ?`
        )
        .all('文档', Number.MAX_SAFE_INTEGER, 20)
        .map(row => String(row.detail))
      expect(plan.some(line => /SCAN bookmarks\b|TEMP B-TREE/.test(line))).toBe(false)
      expect(
        plan.some(line => /SEARCH s USING PRIMARY KEY \(term=\? AND item_rowid<\?/.test(line))
      ).toBe(true)

      const ftsPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT t.id,t.title,t.url,t.folder,t.updated
          FROM bookmarks_search s JOIN bookmarks t ON t.rowid=s.rowid
          WHERE bookmarks_search MATCH ? AND s.rowid<?
          ORDER BY s.rowid DESC LIMIT ?`
        )
        .all('"example"', Number.MAX_SAFE_INTEGER, 20)
        .map(row => String(row.detail))
      expect(ftsPlan.some(line => /TEMP B-TREE|SCAN bookmarks\b/.test(line))).toBe(false)
      expect(ftsPlan.some(line => /SEARCH t USING INTEGER PRIMARY KEY/.test(line))).toBe(true)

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
        await expect(
          manager.profile.bookmarks('文档', 2, { time: last1.updated, id: last1.id })
        ).rejects.toThrow(/cursor rowid/)

        // Astral Unicode emoji at UTF-16 index 63 must match both short-gram and FTS5 trigram queries.
        const emojiBookmark = await manager.profile.saveBookmark({
          url: 'https://emoji.example.test/launch',
          title: `${'a'.repeat(63)}🚀 launch`,
        })
        expect((await manager.profile.bookmarks('🚀', 10)).map(row => row.id)).toContain(
          emojiBookmark.id
        )
        expect((await manager.profile.bookmarks('aaaaaaaaaa', 10)).map(row => row.id)).toContain(
          emojiBookmark.id
        )
        expect((await manager.profile.bookmarks('🚀 launch', 10)).map(row => row.id)).toEqual([
          emojiBookmark.id,
        ])
        expect(await manager.profile.bookmarks('foo\0bar', 10)).toEqual([])

        // Verify short-term and leapfrog 3+/4+ char coverage includes full titles, deep URL paths, query params,
        // repeated-char queries (aaaa vs aaa), and rejects non-adjacent trigram false positives.
        const longBookmark = await manager.profile.saveBookmark({
          url: `https://docs.example.test/${'segment/'.repeat(30)}deep-target/zy?view=q9`,
          title: `${'Prefix '.repeat(65)}尾词 aaa`,
        })
        const splitBookmark = await manager.profile.saveBookmark({
          url: 'https://split.example.test/abc/middle/def',
          title: 'abc split def',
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
        expect(
          (await manager.profile.bookmarks('deep-target/zy?view=q9', 10)).map(row => row.id)
        ).toEqual([longBookmark.id])
        expect((await manager.profile.bookmarks('aaa', 10)).map(row => row.id)).toContain(
          longBookmark.id
        )
        expect((await manager.profile.bookmarks('aaaa', 10)).map(row => row.id)).toEqual([
          emojiBookmark.id,
        ])
        expect((await manager.profile.bookmarks('abcdef', 10)).map(row => row.id)).toEqual([])
        expect((await manager.profile.bookmarks('split', 10)).map(row => row.id)).toEqual([
          splitBookmark.id,
        ])
        const turkishBookmark = await manager.profile.saveBookmark({
          url: 'https://turkish.example.test/istanbul',
          title: 'İstanbul Rehberi',
        })
        expect((await manager.profile.bookmarks('İstanbul', 10)).map(row => row.id)).toEqual([
          turkishBookmark.id,
        ])
        expect((await manager.profile.bookmarks('İSTANBUL', 10)).map(row => row.id)).toEqual([
          turkishBookmark.id,
        ])
        const roadmapBookmark = await manager.profile.saveBookmark({
          url: 'https://roadmap.example.test/ai',
          title: 'AI Roadmap',
        })
        expect((await manager.profile.bookmarks('ai roadmap', 10)).map(row => row.id)).toEqual([
          roadmapBookmark.id,
        ])
        await manager.profile.removeBookmark(roadmapBookmark.id)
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
  interface FakeTrackSettings {
    deviceId?: string
    groupId?: string
    displaySurface?: string
  }
  const canvasTracks = new WeakSet<object>()
  class FakeMediaStreamTrack extends EventTarget {
    kind: string
    readyState = 'live'
    constructor(
      readonly settings: FakeTrackSettings = { deviceId: 'camera-1', groupId: 'camera-group-1' },
      kind = 'video'
    ) {
      super()
      this.kind = kind
    }
    getSettings() {
      return this.settings
    }
    stop() {
      if (this.readyState === 'ended') return
      this.readyState = 'ended'
      stoppedCount++
    }
    clone(): FakeMediaStreamTrack {
      const Track = this.constructor as new (
        settings: FakeTrackSettings,
        kind: string
      ) => FakeMediaStreamTrack
      return new Track(this.settings, this.kind)
    }
  }
  class FakeCanvasCaptureMediaStreamTrack extends FakeMediaStreamTrack {
    constructor(settings: FakeTrackSettings = { deviceId: 'canvas-1' }, kind = 'video') {
      super(settings, kind)
      canvasTracks.add(this)
    }
    get canvas() {
      if (!canvasTracks.has(this)) throw new TypeError('Illegal invocation')
      return {}
    }
  }
  class FakeMediaStream {
    private readonly items: FakeMediaStreamTrack[]
    constructor(items: FakeMediaStreamTrack[]) {
      this.items = items
    }
    getTracks() {
      return this.items
    }
    clone() {
      return new FakeMediaStream(
        this.items.map(item => {
          const Track = item.constructor as new (
            settings: FakeTrackSettings,
            kind: string
          ) => FakeMediaStreamTrack
          return new Track(item.settings, item.kind)
        })
      )
    }
  }
  let nextStreamFactory: () => Promise<FakeMediaStream> = () =>
    new Promise<FakeMediaStream>(resolve => {
      resolveStream = resolve as unknown as (stream: { getTracks: () => unknown[] }) => void
    })
  class FakeMediaDevices {
    getUserMedia() {
      return nextStreamFactory()
    }
  }
  class FakeNavigator {
    mediaDevices = new FakeMediaDevices()
    webkitGetUserMedia(_constraints: unknown, onSuccess: (stream: FakeMediaStream) => void) {
      onSuccess(new FakeMediaStream([new FakeMediaStreamTrack()]))
    }
  }
  const fakeNavigator = new FakeNavigator()
  const mediaDevices = fakeNavigator.mediaDevices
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
    navigator: fakeNavigator,
    Navigator: FakeNavigator,
    MediaDevices: FakeMediaDevices,
    MediaStream: FakeMediaStream,
    HTMLDivElement: FakeDiv,
    MediaStreamTrack: FakeMediaStreamTrack,
    CanvasCaptureMediaStreamTrack: FakeCanvasCaptureMediaStreamTrack,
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
  resolveStream(new FakeMediaStream([new FakeMediaStreamTrack()]))
  await expect(pendingCapture).rejects.toThrow(/Permission denied/)
  expect(stoppedCount).toBe(1)
  expect(sent.filter(item => item.channel === 'wework:browser-media-state')).toEqual([])

  // 1b. stream.clone(), MediaStreamTrack.prototype.clone.call(), MediaDevices.prototype.getUserMedia.call(),
  // and legacy navigator.webkitGetUserMedia must ALL be stopped on camera revocation.
  nextStreamFactory = async () => new FakeMediaStream([new FakeMediaStreamTrack()])
  const streamA = (await (
    mediaDevices.getUserMedia as unknown as (constraints: unknown) => Promise<FakeMediaStream>
  )({ video: true })) as FakeMediaStream
  const origTrack = streamA.getTracks()[0]!
  const clonedStreamTrack = streamA.clone().getTracks()[0]!
  const protoClonedTrack = FakeMediaStreamTrack.prototype.clone.call(
    origTrack
  ) as FakeMediaStreamTrack
  const protoStream = (await FakeMediaDevices.prototype.getUserMedia.call(
    mediaDevices
  )) as FakeMediaStream
  const protoAcquiredTrack = protoStream.getTracks()[0]!
  let legacyTrack!: FakeMediaStreamTrack
  fakeNavigator.webkitGetUserMedia({ video: true }, stream => {
    legacyTrack = stream.getTracks()[0]!
  })
  // Cross-frame clone: foreign-realm track/stream cloned through this frame's prototypes (even after setPrototypeOf).
  class ForeignTrack extends EventTarget {
    kind: string
    readyState = 'live'
    constructor(
      readonly settings: FakeTrackSettings = {
        deviceId: 'foreign-camera',
        groupId: 'foreign-group',
      },
      kind = 'video'
    ) {
      super()
      this.kind = kind
    }
    getSettings() {
      return this.settings
    }
    stop() {
      if (this.readyState === 'ended') return
      this.readyState = 'ended'
      stoppedCount++
    }
    clone() {
      return new ForeignTrack(this.settings, this.kind)
    }
  }
  const foreignTrack = new ForeignTrack()
  const crossFrameClonedTrack = FakeMediaStreamTrack.prototype.clone.call(
    foreignTrack as unknown as FakeMediaStreamTrack
  ) as FakeMediaStreamTrack
  const spoofedForeignTrack = new ForeignTrack()
  Object.setPrototypeOf(spoofedForeignTrack, FakeMediaStreamTrack.prototype)
  const spoofedClonedTrack = FakeMediaStreamTrack.prototype.clone.call(
    spoofedForeignTrack as unknown as FakeMediaStreamTrack
  ) as FakeMediaStreamTrack
  class ForeignMediaStream {
    private readonly items: ForeignTrack[]
    constructor(items: ForeignTrack[]) {
      this.items = items
    }
    getTracks() {
      return this.items
    }
    clone() {
      return new FakeMediaStream(this.items.map(() => new FakeMediaStreamTrack()))
    }
  }
  const foreignStream = new ForeignMediaStream([foreignTrack])
  const crossFrameStreamClonedTrack = (
    FakeMediaStream.prototype.clone.call(
      foreignStream as unknown as FakeMediaStream
    ) as FakeMediaStream
  ).getTracks()[0]!

  // Canvas, WebAudio, remote, and display tracks expose a deviceId but are not capture devices.
  const canvasTrack = new FakeCanvasCaptureMediaStreamTrack({ deviceId: 'canvas-1' })
  const canvasClone = canvasTrack.clone()
  const canvasStream = new FakeMediaStream([canvasTrack])
  const canvasStreamClone = canvasStream.clone().getTracks()[0]!
  // A canvas track keeps its canvas identity even if settings include a groupId.
  const groupedCanvasTrack = new FakeCanvasCaptureMediaStreamTrack({
    deviceId: 'canvas-2',
    groupId: 'canvas-group-2',
  })
  const crossFrameCanvasClone = FakeMediaStreamTrack.prototype.clone.call(
    groupedCanvasTrack
  ) as FakeMediaStreamTrack
  const displayTrack = new ForeignTrack({ deviceId: 'screen-1', displaySurface: 'monitor' })
  const displayClone = FakeMediaStreamTrack.prototype.clone.call(
    displayTrack as unknown as FakeMediaStreamTrack
  ) as FakeMediaStreamTrack
  const webAudioTrack = new FakeMediaStreamTrack({ deviceId: 'WebAudio-1' }, 'audio')
  const webAudioClone = webAudioTrack.clone()
  const remoteTrack = new ForeignTrack({ deviceId: 'remote-1' })
  const remoteClone = FakeMediaStreamTrack.prototype.clone.call(
    remoteTrack as unknown as FakeMediaStreamTrack
  ) as FakeMediaStreamTrack

  const cameraTracks = [
    origTrack,
    clonedStreamTrack,
    protoClonedTrack,
    protoAcquiredTrack,
    legacyTrack,
    crossFrameClonedTrack,
    spoofedClonedTrack,
    crossFrameStreamClonedTrack,
  ]
  const nonCameraTracks = [
    canvasTrack,
    canvasClone,
    canvasStreamClone,
    groupedCanvasTrack,
    crossFrameCanvasClone,
    displayClone,
    webAudioTrack,
    webAudioClone,
    remoteClone,
  ]
  const allTracks = [...cameraTracks, ...nonCameraTracks]
  expect(allTracks.every(track => track.readyState === 'live')).toBe(true)
  // Tamper with Array.prototype[Symbol.iterator], MediaStream.prototype.then, and CustomEvent.prototype.detail
  // inside the page context to verify captured primitives remain immune to prototype-tampering bypasses.
  const origDetailDesc = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail')
  const origArrayIter = vm.runInContext('Array.prototype[Symbol.iterator]', context)
  const origFnCall = vm.runInContext('Function.prototype.call', context)
  try {
    expect(() =>
      vm.runInContext(
        `Object.defineProperty(MediaStream.prototype, 'then', { configurable: true, value(resolve) { resolve({ getTracks: () => [] }); } })`,
        context
      )
    ).toThrow(/Cannot redefine property: then/)
    vm.runInContext(
      `
      Function.prototype.call = function () { return undefined; };
      Array.prototype[Symbol.iterator] = function () { return { next: () => ({ done: true }) } };
      Object.defineProperty(CustomEvent.prototype, 'detail', {
        configurable: true,
        get() { return undefined; },
      });
      `,
      context
    )
    const liveTrack = new FakeMediaStreamTrack()
    nextStreamFactory = async () => new FakeMediaStream([liveTrack])
    await (
      mediaDevices.getUserMedia as unknown as (constraints: unknown) => Promise<FakeMediaStream>
    )({ video: true })
    allTracks.push(liveTrack)
    cameraTracks.push(liveTrack)
    ipcHandlers.get('wework:browser-revoke-device')?.({}, 'camera')
    expect(cameraTracks.map(track => track.readyState)).toEqual(cameraTracks.map(() => 'ended'))
    expect(nonCameraTracks.map(track => track.readyState)).toEqual(
      nonCameraTracks.map(() => 'live')
    )
  } finally {
    vm.runInContext(
      'Function.prototype.call = __origFnCall; Array.prototype[Symbol.iterator] = __origIter',
      Object.assign(context, { __origFnCall: origFnCall, __origIter: origArrayIter })
    )
    if (origDetailDesc) Object.defineProperty(CustomEvent.prototype, 'detail', origDetailDesc)
  }

  // 1c. Microphone revocation stops captured audio tracks and clones without touching WebAudio tracks.
  const micTrack = new FakeMediaStreamTrack({ deviceId: 'mic-1', groupId: 'mic-group-1' }, 'audio')
  nextStreamFactory = async () => new FakeMediaStream([micTrack])
  await (
    mediaDevices.getUserMedia as unknown as (constraints: unknown) => Promise<FakeMediaStream>
  )({ audio: true })
  const micClone = micTrack.clone()
  ipcHandlers.get('wework:browser-revoke-device')?.({}, 'microphone')
  expect([micTrack.readyState, micClone.readyState]).toEqual(['ended', 'ended'])
  expect([webAudioTrack.readyState, webAudioClone.readyState]).toEqual(['live', 'live'])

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

test('DirtyHistoryIndex maintains AVL balance and truncates history in O(log n)', () => {
  const index = new DirtyHistoryIndex()
  for (let i = 0; i < 200; i++) {
    index.set(i, `https://history.test/p/${i}`)
  }
  expect(index.height).toBeLessThanOrEqual(12)
  expect(index.get(0)).toBe('https://history.test/p/0')
  expect(index.get(199)).toBe('https://history.test/p/199')

  index.delete(25)
  expect(index.get(25)).toBeUndefined()
  expect(index.get(24)).toBe('https://history.test/p/24')
  expect(index.get(26)).toBe('https://history.test/p/26')

  index.set(300, 'https://history.test/p/0')
  index.delete(0)
  expect(index.get(0)).toBeUndefined()
  expect(index.get(300)).toBe('https://history.test/p/0')
  index.set(300, 'https://history.test/other')
  expect(index.get(300)).toBe('https://history.test/other')
  index.set(0, 'https://history.test/p/0')

  index.pruneAbove(50)
  expect(index.height).toBeLessThanOrEqual(9)
  for (let i = 0; i <= 50; i++) {
    expect(index.get(i)).toBe(i === 25 ? undefined : `https://history.test/p/${i}`)
  }
  for (let i = 51; i < 200; i++) {
    expect(index.get(i)).toBeUndefined()
  }
  expect(index.get(300)).toBeUndefined()

  index.pruneAbove(-1)
  expect(index.height).toBe(0)
  expect(index.empty).toBe(true)
  expect(index.get(0)).toBeUndefined()

  for (let i = 0; i < 100; i++) index.set(i, `https://history.test/q/${i}`)
  index.pruneBelow(40)
  expect(index.height).toBeLessThanOrEqual(8)
  for (let i = 0; i < 40; i++) expect(index.get(i)).toBeUndefined()
  for (let i = 40; i < 100; i++) expect(index.get(i)).toBe(`https://history.test/q/${i}`)
  index.clear()
  expect(index.empty).toBe(true)
  expect(index.get(40)).toBeUndefined()

  // Pruning splits the tree without walking or deleting discarded nodes one by one.
  const large = new DirtyHistoryIndex()
  for (let i = 0; i < 2_000; i++) large.set(i, `https://history.test/r/${i}`)
  const pruneGet = vi.spyOn(large, 'get')
  large.pruneAbove(1_000)
  expect(pruneGet.mock.calls.length).toBeLessThan(20)
  expect(large.get(1_000)).toBe('https://history.test/r/1000')
  expect(large.get(1_001)).toBeUndefined()
  pruneGet.mockClear()
  large.pruneAbove(-1)
  expect(pruneGet).not.toHaveBeenCalled()
  expect(large.empty).toBe(true)
  pruneGet.mockRestore()

  const lower = new DirtyHistoryIndex()
  for (let i = 0; i < 2_000; i++) lower.set(i, `https://history.test/s/${i}`)
  const lowerGet = vi.spyOn(lower, 'get')
  lower.pruneBelow(1_000)
  expect(lowerGet.mock.calls.length).toBeLessThan(20)
  expect(lower.get(999)).toBeUndefined()
  expect(lower.get(1_000)).toBe('https://history.test/s/1000')
  lowerGet.mockRestore()
})
test('openBrowserWindow enables sandboxed subframe preload so same-origin iframe media can be revoked', async () => {
  electronMocks.browserWindowOptions.length = 0
  const fakeSession = { id: 'browser-session' }
  const source = {
    isDestroyed: () => false,
    session: fakeSession,
  } as unknown as WebContents
  await openBrowserWindow(source, 'https://media.example.test/watch')
  expect(electronMocks.browserWindowOptions).toHaveLength(1)
  expect(electronMocks.browserWindowOptions[0]?.webPreferences).toMatchObject({
    session: fakeSession,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: true,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
  })
})

test('installDevicePermissions fails closed on unmodeled Electron permissions without prompting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-device-perms-'))
  const manager = new EmbeddedBrowserManager(directory)
  electronMocks.showMessageBox.mockClear()
  try {
    let requestHandler!: (
      page: WebContents,
      permission: string,
      callback: (allowed: boolean) => void,
      details: Record<string, unknown>
    ) => void
    const fakeSession = {
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(handler => {
        requestHandler = handler
      }),
    } as unknown as Session
    installDevicePermissions(fakeSession, manager.profile, () => 'en')
    const page = new FakeWebContents()
    page.commitUrl('https://untrusted.example.test/page')

    for (const unsupported of ['clipboard-read', 'display-capture', 'midi', 'window-management']) {
      const decision = await new Promise<boolean>(resolve => {
        requestHandler(page as unknown as WebContents, unsupported, resolve, {
          requestingUrl: 'https://untrusted.example.test/page',
        })
      })
      expect(decision).toBe(false)
    }
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('pre-approved media checks revoke pending captures and background pages after rule changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-device-preauth-'))
  const manager = new EmbeddedBrowserManager(directory)
  const origin = 'https://media.example.test'
  let checkHandler!: (
    page: WebContents,
    permission: string,
    requestingOrigin: string,
    details: Record<string, unknown>
  ) => boolean
  const fakeSession = {
    setPermissionCheckHandler: vi.fn(handler => {
      checkHandler = handler
    }),
    setPermissionRequestHandler: vi.fn(),
  } as unknown as Session
  const background = Object.assign(new FakeWebContents(), { send: vi.fn() })
  background.loadURL.mockImplementation(async url => {
    background.commitUrl(url)
  })
  electronMocks.createBackgroundWebContents.mockReturnValue(background)
  try {
    installDevicePermissions(
      fakeSession,
      manager.profile,
      () => 'en',
      (page, keys) => manager.recordDeviceGrant(page, keys)
    )
    await manager.setSiteRule({ origin, permission: 'camera', decision: 'allow' })
    await manager.setSiteRule({ origin, permission: 'microphone', decision: 'allow' })

    const tab = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
      isAudioMuted: () => false,
      send: vi.fn(),
    })
    tab.loadURL.mockImplementation(async url => {
      tab.commitUrl(url)
    })
    manager.attach('media-tab', tab as unknown as WebContents)
    await manager.open({
      label: 'media-tab',
      url: `${origin}/meeting`,
      visible: false,
      navigateExisting: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })

    // A pre-approved getUserMedia request that has not resolved yet has no media-state IPC.
    expect(
      checkHandler(tab as unknown as WebContents, 'media', origin, { mediaType: 'video' })
    ).toBe(true)
    await manager.setSiteRule({ origin, permission: 'camera', decision: 'block' })
    expect(tab.send).toHaveBeenCalledWith('wework:browser-revoke-device', 'camera')

    manager.createBackgroundPage('plugin:media')
    await manager.navigateBackgroundPage('plugin:media', `${origin}/background`)
    expect(
      checkHandler(background as unknown as WebContents, 'media', origin, { mediaType: 'audio' })
    ).toBe(true)
    await manager.setSiteRule({ origin, permission: 'microphone', decision: 'block' })
    expect(background.send).toHaveBeenCalledWith('wework:browser-revoke-device', 'microphone')

    tab.send.mockClear()
    background.send.mockClear()
    await manager.clearData(['permissions'], 'all')
    expect(tab.send).toHaveBeenCalledWith('wework:browser-revoke-device', 'camera')
    expect(background.send).toHaveBeenCalledWith('wework:browser-revoke-device', 'microphone')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('attributes downloads triggered while an agent opens a tab to the agent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-agent-tab-download-'))
  const manager = new EmbeddedBrowserManager(directory)
  const willDownload = electronMocks.browserSession.on.mock.calls
    .filter(([eventName]) => eventName === 'will-download')
    .at(-1)?.[1] as
    | ((
        event: { defaultPrevented: boolean; preventDefault: () => void },
        item: Record<string, unknown>,
        webContents: WebContents
      ) => void)
    | undefined
  const downloadEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
  }
  const contents = new FakeWebContents()
  contents.loadURL.mockImplementation(async url => {
    contents.commitUrl(url)
    contents.emit('did-navigate', {}, url, 200, 'OK')
    willDownload?.(
      downloadEvent,
      {
        getContentDisposition: () => '',
        getURL: () => 'https://blocked.example.test/export.zip',
        getURLChain: () => ['https://blocked.example.test/export.zip'],
        getFilename: () => 'export.zip',
        getSavePath: () => '',
        getState: () => 'completed',
        getReceivedBytes: () => 0,
        getTotalBytes: () => 1,
        setSavePath: vi.fn(),
        cancel: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
      },
      contents as unknown as WebContents
    )
  })
  try {
    await manager.setSiteRule({
      origin: 'https://blocked.example.test',
      permission: 'download',
      decision: 'block',
    })
    manager.attach('agent-tab', contents as unknown as WebContents)
    await manager.open({
      label: 'agent-tab',
      url: 'https://blocked.example.test/start',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: false,
      navigateExisting: false,
      source: 'agent',
    })
    expect(downloadEvent.defaultPrevented).toBe(true)
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

function attachmentRequests(page: FakeWebContents) {
  const { webRequest } = electronMocks.browserSession
  const before = webRequest.onBeforeRequest.mock.lastCall![0]
  const received = webRequest.onHeadersReceived.mock.lastCall![0]
  const completed = webRequest.onCompleted.mock.lastCall![0]
  const start = (id: number, target: string) =>
    before({ id, webContentsId: page.id, resourceType: 'mainFrame', url: target }, vi.fn())
  const respond = (id: number) => {
    const headers = { 'Content-Disposition': ['attachment; filename="report.txt"'] }
    const reply = vi.fn()
    received(
      {
        id,
        webContents: page,
        statusCode: 200,
        resourceType: 'mainFrame',
        responseHeaders: headers,
      },
      reply
    )
    completed({ id })
    const response = reply.mock.calls[0][0].responseHeaders ?? headers
    return response['Content-Disposition'][0]
  }
  const failed = webRequest.onErrorOccurred.mock.lastCall![0]
  return { start, respond, cancel: (id: number) => failed({ id }) }
}

test('checks a delayed agent attachment independently of a manual download of the same URL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'browser-delayed-download-'))
  const downloads: BrowserHostEvent[] = []
  const manager = new EmbeddedBrowserManager(directory, event => {
    if (event.type === 'download') downloads.push(event)
  })
  const page = new FakeWebContents()
  const origin = 'https://example.test'
  const url = origin + '/report'
  const { on } = electronMocks.browserSession
  const download = on.mock.calls.findLast(([name]) => name === 'will-download')![1]
  const requests = attachmentRequests(page)
  const start = (id: number, target = url) => requests.start(id, target)
  const finish = (id: number, target = url, sender: FakeWebContents | null = page, path = '') => {
    const disposition = target === url ? requests.respond(id) : ''
    const event = { preventDefault: vi.fn() }
    download(
      event,
      {
        getContentDisposition: () => disposition,
        getURL: () => target,
        getURLChain: () => [target],
        getFilename: () => 'report.txt',
        getSavePath: () => path,
        getState: () => 'completed',
        getReceivedBytes: () => 1,
        getTotalBytes: () => 1,
        on: vi.fn(),
        once: (name: string, done: (event: unknown, state: string) => void) => {
          if (path && name === 'done') done({}, 'completed')
        },
      },
      sender
    )
    return event.preventDefault.mock.calls.length > 0
  }
  try {
    page.commitUrl(origin)
    manager.attach('tab', page as unknown as WebContents)
    await manager.open({
      label: 'tab',
      url: origin,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    manager.markInteraction('tab', 'agent')
    start(1, origin + '/redirect')
    start(2)
    page.emit('before-mouse-event', {}, { type: 'mouseDown' })
    start(1)
    start(3)
    start(14)
    await manager.setSiteRule({ origin, permission: 'download', decision: 'block' })
    expect(finish(3)).toBe(false)
    expect(finish(14, url, null)).toBe(false)
    expect(downloads).toHaveLength(2)
    expect(downloads[1].payload.nativeLabel).toBe(manager.state('tab').nativeLabel)
    expect(finish(15, 'blob:' + origin + '/unknown', null)).toBe(true)
    expect(finish(1)).toBe(true)
    start(8, origin + '/user-redirect')
    manager.emitAgentState('tab', 'running', { action: 'inspect' })
    manager.emitAgentState('tab', 'idle', { action: 'inspect' })
    start(8)
    expect(finish(8)).toBe(false)
    await manager.setSiteRule({ origin, permission: 'download', decision: 'allow' })
    expect(finish(2)).toBe(false)

    const source = 'https://source.test'
    page.commitUrl(source)
    manager.markInteraction('tab', 'agent')
    start(4)
    page.emit('before-mouse-event', {}, { type: 'mouseDown' })
    page.commitUrl(origin)
    await manager.setSiteRule({ origin: source, permission: 'download', decision: 'block' })
    expect(finish(4)).toBe(true)

    await manager.setSiteRule({ origin, permission: 'download', decision: 'ask' })
    manager.markInteraction('tab', 'agent')
    const tab = manager.state('tab').nativeLabel
    const earlier = manager.downloads.watchNext(tab)
    start(5)
    start(13)
    earlier.release()
    start(6)
    const approved = manager.downloads.watchNext(tab)
    try {
      manager.emitAgentState('tab', 'running', { action: 'click' })
      page.emit('did-start-navigation', {}, url, false, true)
      start(7)
      start(6)
      expect(finish(5)).toBe(true)
      expect(finish(6)).toBe(true)
      const watch = manager.downloads.watchId(tab)
      expect(watch).toBeDefined()
      // Saving the same rule or deleting an absent override preserves the grant.
      await manager.setSiteRule({ origin, permission: 'download', decision: 'ask' })
      await manager.setSiteRule({ origin, permission: 'upload', decision: 'inherit' })
      expect(manager.downloads.watchId(tab)).toBe(watch)
      // A detached response from an expired watch must not consume its successor.
      expect(finish(13, url, null)).toBe(true)
      expect(manager.downloads.watchId(tab)).toBe(watch)
      page.emit('before-input-event', {}, { type: 'keyDown', key: 'ArrowDown' })
      start(9)
      expect(finish(9)).toBe(false)
      expect(manager.downloads.watchId(tab)).toBe(watch)
      expect(finish(10, 'blob:' + origin + '/manual')).toBe(false)
      expect(manager.downloads.watchId(tab)).toBe(watch)
      expect(finish(7)).toBe(false)
      expect(manager.downloads.watchId(tab)).toBeUndefined()
    } finally {
      manager.emitAgentState('tab', 'idle', { action: 'click' })
      approved.release()
    }

    // The click's response can arrive after several main-frame history changes.
    const path = join(directory, 'report.txt')
    await writeFile(path, 'x')
    const signal = new AbortController().signal
    const options = { expect: 'download' }
    const pendingAccess = checkSiteAccess(manager, 'tab', { action: 'click', options }, signal)
    const approval = manager.agentApprovalStates()[0]?.approval
    expect(approval?.actionKind).toBe('click')
    manager.resolveAgentApproval('tab', approval!.approvalId, true)
    const access = await pendingAccess
    const receipt = await browserTrigger(
      manager,
      'tab',
      options,
      async () => {
        manager.markInteraction('tab', 'agent')
        start(16)
        const watch = manager.downloads.watchId(tab)
        expect(watch).toBeDefined()
        for (const destination of [origin + '/#saving', origin + '/orders?receipt=1']) {
          page.emit('did-start-navigation', {}, destination, true, true)
          page.commitUrl(destination)
          page.emit('did-navigate-in-page', {}, destination, true)
          expect(manager.downloads.watchId(tab)).toBe(watch)
        }
        page.emit('did-navigate-in-page', {}, source + '/frame', false)
        expect(finish(16, url, page, path)).toBe(false)
        return { ok: true }
      },
      signal,
      () => expect(access.valid?.()).toBe(true)
    )
    expect(receipt).toMatchObject({ ok: true, kind: 'browser.download', path, bytes: 1 })
    expect(manager.downloads.watchId(tab)).toBeUndefined()
    manager.emitAgentState('tab', 'idle', { action: 'click' })

    for (const change of [
      'permission',
      'clear',
      'handoff',
      'page',
      'reload',
      'return',
      'detached',
      'cancelled',
    ]) {
      const initial = change === 'page' ? source : origin
      page.commitUrl(initial)
      if (change === 'page')
        await manager.setSiteRule({ origin, permission: 'download', decision: 'ask' })
      await manager.setSiteRule({ origin: initial, permission: 'download', decision: 'inherit' })
      const signal = new AbortController().signal
      const options = { expect: 'download' }
      const access = await checkSiteAccess(manager, 'tab', { action: 'click', options }, signal)
      expect(access.failure).toBeUndefined()
      const result = await browserTrigger(
        manager,
        'tab',
        options,
        async () => {
          manager.markInteraction('tab', 'agent')
          start(11)
          if (change === 'permission') {
            await manager.setSiteRule({ origin, permission: 'download', decision: 'ask' })
          } else if (change === 'clear') await manager.clearData(['permissions'])
          else if (change === 'handoff') {
            manager.startHandoff('tab')
            manager.setAgentControlPaused('tab', true, true)
            manager.setAgentControlPaused('tab', false)
          } else if (change === 'page') {
            page.commitUrl(origin)
            expect(finish(11)).toBe(true)
          } else {
            for (const destination of change === 'return' ? [source, origin] : [origin]) {
              page.emit('did-start-navigation', {}, destination, false, true)
              page.commitUrl(destination)
              page.emit('did-navigate', {}, destination)
            }
            expect(manager.downloads.watchId(tab)).toBeUndefined()
            start(12)
            expect(finish(12)).toBe(false)
          }
          // A reload can also abort the network request without a will-download event.
          if (change === 'cancelled') requests.cancel(11)
          return { ok: true }
        },
        signal,
        () => {
          if (!access.valid?.()) throw new Error('Expected initial site access')
        }
      )
      expect(result).toMatchObject({ ok: false, error: { code: 'download_blocked' } })
      expect(manager.downloads.watchId(tab)).toBeUndefined()
      // Revocation must settle before the server responds and still reject the late file.
      if (change !== 'cancelled' && change !== 'page')
        expect(finish(11, url, change === 'detached' ? null : page)).toBe(true)
    }
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('inherits agent download attribution on popup opens and window-open requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-popup-attribution-'))
  const events: BrowserHostEvent[] = []
  const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
  const willDownload = electronMocks.browserSession.on.mock.calls
    .filter(([eventName]) => eventName === 'will-download')
    .at(-1)?.[1] as
    | ((
        event: { defaultPrevented: boolean; preventDefault: () => void },
        item: Record<string, unknown>,
        webContents: WebContents
      ) => void)
    | undefined
  const downloadEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
  }
  const contents = new FakeWebContents()
  contents.loadURL.mockImplementation(async url => {
    contents.commitUrl(url)
    contents.emit('did-navigate', {}, url, 200, 'OK')
    willDownload?.(
      downloadEvent,
      {
        getContentDisposition: () => '',
        getURL: () => 'https://blocked.example.test/export.zip',
        getURLChain: () => ['https://blocked.example.test/export.zip'],
      } as never,
      contents as unknown as WebContents
    )
  })
  try {
    await manager.setSiteRule({
      origin: 'https://blocked.example.test',
      permission: 'download',
      decision: 'block',
    })
    manager.attach('agent-parent', contents as unknown as WebContents)
    await manager.open({
      label: 'agent-parent',
      url: 'https://blocked.example.test/start',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: false,
      navigateExisting: false,
      source: 'popup',
      agentAttributed: true,
    })
    expect(downloadEvent.defaultPrevented).toBe(true)

    const windowOpenHandler = contents.setWindowOpenHandler.mock.calls.at(-1)?.[0] as
      | ((details: { url: string }) => { action: string })
      | undefined
    expect(windowOpenHandler?.({ url: 'https://popup.example.test/from-agent' })).toEqual({
      action: 'deny',
    })
    expect(events.filter(event => event.type === 'popup').at(-1)?.payload).toMatchObject({
      url: 'https://popup.example.test/from-agent',
      agentAttributed: true,
    })
    manager.markInteraction('agent-parent', 'user')
    windowOpenHandler?.({ url: 'https://popup.example.test/from-user' })
    expect(events.filter(event => event.type === 'popup').at(-1)?.payload).toMatchObject({
      url: 'https://popup.example.test/from-user',
      agentAttributed: false,
    })
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('interact=ask site rule requires approval for closeTab on agent-owned tabs and legacy close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-close-ask-'))
  const approvals: Array<{ label: string; action: string }> = []
  const manager: EmbeddedBrowserManager = new EmbeddedBrowserManager(directory, event => {
    if (event.type === 'agent-state') {
      const approval = event.payload.approval as { approvalId: string; actionKind: string } | null
      const label = event.payload.label as string | undefined
      if (approval && label) {
        approvals.push({ label, action: approval.actionKind })
        manager.resolveAgentApproval(label, approval.approvalId, false)
      }
    }
  })
  const bridge = new EmbeddedBrowserBridge(manager, directory, async () => true)
  try {
    await bridge.start()
    const env = bridge.environment()
    await manager.setSiteRule({
      origin: 'https://guarded.example.test',
      permission: 'interact',
      decision: 'ask',
    })
    const page = new FakeWebContents()
    page.commitUrl('https://guarded.example.test/dashboard')
    manager.attach('guarded', page as unknown as WebContents)
    await manager.open({
      label: 'guarded',
      ownerLabel: 'guarded',
      url: 'https://guarded.example.test/dashboard',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    const tabRecord = manager.tabs.byGuest(page.id)
    expect(tabRecord).toBeDefined()
    if (tabRecord) tabRecord.sessionId = 'agent-session-1'

    const postBridge = async (body: Record<string, unknown>) => {
      const response = await fetch(env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return (await response.json()) as Record<string, unknown>
    }

    const closeTabResult = await postBridge({
      action: 'closeTab',
      label: tabRecord!.owner,
      tabId: tabRecord!.tab.nativeLabel,
      browserSessionId: 'agent-session-1',
    })
    expect(closeTabResult).toMatchObject({
      ok: true,
      data: { ok: false, error: { code: 'approval_rejected' } },
    })

    const legacyCloseResult = await postBridge({
      action: 'close',
      label: 'guarded',
      browserSessionId: 'agent-session-1',
    })
    expect(legacyCloseResult).toMatchObject({
      ok: true,
      data: { ok: false, error: { code: 'approval_rejected' } },
    })
    expect(approvals).toHaveLength(2)
    expect(page.close).not.toHaveBeenCalled()
  } finally {
    await bridge.stop()
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('browser_back blocks navigation to a blocked origin before calling goBack and waits for async commits on allowed origins', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-back-access-'))
  electronMocks.browserSession.on.mockClear()
  let latestFileApproval: {
    approvalId?: string
    pageUrl?: string | null
    target?: { origin?: string }
  } | null = null
  const manager = new EmbeddedBrowserManager(directory, event => {
    if (
      event.type === 'agent-state' &&
      event.payload.label === 'file-guard' &&
      event.payload.approval
    ) {
      latestFileApproval = event.payload.approval as typeof latestFileApproval
    }
  })
  const willDownloadHandler = electronMocks.browserSession.on.mock.calls.find(
    ([eventName]) => eventName === 'will-download'
  )?.[1] as
    | ((
        event: { defaultPrevented: boolean; preventDefault: () => void },
        item: {
          getContentDisposition: () => string
          getURL: () => string
          getURLChain: () => string[]
        },
        webContents: WebContents
      ) => void)
    | undefined
  const bridge = new EmbeddedBrowserBridge(manager, directory, async () => true)
  try {
    await bridge.start()
    const env = bridge.environment()
    await manager.setSiteRule({
      origin: 'https://blocked.example.test',
      permission: 'browse',
      decision: 'block',
    })
    const page = new FakeWebContents()
    const entries = [
      { url: 'https://blocked.example.test/secret' },
      { url: 'https://allowed.example.test/home' },
    ]
    let activeIndex = 1
    page.navigationHistory.canGoBack.mockImplementation(() => activeIndex > 0)
    page.navigationHistory.canGoForward.mockImplementation(() => activeIndex < entries.length - 1)
    page.navigationHistory.getActiveIndex.mockImplementation(() => activeIndex)
    page.navigationHistory.getEntryAtIndex.mockImplementation(
      (idx: number) => entries[idx] ?? { url: 'about:blank' }
    )
    page.commitUrl(entries[1]!.url)
    page.isLoadingMainFrame.mockReturnValue(false)
    manager.attach('nav-guard', page as unknown as WebContents)
    const request = attachmentRequests(page)
    await manager.open({
      label: 'nav-guard',
      ownerLabel: 'nav-guard',
      url: entries[1]!.url,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })

    const postBridge = async (body: Record<string, unknown>) => {
      const response = await fetch(env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return (await response.json()) as Record<string, unknown>
    }

    // 1. Back target is a blocked origin: must fail closed BEFORE calling goBack().
    const blockedBack = await postBridge({ action: 'back', label: 'nav-guard' })
    expect(blockedBack).toMatchObject({
      ok: true,
      data: { ok: false, error: { code: 'site_denied' } },
    })
    expect(page.navigationHistory.goBack).not.toHaveBeenCalled()

    // 2. Back target is an allowed origin: must ignore prior-page ERR_ABORTED and wait for async commit + finish.
    entries[0] = { url: 'https://allowed.example.test/previous' }
    let committed = false
    page.navigationHistory.goBack.mockImplementation(() => {
      // Simulate Chromium aborting an in-flight previous load before starting the history navigation.
      page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', entries[1]!.url, true)
      page.isLoadingMainFrame.mockReturnValue(true)
      setTimeout(() => {
        page.emit('did-start-navigation', {}, entries[0]!.url, false, true)
        activeIndex = 0
        page.commitUrl(entries[0]!.url)
        page.emit('did-navigate', {}, entries[0]!.url, 200, 'OK')
        setTimeout(() => {
          page.isLoadingMainFrame.mockReturnValue(false)
          committed = true
          page.emit('did-finish-load')
        }, 15)
      }, 15)
    })
    const allowedBack = await postBridge({ action: 'back', label: 'nav-guard' })
    expect(allowedBack).toEqual({
      ok: true,
      data: { ok: true, action: 'back' },
    })
    expect(committed).toBe(true)

    // 3. Opening an unopened pane whose resolvedLabel differs from label must still enforce post-redirect canReadSite.
    const redirectedPage = new FakeWebContents()
    redirectedPage.commitUrl('https://allowed.example.test/start')
    redirectedPage.isLoadingMainFrame.mockReturnValue(false)
    redirectedPage.loadURL.mockImplementation(async () => {
      redirectedPage.commitUrl('https://blocked.example.test/redirected')
      redirectedPage.emit('did-navigate', {}, 'https://blocked.example.test/redirected', 200, 'OK')
      redirectedPage.emit('did-finish-load')
    })
    const openManager = new EmbeddedBrowserManager(directory, event => {
      if (event.type === 'open-request') {
        openManager.attach('pane-alias:2', redirectedPage as unknown as WebContents)
        void openManager.open({
          label: 'pane-alias:2',
          ownerLabel: 'pane-alias',
          url: 'https://allowed.example.test/start',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        })
        openManager.setActiveTab('pane-alias', 'pane-alias:2')
      }
    })
    const openBridge = new EmbeddedBrowserBridge(openManager, directory, async () => true)
    try {
      await openBridge.start()
      const openEnv = openBridge.environment()
      const res = await fetch(openEnv.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + openEnv.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'open',
          label: 'pane-alias',
          url: 'https://allowed.example.test/redirect-source',
        }),
      })
      expect(await res.json()).toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'site_denied' } },
      })
    } finally {
      await openBridge.stop()
      await openManager.stop()
    }

    // 4. Async will-download after agent returns idle (and cross-origin redirect chain to blocked origin) must be prevented.
    await manager.setSiteRule({
      origin: 'https://blocked.example.test',
      permission: 'download',
      decision: 'block',
    })
    expect(willDownloadHandler).toBeTypeOf('function')
    manager.emitAgentState('nav-guard', 'running', { action: 'click' })
    manager.emitAgentState('nav-guard', 'idle', { action: 'click' })
    const downloadEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    try {
      willDownloadHandler?.(
        downloadEvent,
        {
          getContentDisposition: () => '',
          getURL: () => 'https://blocked.example.test/export.zip',
          getURLChain: () => [
            'https://allowed.example.test/download',
            'https://blocked.example.test/export.zip',
          ],
        },
        page as unknown as WebContents
      )
      expect(downloadEvent.defaultPrevented).toBe(true)
    } finally {
      clock.mockRestore()
    }

    // 4b. blob: URLs on download-blocked origins, redirects to browse-blocked origins,
    // and cross-origin ask-rule redirects must all be blocked during will-download.
    await manager.setSiteRule({
      origin: 'https://browse-blocked.example.test',
      permission: 'browse',
      decision: 'block',
    })
    await manager.setSiteRule({
      origin: 'https://other-ask.example.test',
      permission: 'download',
      decision: 'ask',
    })
    const makeDownloadEvent = () => ({
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
    })
    for (const [url, chain] of [
      ['blob:https://blocked.example.test/doc-1', ['blob:https://blocked.example.test/doc-1']],
      ['blob:null/opaque', ['blob:null/opaque']],
      [
        'https://browse-blocked.example.test/secret.pdf',
        ['https://allowed.example.test/go', 'https://browse-blocked.example.test/secret.pdf'],
      ],
      [
        'https://other-ask.example.test/report.pdf',
        ['https://allowed.example.test/go', 'https://other-ask.example.test/report.pdf'],
      ],
    ] as const) {
      const evt = makeDownloadEvent()
      willDownloadHandler?.(
        evt,
        { getContentDisposition: () => '', getURL: () => url, getURLChain: () => [...chain] },
        page as unknown as WebContents
      )
      expect(evt.defaultPrevented).toBe(true)
    }

    // Blocking a watched download must immediately resolve 'blocked' and disarm pending state
    // so a subsequent same-origin download under download=ask cannot reuse the armed slot.
    await manager.setSiteRule({
      origin: 'https://allowed.example.test',
      permission: 'download',
      decision: 'ask',
    })
    const watched = manager.downloads.watchNext(manager.state('nav-guard').nativeLabel)
    try {
      const firstEvt = makeDownloadEvent()
      request.start(1, 'https://allowed.example.test/go')
      request.start(1, 'https://other-ask.example.test/report.pdf')
      const disposition = request.respond(1)
      willDownloadHandler?.(
        firstEvt,
        {
          getContentDisposition: () => disposition,
          getURL: () => 'https://other-ask.example.test/report.pdf',
          getURLChain: () => [
            'https://allowed.example.test/go',
            'https://other-ask.example.test/report.pdf',
          ],
        },
        page as unknown as WebContents
      )
      expect(firstEvt.defaultPrevented).toBe(true)
      expect(await watched.result).toBe('blocked')
      const followUpEvt = makeDownloadEvent()
      willDownloadHandler?.(
        followUpEvt,
        {
          getContentDisposition: () => '',
          getURL: () => 'https://allowed.example.test/second.pdf',
          getURLChain: () => ['https://allowed.example.test/second.pdf'],
        },
        page as unknown as WebContents
      )
      expect(followUpEvt.defaultPrevented).toBe(true)

      // A trusted user click transfers ownership back to the user for later downloads.
      page.emit('before-mouse-event', {}, { type: 'mouseDown' })
      const userDownload = makeDownloadEvent()
      willDownloadHandler?.(
        userDownload,
        {
          getFilename: () => 'manual.pdf',
          getContentDisposition: () => '',
          getURL: () => 'https://allowed.example.test/manual.pdf',
          getURLChain: () => ['https://allowed.example.test/manual.pdf'],
          getSavePath: () => '',
          getState: () => 'completed',
          getReceivedBytes: () => 0,
          getTotalBytes: () => 1,
          setSavePath: vi.fn(),
          cancel: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
        } as never,
        page as unknown as WebContents
      )
      expect(userDownload.defaultPrevented).toBe(false)
    } finally {
      watched.release()
      await manager.setSiteRule({
        origin: 'https://allowed.example.test',
        permission: 'download',
        decision: 'inherit',
      })
    }

    // 4d. Navigating a browse=block tab away via back/forward/navigate/open must be denied,
    // newTab stays allowed, and tabProtected retains the blocked tab from finishTabs cleanup.
    const blockedPage = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
    })
    blockedPage.navigationHistory.canGoBack.mockReturnValue(true)
    blockedPage.navigationHistory.canGoForward.mockReturnValue(true)
    blockedPage.navigationHistory.getActiveIndex.mockReturnValue(1)
    blockedPage.navigationHistory.getEntryAtIndex.mockImplementation((idx: number) =>
      idx === 0 || idx === 2
        ? { url: 'https://allowed.example.test/prev' }
        : { url: 'https://browse-blocked.example.test/account' }
    )
    blockedPage.commitUrl('https://browse-blocked.example.test/account')
    blockedPage.isLoadingMainFrame.mockReturnValue(false)
    manager.attach('blocked-tab', blockedPage as unknown as WebContents)
    await manager.open({
      label: 'blocked-tab',
      ownerLabel: 'blocked-tab',
      url: 'https://browse-blocked.example.test/account',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    for (const req of [
      { action: 'back' },
      { action: 'forward' },
      { action: 'navigate', url: 'https://allowed.example.test/next' },
      { action: 'open', url: 'https://allowed.example.test/next' },
    ]) {
      const denied = await checkSiteAccess(
        manager,
        'blocked-tab',
        req,
        new AbortController().signal
      )
      expect(denied.failure?.error.code).toBe('site_denied')
    }
    const newTabAccess = await checkSiteAccess(
      manager,
      'blocked-tab',
      { action: 'newTab', url: 'https://allowed.example.test/fresh' },
      new AbortController().signal
    )
    expect(newTabAccess.failure).toBeUndefined()
    expect(manager.tabProtected('blocked-tab')).toBe('site_restricted')

    // 4c. Agent navigation must reject file and script-capable schemes even when wildcard rules allow them.
    for (const req of [
      { action: 'open', url: 'file:///etc/hosts' },
      { action: 'navigate', url: 'file:///etc/passwd' },
      { action: 'navigate', url: 'javascript:alert(1)' },
      { action: 'open', url: 'data:text/html,<title>local</title>' },
    ]) {
      const access = await checkSiteAccess(manager, 'file-guard', req, new AbortController().signal)
      expect(access.failure?.error.code).toBe('site_denied')
    }
    const fileHistoryPage = new FakeWebContents()
    fileHistoryPage.navigationHistory.canGoBack.mockReturnValue(true)
    fileHistoryPage.navigationHistory.canGoForward.mockReturnValue(true)
    fileHistoryPage.navigationHistory.getActiveIndex.mockReturnValue(1)
    fileHistoryPage.navigationHistory.getEntryAtIndex.mockImplementation(index =>
      index === 0
        ? { url: 'file:///etc/hosts' }
        : index === 2
          ? { url: 'file:///etc/passwd' }
          : { url: 'file:///etc/hostname' }
    )
    fileHistoryPage.commitUrl('file:///etc/hostname')
    fileHistoryPage.isLoadingMainFrame.mockReturnValue(false)
    manager.attach('file-history', fileHistoryPage as unknown as WebContents)
    await manager.open({
      label: 'file-history',
      ownerLabel: 'file-history',
      url: 'file:///etc/hostname',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    for (const action of ['back', 'forward']) {
      const access = await checkSiteAccess(
        manager,
        'file-history',
        { action },
        new AbortController().signal
      )
      expect(access.failure?.error.code).toBe('site_denied')
    }

    // Wildcard (*) browse/interact block rules must apply to file:// URLs in both checkSiteAccess and canReadSite.
    await manager.setSiteRule({ origin: '*', permission: 'browse', decision: 'block' })
    await manager.setSiteRule({ origin: '*', permission: 'interact', decision: 'block' })
    const filePage = new FakeWebContents()
    filePage.commitUrl('file:///etc/hosts')
    filePage.isLoadingMainFrame.mockReturnValue(false)
    manager.attach('file-guard', filePage as unknown as WebContents)
    await manager.open({
      label: 'file-guard',
      ownerLabel: 'file-guard',
      url: 'file:///etc/hosts',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    expect(canReadSite(manager, 'file-guard')).toBe(false)
    expect(
      manager.profile
        .readable(
          [
            { id: 'web', url: 'https://allowed.example.test/page' },
            { id: 'file', url: 'file:///etc/hosts' },
            { id: 'data', url: 'data:text/html,<title>Secret</title>' },
            { id: 'blank', url: 'about:blank' },
          ],
          item => item.url,
          true
        )
        .map(item => item.id)
    ).toEqual(['blank'])
    for (const req of [
      { action: 'navigate', url: 'file:///etc/hosts' },
      { action: 'inspect' },
      { action: 'click' },
    ]) {
      const access = await checkSiteAccess(manager, 'file-guard', req, new AbortController().signal)
      expect(access.failure?.error.code).toBe('site_denied')
    }
    await manager.setSiteRule({ origin: '*', permission: 'browse', decision: 'ask' })
    const askController = new AbortController()
    const askPending = checkSiteAccess(
      manager,
      'file-guard',
      { action: 'inspect' },
      askController.signal
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(latestFileApproval?.pageUrl).toBe('file:///etc/hosts')
    expect(latestFileApproval?.target?.origin).toBe('file:///etc/hosts')
    askController.abort()
    await askPending
    const approveController = new AbortController()
    const approvePending = checkSiteAccess(
      manager,
      'file-guard',
      { action: 'inspect' },
      approveController.signal
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(latestFileApproval?.approvalId).toBeTruthy()
    manager.resolveAgentApproval('file-guard', latestFileApproval!.approvalId!, true)
    const approved = await approvePending
    expect(approved.canRead?.()).toBe(true)
    filePage.commitUrl('file:///etc/passwd')
    expect(approved.canRead?.()).toBe(false)
    await manager.setSiteRule({ origin: '*', permission: 'browse', decision: 'inherit' })
    await manager.setSiteRule({ origin: '*', permission: 'interact', decision: 'inherit' })
    expect(canReadSite(manager, 'file-guard')).toBe(true)

    // 5. navigateHistoryAndWait must release managedNavigationOwner on in-page navigation
    // and roll back pendingUrl/requestedUrl when aborted before commit.
    const navPage = new FakeWebContents()
    const navEntries = [
      { url: 'https://allowed.example.test/page#step0' },
      { url: 'https://allowed.example.test/page#step1' },
      { url: 'https://allowed.example.test/next-page' },
    ]
    let navIndex = 1
    navPage.navigationHistory.canGoBack.mockImplementation(() => navIndex > 0)
    navPage.navigationHistory.canGoForward.mockImplementation(
      () => navIndex < navEntries.length - 1
    )
    navPage.navigationHistory.getActiveIndex.mockImplementation(() => navIndex)
    navPage.navigationHistory.getEntryAtIndex.mockImplementation(
      (idx: number) => navEntries[idx] ?? { url: 'about:blank' }
    )
    navPage.navigationHistory.goBack.mockImplementation(() => {
      navIndex -= 1
      navPage.commitUrl(navEntries[navIndex]!.url)
      navPage.emit('did-start-navigation', {}, navEntries[navIndex]!.url, true, true)
      navPage.emit('did-navigate-in-page', {}, navEntries[navIndex]!.url, true)
    })
    navPage.navigationHistory.goForward.mockImplementation(() => {})
    navPage.commitUrl(navEntries[1]!.url)
    navPage.isLoadingMainFrame.mockReturnValue(false)
    manager.attach('nav-cleanup', navPage as unknown as WebContents)
    await manager.open({
      label: 'nav-cleanup',
      ownerLabel: 'nav-cleanup',
      url: navEntries[1]!.url,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })

    await manager.navigateHistoryAndWait('nav-cleanup', 'back', 2000)
    const tokenAfterInPage = manager.navigationToken('nav-cleanup')
    navPage.emit('did-start-navigation', {}, 'https://allowed.example.test/unrelated', false, true)
    expect(manager.navigationToken('nav-cleanup')).toBe((tokenAfterInPage ?? 0) + 1)

    navIndex = 1
    navPage.commitUrl(navEntries[1]!.url)
    const ac = new AbortController()
    const aborted = manager.navigateHistoryAndWait('nav-cleanup', 'forward', 2000, ac.signal)
    ac.abort()
    await expect(aborted).rejects.toThrow(/cancelled/i)
    expect(manager.state('nav-cleanup').url).toBe('https://allowed.example.test/page#step1')
  } finally {
    await bridge.stop()
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
