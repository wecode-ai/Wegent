import { mkdtemp, rm } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { WebContents } from 'electron'
import { expect, test, vi } from 'vitest'
import { browserTrigger } from './browser-trigger-events.js'
import { noteNativeDialogOpening, watchNativeDialog } from './browser-debugger-command.js'
import { BrowserWebTools } from './browser-web-tools.js'
import { accessibilityTree } from './browser-diagnostics.js'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import { BrowserTabLifecycle, lowMemory } from './browser-tab-lifecycle.js'
import { prepareDraftImage, takeDraftImage } from './browser-draft-image.js'
import { reviewManifest } from './browser-extensions.js'
import { consumePress, dispatchPress } from './browser-pointer.js'
import { BrowserDeviceMetricsController } from './browser-device-metrics.js'
import { checkSiteAccess } from './browser-site-access.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'
import { prepareSubtitles, SUBTITLE_MAX_BYTES } from './browser-subtitles.js'
import { resolveOwner, routeLabel, tabActions } from './browser-tab-actions.js'
import { BrowserTabDirectory, tabDocumentId, type BrowserTab } from './browser-tab-directory.js'
import { BrowserOpenTargets } from './browser-open-targets.js'

test('prefers the task pane over unrelated focus and releases hidden and replaced owners', () => {
  const targets = new BrowserOpenTargets()
  const main = {
    baseLabel: 'workspace-browser-a',
    surfaceId: 'main-task',
    visible: true,
    active: true,
  }
  const second = { ...main, surfaceId: 'detached-task', baseLabel: 'workspace-browser-b' }
  targets.update('main', 'first', main)
  targets.update('workspace-2', 'second', second)
  expect(targets.resolve(second.baseLabel, 'main')?.surfaceId).toBe(second.surfaceId)
  expect(targets.resolve('workspace-browser', 'main')?.surfaceId).toBe(main.surfaceId)
  expect(targets.resolve('workspace-browser-new', 'workspace-2')?.surfaceId).toBe(main.surfaceId)
  targets.focusedWindow = 'workspace-2'
  targets.update('workspace-2', 'split', { ...second, baseLabel: main.baseLabel, active: false })
  const split = targets.resolve(main.baseLabel)
  expect(split?.surfaceId).toBe(second.surfaceId)
  targets.update('workspace-2', 'second', { ...second, active: false, visible: false })
  expect(targets.resolve(second.baseLabel, 'main')?.surfaceId).toBe(second.surfaceId)
  targets.update('main', 'first', { ...main, baseLabel: second.baseLabel })
  expect(targets.resolve(second.baseLabel, 'workspace-2')?.surfaceId).toBe(main.surfaceId)
  targets.update('main', 'replacement', { ...main, surfaceId: 'replacement' })
  targets.update('main', 'first', null)
  expect(targets.resolve('workspace-browser', 'main')?.surfaceId).toBe('replacement')
  expect(split?.surface.isClosed()).toBe(false)
  targets.clearWindow('workspace-2')
  expect(split?.surface.isClosed()).toBe(true)
  expect(targets.resolve(main.baseLabel)?.surfaceId).toBe('replacement')
  targets.clearWindow('main')
  targets.update('popout-window', 'popout', main)
  expect(targets.resolve(second.baseLabel, 'popout-window')).toBeUndefined()
  expect(targets.resolve(main.baseLabel, 'popout-window')?.surfaceId).toBe(main.surfaceId)
})

test('only the last pane on a workbench surface cancels its pending opens', () => {
  const targets = new BrowserOpenTargets()
  const task = { baseLabel: 'workspace-browser-a', surfaceId: 'task', active: true, visible: true }
  targets.update('main', 'first', task)
  targets.update('main', 'split', { ...task, active: false, baseLabel: 'workspace-browser-b' })
  targets.update('main', 'other', { ...task, surfaceId: 'other', active: false, visible: false })
  const pending = targets.resolve(task.baseLabel)!.surface
  targets.update('main', 'first', { ...task, active: false, visible: false })
  targets.update('main', 'first', null)
  expect(pending.isClosed()).toBe(false)
  targets.update('main', 'split', null)
  expect(pending.isClosed()).toBe(true)
  expect(targets.resolve(task.baseLabel)?.surfaceId).toBe('other')
})

test('a reloaded window can reclaim tasks before its old registrations finish releasing', async () => {
  const targets = new BrowserOpenTargets()
  const task = {
    baseLabel: 'workspace-browser-last',
    surfaceId: 'old',
    active: false,
    visible: false,
  }
  for (let i = 0; i < 300; i++) {
    targets.update('main', String(i), { ...task, baseLabel: 'workspace-browser-' + i })
  }
  targets.update('main', 'last', task)
  targets.clearWindow('main')
  expect(targets.resolve(task.baseLabel)).toBeUndefined()
  targets.update('main', 'active', {
    ...task,
    baseLabel: 'workspace-browser-other',
    surfaceId: 'other',
    active: true,
    visible: true,
  })
  targets.update('main', 'last', { ...task, surfaceId: 'new' })
  expect(targets.resolve(task.baseLabel)?.surfaceId).toBe('new')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(targets.resolve(task.baseLabel)?.surfaceId).toBe('new')
})

function subtitlePage(href: string, document: object) {
  return async (options: Record<string, unknown>) => {
    const script = await loadBrowserRuntimeScript('embedded_browser_resources.js')
    return runInNewContext(script, {
      __WEWORK_RESOURCE_INPUT__: { action: 'exportSubtitles', expectedUrl: href, options },
      location: new URL(href),
      document,
      TextEncoder,
      URL,
    }) as Record<string, unknown>
  }
}

test('disambiguates available subtitle languages without changing playback or mixing tracks', async () => {
  const track = {
    kind: 'subtitles',
    mode: 'hidden',
    language: 'en-US',
    cues: [{ startTime: 59.9999, endTime: 60.75, text: '<v Voice><b>A &amp; B</b></v>' }],
  }
  const player = {
    textTracks: [
      Object.freeze(track),
      { ...track, language: 'en-GB' },
      { ...track, kind: 'metadata', mode: 'showing', language: 'en' },
    ],
    querySelectorAll: () => [],
  }
  const run = subtitlePage('https://media.test/', { querySelectorAll: () => [player] })
  await expect(prepareSubtitles({ language: 'en' }, run)).resolves.toMatchObject({
    error: { code: 'ambiguous_subtitles' },
  })
  await expect(prepareSubtitles({ language: 'fr' }, run)).resolves.toMatchObject({
    error: { code: 'subtitle_language_unavailable' },
  })
  await expect(prepareSubtitles({ language: 'en-us' }, run)).resolves.toMatchObject({
    language: 'en-US',
    estimatedEndTimes: false,
    text: 'WEBVTT\n\n00:01:00.000 --> 00:01:00.750\nA &amp; B\n\n',
  })
})

test('limits a disabled track to its declared origin and strips WebVTT identifiers and settings', async () => {
  const page = 'https://media.test/watch'
  const track = Object.freeze({ kind: 'captions', language: 'zh-CN', mode: 'disabled', cues: null })
  const element = { track, src: 'https://media.test/track.vtt', getAttribute: () => 'track.vtt' }
  const player = { textTracks: [track], querySelectorAll: () => [element] }
  const run = subtitlePage(page, { querySelectorAll: () => [player] })
  const body =
    '\uFEFFWEBVTT\r\n\r\nNOTE hidden\r\n\r\nid\r\n00:01.000 --> 00:02.300 align:start\r\n<c.a>你好</c>\r\n第二行\r\n'
  const load = vi.fn(async () => body)
  await expect(
    prepareSubtitles({ format: 'srt', language: 'zh' }, run, page, load)
  ).resolves.toMatchObject({
    cueCount: 1,
    text: '1\n00:00:01,000 --> 00:00:02,300\n你好\n第二行\n\n',
  })
  element.src = 'https://media.test.other/track.vtt'
  await expect(prepareSubtitles({}, run, page, load)).resolves.toMatchObject({ ok: false })
  const changed = async () => ({ language: 'zh-CN', source: element.src })
  await expect(prepareSubtitles({}, changed, page, load)).resolves.toMatchObject({
    error: { code: 'subtitle_load_failed' },
  })
  expect(load.mock.calls).toHaveLength(1)
})

test('reads only a visible transcript and identifies inferred end times', async () => {
  const visible = { closest: () => null, checkVisibility: () => true }
  const segment = (time: string, body: string, hidden = false) => ({
    querySelector: (key: string) => ({
      ...visible,
      checkVisibility: () => !hidden,
      innerText: key.includes('timestamp') ? time : body,
    }),
  })
  const panel = {
    ...visible,
    querySelector: () => null,
    querySelectorAll: () => [
      segment('0:02', '第一行'),
      segment('0:03', 'hidden', true),
      segment('0:09', '第二行'),
    ],
  }
  const run = subtitlePage('https://www.youtube.com/watch?v=fixture', {
    querySelectorAll: () => [],
    querySelector: () => panel,
  })
  await expect(prepareSubtitles({ format: 'txt' }, run)).resolves.toMatchObject({
    text: '第一行\n第二行\n',
    language: 'und',
    estimatedEndTimes: true,
  })
  await expect(prepareSubtitles({}, run)).resolves.toMatchObject({
    text: expect.stringContaining('00:00:02.000 --> 00:00:09.000'),
  })
  panel.checkVisibility = () => false
  await expect(prepareSubtitles({}, run)).resolves.toMatchObject({
    error: { code: 'subtitles_unavailable' },
  })
})

test('rejects malformed or oversized cue payloads without exporting a partial file', async () => {
  for (const [text, end, code] of [
    ['bad time', NaN, 'invalid_subtitles'],
    ['overflow', 86_401, 'subtitle_limit'],
    ['字'.repeat(Math.ceil(SUBTITLE_MAX_BYTES / 3)), 1, 'subtitle_limit'],
    ['&'.repeat(Math.ceil(SUBTITLE_MAX_BYTES / 5)), 1, 'subtitle_limit'],
  ] as const) {
    const run = async () => ({ language: 'en', cues: [{ start: 0, end, text }] })
    await expect(prepareSubtitles({}, run)).resolves.toMatchObject({ ok: false, error: { code } })
  }
})

test('counts WebVTT cues independently of headers, comments and a trailing separator', async () => {
  const page = 'https://media.test/'
  const run = async () => ({ source: page + 'captions.vtt', language: 'en' })
  const cue = '00:01.000 --> 00:01.500\nword\n\n'
  const data = 'WEBVTT\n\nNOTE metadata\n\n' + cue.repeat(10_000)
  await expect(
    prepareSubtitles({ format: 'txt' }, run, page, async () => data)
  ).resolves.toMatchObject({
    ok: true,
    cueCount: 10_000,
  })
  await expect(prepareSubtitles({}, run, page, async () => data + cue)).resolves.toMatchObject({
    ok: false,
    error: { code: 'subtitle_limit' },
  })
})

test.each(['enable', 'intercept', 'cleanup'] as const)(
  'bounds chooser %s replies without repeating or dispatching a late click',
  async stalled => {
    vi.useFakeTimers()
    const page = new FakeWebContents()
    page.debugger.isAttached.mockReturnValue(true)
    const sent: boolean[] = []
    let release!: () => void
    const pending = new Promise<void>(resolve => {
      release = resolve
    })
    page.debugger.sendCommand.mockImplementation((method, params) => {
      if (method === 'Page.enable' && stalled === 'enable') return pending
      if (method === 'Page.setInterceptFileChooserDialog') {
        sent.push(params.enabled)
        if (params.enabled === (stalled === 'intercept')) return pending
      }
      return Promise.resolve({})
    })
    const tab = { nativeLabel: 'guest', navigationRevision: 2 }
    const browser = {
      webContents: () => page,
      tabs: { byGuest: () => ({ tab }) },
    } as unknown as EmbeddedBrowserManager
    const click = vi.fn(async () => ({ ok: false, error: { code: 'blocked' } }))
    const run = () =>
      browserTrigger(
        browser,
        'notes',
        { expect: 'chooser', eventTimeoutMs: 100 },
        click,
        new AbortController().signal,
        () => {}
      )
    try {
      const response = run()
      await vi.advanceTimersByTimeAsync(351)
      await expect(response).resolves.toMatchObject({
        ok: false,
        error: { code: stalled === 'cleanup' ? 'blocked' : 'event_timeout' },
      })
      expect(sent).toEqual(stalled === 'enable' ? [] : [true, false])
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(click).toHaveBeenCalledTimes(stalled === 'cleanup' ? 1 : 0)
      await expect(run()).resolves.toMatchObject({ error: { code: 'blocked' } })
    } finally {
      release()
      vi.useRealTimers()
    }
  }
)

test('accepts a prompt dialog with the requested text', async () => {
  const page = new FakeWebContents()
  const debuggerEvents = new EventEmitter()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
  page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
  page.getURL.mockReturnValue('https://dialogs.test/')
  page.debugger.sendCommand.mockImplementation(async () => ({}))
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const tab = { nativeLabel: 'dialogs', navigationRevision: 1 }
  const browser = {
    webContents: () => page,
    tabs: { byGuest: () => ({ tab }) },
  } as unknown as EmbeddedBrowserManager
  const result = await browserTrigger(
    browser,
    'dialogs',
    {
      expect: 'dialog',
      accept: true,
      dialogText: 'Approve browser prompt',
      promptText: 'approved prompt value',
      eventTimeoutMs: 1_000,
    },
    async () => {
      debuggerEvents.emit('message', {}, 'Page.javascriptDialogOpening', {
        url: 'https://dialogs.test/',
        message: 'Approve browser prompt',
        type: 'prompt',
      })
      return { ok: true }
    },
    new AbortController().signal,
    () => {}
  )
  expect(result).toMatchObject({
    ok: true,
    kind: 'browser.dialog',
    type: 'prompt',
    message: 'Approve browser prompt',
    accepted: true,
  })
  expect(page.debugger.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
    accept: true,
    promptText: 'approved prompt value',
  })
  expect(nativeDialogCancel).toHaveBeenCalledOnce()
  page.emit(
    '-run-dialog',
    { dialogType: 'prompt', messageText: 'Approve browser prompt' },
    () => {}
  )
  expect(nativeDialogCancel).toHaveBeenCalledTimes(2)
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('cancels the native dialog when the dialog does not match the approved text', async () => {
  const page = new FakeWebContents()
  const debuggerEvents = new EventEmitter()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
  page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
  page.getURL.mockReturnValue('https://dialogs.test/')
  page.debugger.sendCommand.mockResolvedValue({})
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const tab = { nativeLabel: 'dialogs', navigationRevision: 1 }
  const browser = {
    webContents: () => page,
    tabs: { byGuest: () => ({ tab }) },
  } as unknown as EmbeddedBrowserManager
  const result = await browserTrigger(
    browser,
    'dialogs',
    {
      expect: 'dialog',
      accept: true,
      dialogText: 'Approve browser confirm',
      eventTimeoutMs: 1_000,
    },
    async () => {
      debuggerEvents.emit('message', {}, 'Page.javascriptDialogOpening', {
        url: 'https://dialogs.test/',
        message: 'Unexpected confirm',
        type: 'confirm',
      })
      return { ok: true }
    },
    new AbortController().signal,
    () => {}
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'dialog_changed' } })
  expect(page.debugger.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
    accept: false,
  })
  expect(nativeDialogCancel).toHaveBeenCalledOnce()
  page.emit('-run-dialog', { dialogType: 'alert', messageText: 'Other dialog' }, () => {})
  expect(nativeDialogCancel).toHaveBeenCalledOnce()
  page.emit('-run-dialog', { dialogType: 'confirm', messageText: 'Unexpected confirm' }, () => {})
  expect(nativeDialogCancel).toHaveBeenCalledTimes(2)
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('keeps the native dialog when the protocol dialog command fails', async () => {
  const page = new FakeWebContents()
  const debuggerEvents = new EventEmitter()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
  page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
  page.getURL.mockReturnValue('https://dialogs.test/')
  page.debugger.sendCommand.mockImplementation(async (method: string) => {
    if (method === 'Page.handleJavaScriptDialog') throw new Error('dialog closed')
    return {}
  })
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const tab = { nativeLabel: 'dialogs', navigationRevision: 1 }
  const browser = {
    webContents: () => page,
    tabs: { byGuest: () => ({ tab }) },
  } as unknown as EmbeddedBrowserManager
  const result = await browserTrigger(
    browser,
    'dialogs',
    { expect: 'dialog', dialogText: 'Approve browser alert', eventTimeoutMs: 1_000 },
    async () => {
      debuggerEvents.emit('message', {}, 'Page.javascriptDialogOpening', {
        url: 'https://dialogs.test/',
        message: 'Approve browser alert',
        type: 'alert',
      })
      return { ok: true }
    },
    new AbortController().signal,
    () => {}
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'dialog_unavailable' } })
  expect(nativeDialogCancel).not.toHaveBeenCalled()
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('preserves coded trigger failures even after the document changes', async () => {
  for (const code of ['user_control', 'approval_target_changed', 'stale_tab']) {
    const page = new FakeWebContents()
    page.debugger.isAttached.mockReturnValue(true)
    page.debugger.sendCommand.mockResolvedValue({})
    page.getURL.mockReturnValue('https://trigger.test/')
    const tab = { nativeLabel: 'trigger', navigationRevision: 1 }
    const browser = {
      webContents: () => page,
      tabs: { byGuest: () => ({ tab }) },
    } as unknown as EmbeddedBrowserManager
    await expect(
      browserTrigger(
        browser,
        'trigger',
        { expect: 'navigation', eventTimeoutMs: 1_000 },
        async (_budget, onDispatched) => {
          onDispatched()
          tab.navigationRevision = 2
          throw Object.assign(new Error(code), { code })
        },
        new AbortController().signal,
        () => {}
      )
    ).rejects.toMatchObject({ code })
  }
})

test('accepts a document change only after the trigger confirms dispatch', async () => {
  const page = new FakeWebContents()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.sendCommand.mockResolvedValue({})
  page.getURL.mockReturnValue('https://next.test/')
  const tab = { nativeLabel: 'trigger', navigationRevision: 1 }
  const browser = {
    webContents: () => page,
    tabs: { byGuest: () => ({ tab }) },
    waitForNavigation: vi.fn().mockResolvedValue(undefined),
  } as unknown as EmbeddedBrowserManager

  const undispatched = browserTrigger(
    browser,
    'trigger',
    { expect: 'navigation', eventTimeoutMs: 1_000 },
    async () => {
      tab.navigationRevision = 2
      throw new Error('Trigger failed before dispatch')
    },
    new AbortController().signal,
    () => {}
  )
  await expect(undispatched).rejects.toThrow('Trigger failed before dispatch')

  tab.navigationRevision = 3
  const dispatched = await browserTrigger(
    browser,
    'trigger',
    { expect: 'navigation', eventTimeoutMs: 1_000 },
    async (_budget, onDispatched) => {
      onDispatched()
      tab.navigationRevision = 4
      page.commitUrl('https://next.test/')
      page.emit('did-navigate', {}, 'https://next.test/')
      throw new Error('Execution context was destroyed')
    },
    new AbortController().signal,
    () => {}
  )
  expect(dispatched).toMatchObject({ ok: true, kind: 'browser.navigation', navigated: true })
})

test('still cancels the native dialog when CDP settles after the trigger closed its watch', () => {
  const page = new FakeWebContents()
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const watch = watchNativeDialog(page)
  watch.expect('alert', 'Delayed native box')
  watch.close()
  expect(page.listenerCount('-run-dialog')).toBe(0)
  watch.handled()
  expect(nativeDialogCancel).toHaveBeenCalledOnce()
  page.emit('-run-dialog', { dialogType: 'alert', messageText: 'Delayed native box' }, () => {})
  expect(nativeDialogCancel).toHaveBeenCalledTimes(2)
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('ignores native dialog events that arrive before the expected browser dialog', () => {
  const page = new FakeWebContents()
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const watch = watchNativeDialog(page)
  page.emit('-run-dialog', { dialogType: 'alert', messageText: 'Stale native box' }, () => {})
  watch.expect('alert', 'Fresh browser dialog')
  watch.handled()
  expect(nativeDialogCancel).toHaveBeenCalledOnce()
  page.emit('-run-dialog', { dialogType: 'alert', messageText: 'Fresh browser dialog' }, () => {})
  expect(nativeDialogCancel).toHaveBeenCalledTimes(2)
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('does not let an expired native dialog watcher cancel a later dialog', () => {
  const page = new FakeWebContents()
  const nativeDialogCancel = vi.fn()
  page.on('-cancel-dialogs', nativeDialogCancel)
  const first = watchNativeDialog(page)
  first.expect('alert', 'Same text')
  first.handled()
  expect(nativeDialogCancel).toHaveBeenCalledOnce()

  noteNativeDialogOpening(page)
  const second = watchNativeDialog(page)
  second.expect('alert', 'Same text')
  second.handled()
  expect(nativeDialogCancel).toHaveBeenCalledTimes(2)

  page.emit('-run-dialog', { dialogType: 'alert', messageText: 'Same text' }, () => {})
  expect(nativeDialogCancel).toHaveBeenCalledTimes(3)
  expect(page.listenerCount('-run-dialog')).toBe(0)
})

test('cancels a stalled WebMCP registration without waiting for a late protocol reply', async () => {
  const page = new FakeWebContents()
  const abort = new AbortController()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.sendCommand.mockImplementation(async method => {
    if (method === 'WebMCP.enable') {
      abort.abort()
      return new Promise(() => {})
    }
    return { frameTree: { frame: { id: 'main', loaderId: 'doc' } } }
  })
  const tools = new BrowserWebTools()
  await expect(
    tools.dispatch(
      {
        page: page as unknown as WebContents,
        documentId: 'tab@1',
        options: {},
        signal: abort.signal,
        valid: () => true,
      },
      false
    )
  ).rejects.toThrow(/cancelled/)
  expect(page.debugger.sendCommand).toHaveBeenCalledWith('WebMCP.disable', undefined)
})

test('bounds a stalled accessibility-tree request without holding a debugger lease', async () => {
  vi.useFakeTimers()
  const page = new FakeWebContents()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.sendCommand.mockImplementation(method =>
    method === 'Accessibility.getFullAXTree' ? new Promise(() => {}) : Promise.resolve({})
  )
  try {
    const pending = accessibilityTree(page as unknown as WebContents, {}, undefined, 50)
    await vi.advanceTimersByTimeAsync(60)
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'accessibility_unavailable' },
    })
    expect(page.debugger.sendCommand).toHaveBeenCalledWith('Accessibility.getFullAXTree', {
      depth: 12,
    })
    const abort = new AbortController()
    const cancelled = accessibilityTree(page as unknown as WebContents, {}, abort.signal, 5_000)
    abort.abort()
    await expect(cancelled).resolves.toMatchObject({
      ok: false,
      error: { code: 'accessibility_unavailable' },
    })
  } finally {
    vi.useRealTimers()
  }
})

test.each(['did-navigate-in-page', 'did-start-navigation'] as const)(
  'cancels an active WebMCP invocation on main-frame %s',
  async eventName => {
    const page = new FakeWebContents()
    const debuggerEvents = new EventEmitter()
    page.debugger.isAttached.mockReturnValue(true)
    page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
    page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
    let resolveInvoked!: () => void
    const invoked = new Promise<void>(resolve => {
      resolveInvoked = resolve
    })
    page.debugger.sendCommand.mockImplementation(async method => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId: 'loader-1' } } }
      }
      if (method === 'WebMCP.enable') {
        debuggerEvents.emit('message', {}, 'WebMCP.toolsAdded', {
          frameId: 'main',
          tools: [{ frameId: 'main', name: 'run', description: 'Run tool', inputSchema: {} }],
        })
        return {}
      }
      if (method === 'WebMCP.invokeTool') {
        resolveInvoked()
        return { invocationId: 'invocation-1' }
      }
      return {}
    })
    const tools = new BrowserWebTools()
    const context = {
      page: page as unknown as WebContents,
      documentId: 'tab@1',
      options: {},
      signal: new AbortController().signal,
      valid: () => true,
    }
    const listed = await tools.dispatch(context, false)
    expect(listed).toMatchObject({ ok: true })
    const toolId = (listed as { tools: Array<{ toolId: string }> }).tools[0]?.toolId
    expect(toolId).toBeTruthy()

    const pending = tools.dispatch(
      { ...context, options: { toolId, name: 'run', arguments: {} } },
      true
    )
    await invoked
    let settled = false
    void pending.then(() => {
      settled = true
    })
    if (eventName === 'did-navigate-in-page') {
      page.emit(eventName, {}, 'https://site.test/next', false)
    } else {
      page.emit(eventName, { isMainFrame: false }, 'https://site.test/next', true, false)
    }
    await Promise.resolve()
    expect(settled).toBe(false)
    if (eventName === 'did-navigate-in-page') {
      page.emit(eventName, {}, 'https://site.test/next', true)
    } else {
      page.emit(eventName, { isMainFrame: true }, 'https://site.test/next', true, true)
    }

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'web_tool_failed' },
    })
    expect(page.debugger.sendCommand).toHaveBeenCalledWith('WebMCP.cancelInvocation', {
      invocationId: 'invocation-1',
    })
  }
)

test.each(['Completed', 'Failed'] as const)(
  'does not send a redundant WebMCP cancel after a %s tool response',
  async status => {
    const page = new FakeWebContents()
    const debuggerEvents = new EventEmitter()
    page.debugger.isAttached.mockReturnValue(true)
    page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
    page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
    page.debugger.sendCommand.mockImplementation(async method => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId: 'loader-1' } } }
      }
      if (method === 'WebMCP.enable') {
        debuggerEvents.emit('message', {}, 'WebMCP.toolsAdded', {
          frameId: 'main',
          tools: [{ frameId: 'main', name: 'run', description: 'Run tool', inputSchema: {} }],
        })
        return {}
      }
      if (method === 'WebMCP.invokeTool') {
        setTimeout(
          () =>
            debuggerEvents.emit('message', {}, 'WebMCP.toolResponded', {
              invocationId: 'invocation-1',
              status,
              output: { done: true },
            }),
          0
        )
        return { invocationId: 'invocation-1' }
      }
      return {}
    })
    const tools = new BrowserWebTools()
    const context = {
      page: page as unknown as WebContents,
      documentId: 'tab@1',
      options: {},
      signal: new AbortController().signal,
      valid: () => true,
    }
    const listed = await tools.dispatch(context, false)
    const toolId = (listed as { tools: Array<{ toolId: string }> }).tools[0]?.toolId
    expect(toolId).toBeTruthy()
    const result = await tools.dispatch(
      { ...context, options: { toolId, name: 'run', arguments: {} } },
      true
    )
    if (status === 'Completed') {
      expect(result).toMatchObject({ ok: true, kind: 'browser.webToolResult' })
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: 'web_tool_failed' } })
    }
    expect(page.debugger.sendCommand).not.toHaveBeenCalledWith(
      'WebMCP.cancelInvocation',
      expect.anything()
    )
    expect(page.debugger.sendCommand).toHaveBeenCalledWith('WebMCP.disable', undefined)
  }
)

test('runs WebMCP cancel and disable concurrently within one cleanup timeout', async () => {
  vi.useFakeTimers()
  const page = new FakeWebContents()
  const debuggerEvents = new EventEmitter()
  page.debugger.isAttached.mockReturnValue(true)
  page.debugger.on.mockImplementation((event, listener) => debuggerEvents.on(event, listener))
  page.debugger.off.mockImplementation((event, listener) => debuggerEvents.off(event, listener))
  let resolveInvoked!: () => void
  const invoked = new Promise<void>(resolve => {
    resolveInvoked = resolve
  })
  let stallCleanup = false
  page.debugger.sendCommand.mockImplementation(method => {
    if (method === 'Page.getFrameTree') {
      return Promise.resolve({ frameTree: { frame: { id: 'main', loaderId: 'loader-1' } } })
    }
    if (method === 'WebMCP.enable') {
      debuggerEvents.emit('message', {}, 'WebMCP.toolsAdded', {
        frameId: 'main',
        tools: [{ frameId: 'main', name: 'run', description: 'Run tool', inputSchema: {} }],
      })
      return Promise.resolve({})
    }
    if (method === 'WebMCP.invokeTool') {
      resolveInvoked()
      return Promise.resolve({ invocationId: 'invocation-1' })
    }
    if (method === 'WebMCP.cancelInvocation' || method === 'WebMCP.disable') {
      return stallCleanup ? new Promise(() => {}) : Promise.resolve({})
    }
    return Promise.resolve({})
  })
  try {
    const tools = new BrowserWebTools()
    const context = {
      page: page as unknown as WebContents,
      documentId: 'tab@1',
      options: {},
      signal: new AbortController().signal,
      valid: () => true,
    }
    const listed = await tools.dispatch(context, false)
    const toolId = (listed as { tools: Array<{ toolId: string }> }).tools[0]?.toolId
    expect(toolId).toBeTruthy()
    stallCleanup = true
    const pending = tools.dispatch(
      { ...context, options: { toolId, name: 'run', arguments: {} } },
      true
    )
    await invoked
    await Promise.resolve()
    page.emit('did-navigate', {}, 'https://site.test/next', 200, 'OK')
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(249)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'web_tool_failed' },
    })
    expect(page.debugger.sendCommand).toHaveBeenCalledWith('WebMCP.cancelInvocation', {
      invocationId: 'invocation-1',
    })
    expect(page.debugger.sendCommand).toHaveBeenCalledWith('WebMCP.disable', undefined)
  } finally {
    vi.useRealTimers()
  }
})

test('wakes a tab shown mid-freeze and does not suspend dirty, visible or low-pressure tabs', async () => {
  expect(lowMemory({ total: 10_000, free: 100, fileBacked: 600, purgeable: 200 })).toBe(false)
  expect(lowMemory({ total: 10_000, free: 100 })).toBe(true)
  const tab: BrowserTab = {
    label: 'notes',
    nativeLabel: 'guest',
    visible: false,
    dirty: true,
    navigationRevision: 0,
    contents: new FakeWebContents() as unknown as WebContents,
  }
  const states: boolean[] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  const lifecycle = new BrowserTabLifecycle(
    target => !target.dirty,
    () => true,
    async (_, frozen) => {
      states.push(frozen)
      if (frozen) await pending
    }
  )
  lifecycle.changed(tab, 5, 3)
  tab.dirty = false
  lifecycle.changed(tab, 3, 3)
  lifecycle.changed(tab, 5, 0)
  expect(states).toEqual([])
  lifecycle.changed(tab, 5, 3)
  expect(states).toEqual([true])
  tab.visible = true
  lifecycle.changed(tab, 5, 3)
  release()
  await lifecycle.wake(tab)
  expect(states).toEqual([true, false])
  expect(tab.suspended).toBe(false)
})

test('a bounds-only clear does not invalidate an approved pointer transform', async () => {
  const metrics = new BrowserDeviceMetricsController(new FakeWebContents())
  const initial = metrics.inputTransform()
  await metrics.set(null)
  expect(metrics.inputTransform()).toEqual(initial)
  metrics.dispose()
  await expect(metrics.set(null)).rejects.toThrow(/closed/)
})

test('keeps document references task-scoped through navigation, private handoff and close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-tabs-'))
  const manager = new EmbeddedBrowserManager(directory)
  const label = 'task-2-3'
  const owner = 'task-2'
  const page = new FakeWebContents()
  const url = 'https://notes.test/'
  try {
    manager.attach(label, page as unknown as WebContents)
    const { nativeLabel: tabId } = await manager.open({
      label,
      ownerLabel: owner,
      url,
      visible: false,
      navigateExisting: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    page.commitUrl(url)
    const tab = manager.tabs.get(owner, tabId)!.tab
    const route = { owner, tabId, documentId: tabDocumentId(tab) }
    manager.setActiveTab(owner, null, true)
    const workspace = 'workspace-browser'
    expect(resolveOwner(manager, workspace)).toBe(owner)
    expect(
      tabActions(manager, resolveOwner(manager, workspace), owner, { action: 'tabs' })
    ).toMatchObject({ tabs: [{ tabId, visible: false, active: false }] })
    manager.setActiveTab('other-task', null, true)
    expect(routeLabel(manager, { ...route, owner: resolveOwner(manager, workspace) })).toBe('')
    manager.setActiveTab(owner, label)
    expect(manager.activeLabel(owner)).toBe(label)
    expect(manager.state(label).visible).toBe(false)
    manager.setActiveTab(owner, label, true)
    expect(manager.state(label).visible).toBe(true)
    expect(manager.activeLabel(workspace)).toBe(label)
    expect(routeLabel(manager, route)).toBe(label)
    expect(routeLabel(manager, { ...route, owner: 'task' })).toBe('')
    manager.startHandoff(label)
    page.emit('did-start-navigation', {}, 'https://login.test/confirm', false, true)
    page.getTitle.mockReturnValue('Private confirmation')
    page.commitUrl('https://login.test/confirm')
    expect(manager.handoff(label)).toBe('site_changed')
    const result = tabActions(manager, owner, label, { action: 'tabs' })
    expect(result).toMatchObject({ tabs: [{ tabId, paused: true, handoff: 'site_changed' }] })
    expect(JSON.stringify(result)).not.toContain('Private confirmation')
    expect(JSON.stringify(result)).not.toContain('login.test')
    manager.setAgentControlPaused(label, false)
    expect(routeLabel(manager, route)).toBe('')
    expect(routeLabel(manager, { owner, tabId })).toBe(label)
    manager.close(label)
    expect(routeLabel(manager, { owner, tabId })).toBe('')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('revoking a microphone stops only that origin and keeps camera, upload and other tabs intact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-media-'))
  const manager = new EmbeddedBrowserManager(directory)
  const first = 'https://first.test'
  const second = 'https://second.test'
  const revoked: string[] = []
  try {
    for (const origin of [first, second]) {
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
      for (const permission of ['microphone', 'camera', 'upload'] as const) {
        await manager.setSiteRule({ origin, permission, decision: 'allow' })
      }
      manager.setMediaActivity(page.id, true, true)
      expect(manager.tabProtected(label)).toBe('media')
    }

    await manager.setSiteRule({ origin: first, permission: 'microphone', decision: 'block' })
    expect(revoked).toEqual(['first.test/microphone'])
    expect(manager.profile.rule(second, 'microphone')).toBe('allow')
    expect(manager.profile.rule(first, 'camera')).toBe('allow')
    expect(manager.profile.rule(first, 'upload')).toBe('allow')
    manager.setMediaActivity(manager.guestIdentity('first.test')!, true, false)
    expect(manager.state('first.test').media).toMatchObject({ camera: true, microphone: false })
    expect(manager.state('second.test').media).toMatchObject({ camera: true, microphone: true })
    manager.setMediaActivity(manager.guestIdentity('first.test')!, false, false)
    expect(manager.tabProtected('first.test')).toBeNull()
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('combines click and download rules and revokes access even while a prompt is open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-site-access-'))
  const manager = new EmbeddedBrowserManager(directory)
  const label = 'research'
  const origin = 'https://docs.test'
  const signal = new AbortController().signal
  const page = new FakeWebContents()
  try {
    manager.attach(label, page as unknown as WebContents)
    await manager.open({
      label,
      url: origin,
      visible: true,
      navigateExisting: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    page.commitUrl(origin + '/')
    await manager.setSiteRule({ origin, permission: 'download', decision: 'allow' })
    await manager.setSiteRule({ origin, permission: 'interact', decision: 'block' })
    const click = await checkSiteAccess(
      manager,
      label,
      { action: 'click', options: { expect: 'download' } },
      signal
    )
    expect(click.failure?.error.code).toBe('site_denied')
    const read = checkSiteAccess(
      manager,
      label,
      { action: 'clipboard', options: { operation: 'read' } },
      signal
    )
    const approval = manager.agentApprovalStates().find(entry => entry.label === label)?.approval
    expect(approval?.target).toMatchObject({ origin, permission: 'clipboard' })
    await manager.setSiteRule({ origin, permission: 'clipboard', decision: 'block' })
    manager.resolveAgentApproval(label, approval!.approvalId, true)
    expect((await read).failure?.error.code).toBe('site_denied')
    await expect(manager.clearData(['cache'], 'hour')).rejects.toThrow(/time range/)
    expect(manager.profile.rule(origin, 'interact')).toBe('block')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('consumes exactly one matching native press while preserving concurrent user input', async () => {
  const page = new FakeWebContents() as unknown as WebContents
  const pointer = { x: 47, y: 28, button: 'right', clickCount: 1 } as const
  const mouse = { type: 'mouseDown', ...pointer } as const
  await dispatchPress(page, pointer, () => {
    expect(consumePress(page, { ...mouse, x: 36 })).toBe(false)
    expect(consumePress(page, { ...mouse, button: 'left' })).toBe(false)
    expect(consumePress(page, mouse)).toBe(true)
    expect(consumePress(page, mouse)).toBe(false)
  })
  expect(consumePress(page, mouse)).toBe(false)
})

test('a native image command cannot follow another page, tab or later replay', async () => {
  const current: BrowserTab = {
    label: 'site',
    nativeLabel: 'page',
    visible: true,
    navigationRevision: 3,
    contents: new FakeWebContents() as unknown as WebContents,
  }
  const other = {
    ...current,
    nativeLabel: 'elsewhere',
    contents: new FakeWebContents() as unknown as WebContents,
  }
  let request = ''
  const choose = prepareDraftImage(current, 'https://images.test/field.png', id => {
    request = id
  })
  current.visible = false
  choose()
  expect(request).toBe('')
  current.visible = true
  choose()
  expect(request).toBeTruthy()
  await expect(takeDraftImage(other, request)).rejects.toThrow(/matching/)
  current.navigationRevision++
  await expect(takeDraftImage(current, request)).rejects.toThrow(/expired/)
  await expect(takeDraftImage(current, request)).rejects.toThrow(/matching/)
  request = ''
  choose()
  expect(request).toBe('')
})

test('extension review includes optional and content script origins and rejects unsafe prompts or popups', () => {
  const manifest = {
    manifest_version: 3,
    name: 'Sample',
    version: '1.0',
    permissions: ['storage'],
    host_permissions: ['https://site.test/*'],
    optional_host_permissions: ['https://notes.test/*'],
    content_scripts: [{ matches: ['https://blog.test/*'] }],
  }
  expect(reviewManifest(JSON.stringify(manifest)).permissions).toEqual([
    'storage',
    'https://site.test/*',
    'https://notes.test/*',
    'https://blog.test/*',
  ])
  for (const patch of [
    { manifest_version: 2 },
    { name: 'Sample\nFake prompt' },
    { permissions: ['storage\u202e'] },
    { action: { default_popup: '//site.test/popup.html' } },
    { action: { default_popup: 'https://site.test/' } },
  ]) {
    expect(() => reviewManifest(JSON.stringify({ ...manifest, ...patch }))).toThrow()
  }
})

test('preserves temporary purpose and session ownership when moving a tab to a new owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-tab-move-'))
  const manager = new EmbeddedBrowserManager(directory)
  const page = new FakeWebContents()
  try {
    manager.attach('draft-tab-1', page as unknown as WebContents)
    const { nativeLabel: tabId } = await manager.open({
      label: 'draft-tab-1',
      ownerLabel: 'draft-owner',
      url: 'https://temp.test/',
      visible: false,
      navigateExisting: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    const initial = manager.tabs.get('draft-owner', tabId)!
    manager.tabs.setPurpose(initial, 'temporary', 'session-42')
    expect(Array.from(manager.tabs.temporaryTabs('draft-owner', 'session-42'))).toHaveLength(1)

    manager.tabs.move(initial.tab, 'real-task-owner')
    const moved = manager.tabs.get('real-task-owner', tabId)
    expect(moved?.purpose).toBe('temporary')
    expect(moved?.sessionId).toBe('session-42')
    expect(Array.from(manager.tabs.temporaryTabs('draft-owner', 'session-42'))).toHaveLength(0)
    expect(Array.from(manager.tabs.temporaryTabs('real-task-owner', 'session-42'))).toHaveLength(1)
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps a surviving selected tab when closing a tab whose label matches its owner', () => {
  const directory = new BrowserTabDirectory()
  const owner = 'browser-owner'
  const base: BrowserTab = {
    label: owner,
    nativeLabel: 'base',
    navigationRevision: 0,
    visible: false,
    contents: new FakeWebContents() as unknown as WebContents,
  }
  const second: BrowserTab = {
    ...base,
    label: 'browser-owner-2',
    nativeLabel: 'second',
    contents: new FakeWebContents() as unknown as WebContents,
  }
  directory.add(base, owner)
  const record = directory.add(second, owner)
  directory.select(owner, second.label)
  directory.remove(base)
  directory.moveSelection(owner)
  expect(directory.selected(owner)).toBe(second.label)
  expect(directory.get(owner, second.nativeLabel)).toBe(record)
})
