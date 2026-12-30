import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron'
import { createHash } from 'node:crypto'
import type { Session } from 'electron'
import { DshBrowserAuthentication } from '../runtime/dsh-browser-auth.js'
import {
  electronMocks,
  emitBeforeInput,
  FakeWebContents,
} from '../../test-fixtures/embedded-browser.js'
import { EmbeddedBrowserManager, type BrowserHostEvent } from './embedded-browser-manager.js'
import { BrowserAnnotationController } from './browser-annotation-controller.js'
import { sanitizePageFilename } from './browser-page-actions.js'
import { DownloadTargetPolicy } from './download-target-policy.js'
import { BrowserProfileStore } from './browser-profile-store.js'
import * as storageTasks from './browser-storage-task.js'

describe('EmbeddedBrowserManager lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('uses only one visible guest of the running app in an owning window', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'smart-app-views-'))
    const manager = new EmbeddedBrowserManager(directory)
    onTestFinished(async () => {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    })
    const owner = 'smart-app:example'
    const second = 'smart-app-view:second'
    const url = 'http://127.0.0.1:5555/'
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const main = new FakeWebContents()
    const detached = new FakeWebContents()
    const open = async (label: string, hostWebContents: FakeWebContents) => {
      const guest = Object.assign(new FakeWebContents(), { hostWebContents })
      guest.getURL.mockReturnValue(url)
      manager.attach(label, guest as unknown as WebContents)
      await manager.open({ label, ownerLabel: owner, url, bounds, visible: true })
      return guest
    }
    const windows = new Set([main.id, detached.id])
    const resolve = () => manager.smartAppCaptureLabel(owner, url, windows)
    await open(owner, main)
    expect(resolve()).toBe(owner)
    const guest = await open(second, detached)
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(resolve()).toBeNull()
      manager.setBounds(owner, bounds, false)
      expect(resolve()).toBe(second)
      expect(manager.smartAppCaptureLabel(owner, url, new Set([main.id]))).toBeNull()
      expect(manager.smartAppCaptureLabel(owner, 'http://127.0.0.1:5556/', windows)).toBeNull()
      manager.setBounds(owner, bounds, true)
    }
    manager.close(owner)
    expect(resolve()).toBe(second)
    guest.close()
    expect(resolve()).toBeNull()
  })

  test('protects only the edited visit when traversing repeated form URLs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browser-form-visits-'))
    const manager = new EmbeddedBrowserManager(directory)
    onTestFinished(async () => {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    })
    const contents = Object.assign(new FakeWebContents(), {
      isCurrentlyAudible: () => false,
      mainFrame: {},
    })
    const label = 'form-visits'
    const form = 'https://example.test/form'
    const visits: string[] = []
    const history = contents.navigationHistory
    history.length.mockImplementation(() => visits.length)
    history.getEntryAtIndex.mockImplementation(index => ({ url: visits[index]! }))
    manager.attach(label, contents as unknown as WebContents)
    await manager.open({
      label,
      url: form,
      visible: false,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    })
    const commit = (index: number, traversal: boolean, early = false) => {
      const url = visits[index]!
      history.getActiveIndex.mockReturnValue(index)
      history.canGoForward.mockReturnValue(index < visits.length - 1)
      contents.commitUrl(url)
      if (early) manager.noteNavigationCommitted(contents.id, traversal)
      contents.emit('did-navigate', {}, url)
      if (!early) manager.noteNavigationCommitted(contents.id, traversal)
      return manager.tabProtected(label)
    }
    for (const url of [form, 'https://example.test/other', form]) {
      visits.push(url)
      commit(visits.length - 1, false)
    }
    manager.markFormEdited(contents.id)
    for (const early of [false, true]) {
      expect(commit(1, true, early)).toBeNull()
      expect(commit(0, true, early)).toBeNull()
      expect(commit(1, true, early)).toBeNull()
      expect(commit(2, true, early)).toBe('unsaved_input')
    }
    // Supersede an early traversal notification with a different frame at the same slot.
    commit(1, true)
    contents.prependOnceListener('did-navigate', () => {
      contents.mainFrame = {}
    })
    expect(commit(2, true, true)).toBeNull()
    commit(1, true)
    expect(commit(2, true)).toBeNull()
    manager.markFormEdited(contents.id)
    commit(0, true)
    visits.splice(1, 2, form)
    expect(commit(1, false)).toBeNull()
    expect(commit(0, true)).toBeNull()
    expect(commit(1, true)).toBeNull()
  })

  test('does not backfill a previous visit with a callback page title during navigation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-history-navigation-'))
    try {
      const manager = new EmbeddedBrowserManager(directory)
      const contents = new FakeWebContents()
      const label = 'workspace-browser'
      const url = 'https://docs.test/'
      const callbackUrl = 'https://app.test/login/oidc?access_token=synthetic'
      manager.attach(label, contents as unknown as WebContents)
      await manager.open({
        label,
        url,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      contents.commitUrl(url)
      contents.emit('did-finish-load')
      contents.emit('did-start-navigation', {}, callbackUrl, false, true)
      contents.commitUrl(callbackUrl)
      const query = { text: '', endTimeMs: null, offset: 0, maxResults: 10 }
      await manager.searchHistory(query)
      contents.emit('page-title-updated', {}, 'Private callback receipt')
      contents.emit('did-finish-load')
      await expect(manager.searchHistory(query)).resolves.toMatchObject([{ url, title: null }])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('only a successful clear discards visits that started before it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browser-history-clear-'))
    const manager = new EmbeddedBrowserManager(directory)
    onTestFinished(async () => {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    })
    const contents = new FakeWebContents()
    const label = 'history'
    const url = 'https://example.test/first'
    manager.attach(label, contents as unknown as WebContents)
    await manager.open({
      label,
      url,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    const query = { text: '', endTimeMs: null, offset: 0, maxResults: 10 }
    await manager.downloads.list()
    const lock = new DatabaseSync(join(directory, 'browser-download-history.sqlite'))
    try {
      lock.exec('BEGIN EXCLUSIVE')
      contents.emit('did-start-navigation', {}, url, false, true)
      contents.commitUrl(url)
      const failed = manager.clearData(['downloads', 'history'], 'hour')
      contents.emit('did-finish-load')
      await expect(failed).rejects.toMatchObject({ errcode: 5 })
      await expect(manager.searchHistory(query)).resolves.toMatchObject([{ url }])
    } finally {
      lock.close()
    }
    const success = manager.clearData(['downloads', 'history'], 'hour')
    contents.emit('did-finish-load')
    const next = 'https://example.test/next'
    contents.emit('did-start-navigation', {}, next, false, true)
    contents.commitUrl(next)
    contents.emit('did-finish-load')
    await success
    await expect(manager.searchHistory(query)).resolves.toMatchObject([{ url: next }])
  })

  test('bounds managed DSH cookies through the existing browser request hook', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-cookie-headers-'))
    const url = 'http://127.0.0.1:45100/'
    const name = (authority: string) =>
      `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
    const ownName = name('127.0.0.1:45100')
    const foreignName = name('127.0.0.1:45101')
    const authentication = new DshBrowserAuthentication(url)
    await authentication.prepare({} as Session)
    try {
      new EmbeddedBrowserManager(directory)
      const listener =
        electronMocks.browserSession.webRequest.onBeforeSendHeaders.mock.calls[0]?.[0]
      const callback = vi.fn()
      listener(
        {
          url,
          requestHeaders: {
            Cookie: `${ownName}=valid; ${foreignName}=keep-in-storage; site-login=keep`,
            Accept: 'text/html',
          },
        },
        callback
      )
      expect(callback).toHaveBeenCalledWith({
        requestHeaders: { Cookie: `${ownName}=valid; site-login=keep`, Accept: 'text/html' },
      })
      const independent = vi.fn()
      const headers = { Cookie: `${foreignName}=external-session` }
      listener({ url: 'http://127.0.0.1:45101/', requestHeaders: headers }, independent)
      expect(independent).toHaveBeenCalledWith({ requestHeaders: headers })
    } finally {
      await authentication.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.each([true, false])(
    'keeps approval visible until resolved (approved=%s)',
    async approved => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
      const events: BrowserHostEvent[] = []
      const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
      try {
        const approval = manager.registerAgentApproval('workspace-browser', 'fill', {
          ok: false,
          error: { code: 'approval_required' },
          approval: { reason: 'Confirm editing this field.' },
        })!
        const decision = manager.waitForAgentApproval(
          'workspace-browser',
          approval.approvalId,
          new AbortController().signal
        )
        for (const status of ['running', 'idle'] as const) {
          const startedOperation =
            status === 'running' ? { action: 'inspect', target: '#fixture' } : undefined
          manager.emitAgentState('workspace-browser', status, {
            action: 'inspect',
            target: '#fixture',
            startedOperation,
          })
          expect(events.at(-1)?.payload).toMatchObject({
            status: 'needs_user',
            action: 'fill',
            errorCode: 'approval_required',
            approval,
          })
          expect(events.at(-1)?.payload.startedOperation).toEqual(startedOperation)
        }
        manager.emitAgentState('workspace-browser', 'error', {
          action: 'inspect',
          message: 'Inspection failed',
          errorCode: 'operation_failed',
        })
        expect(events.at(-1)?.payload).toMatchObject({
          status: 'error',
          action: 'inspect',
          message: 'Inspection failed',
          errorCode: 'operation_failed',
          approval,
        })
        manager.emitAgentState('workspace-browser', 'needs_user', {
          action: 'waitFor',
          message: 'Timed out waiting for text',
          errorCode: 'wait_timeout',
        })
        expect(events.at(-1)?.payload).toMatchObject({
          status: 'needs_user',
          action: 'waitFor',
          message: 'Timed out waiting for text',
          errorCode: 'wait_timeout',
          approval,
        })
        manager.emitAgentState('other-browser', 'idle', { action: 'inspect' })
        expect(events.at(-1)?.payload.approval).toBeNull()

        expect(() =>
          manager.resolveAgentApproval('other-browser', approval.approvalId, approved)
        ).toThrow('different label')
        manager.resolveAgentApproval('workspace-browser', approval.approvalId, approved)
        await expect(decision).resolves.toBe(approved ? 'approved' : 'rejected')
        expect(events.at(-1)?.payload.approval).toBeNull()
        manager.emitAgentState('workspace-browser', 'idle', { action: 'inspect' })
        expect(events.at(-1)?.payload.approval).toBeNull()
        expect(() =>
          manager.resolveAgentApproval('workspace-browser', approval.approvalId, approved)
        ).toThrow('not found')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  test('shows the latest pending approval and restores earlier unresolved requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    try {
      const first = manager.registerAgentApproval('workspace-browser', 'fill', {
        error: { code: 'approval_required' },
        approval: { reason: 'First edit' },
      })!
      const latest = manager.registerAgentApproval('workspace-browser', 'click', {
        error: { code: 'approval_required' },
        approval: { reason: 'Second action' },
      })!
      const firstDecision = manager.waitForAgentApproval(
        'workspace-browser',
        first.approvalId,
        new AbortController().signal
      )
      const latestDecision = manager.waitForAgentApproval(
        'workspace-browser',
        latest.approvalId,
        new AbortController().signal
      )
      manager.emitAgentState('workspace-browser', 'needs_user', {
        action: 'click',
        errorCode: 'approval_required',
      })
      expect(events.at(-1)?.payload).toMatchObject({
        action: 'click',
        message: 'Second action',
        approval: latest,
      })
      manager.emitAgentState('workspace-browser', 'idle', { action: 'inspect' })
      expect(events.at(-1)?.payload.approval).toEqual(latest)
      manager.resolveAgentApproval('workspace-browser', latest.approvalId, true)
      expect(events.at(-1)?.payload.approval).toEqual(first)
      await expect(latestDecision).resolves.toBe('approved')
      expect(() =>
        manager.resolveAgentApproval('workspace-browser', latest.approvalId, true)
      ).toThrow('not found')
      manager.resolveAgentApproval('workspace-browser', first.approvalId, false)
      await expect(firstDecision).resolves.toBe('rejected')
      expect(events.at(-1)?.payload.approval).toBeNull()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('emits a batch retry start only for the expired operation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-retry-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const label = 'workspace-browser'
    const operation = { action: 'fill', target: '#editor' }
    try {
      manager.emitAgentState(label, 'needs_user', {
        ...operation,
        message: 'Browser action approval was expired.',
        errorCode: 'approval_expired',
      })
      const expiredEvent = events.at(-1)?.payload
      expect(manager.agentApprovalStates()).toEqual([
        {
          label,
          status: 'needs_user',
          action: operation.action,
          target: operation.target,
          message: 'Browser action approval was expired.',
          errorCode: 'approval_expired',
          approval: null,
          createdAtUnixMs: expiredEvent?.createdAtUnixMs,
        },
      ])
      manager.emitAgentState(label, 'running', { action: 'batch', target: null })
      const count = events.length
      manager.emitAgentStepStarted(label, { action: 'inspect', target: '#editor' })
      manager.emitAgentStepStarted(label, { action: 'fill', target: '#other' })
      expect(events).toHaveLength(count)
      expect(manager.agentApprovalStates()).toHaveLength(1)
      manager.emitAgentStepStarted(label, operation)
      expect(events.at(-1)?.payload).toMatchObject({
        label,
        status: 'running',
        startedOperation: operation,
      })
      expect(manager.agentApprovalStates()).toEqual([])
      expect(events).toHaveLength(count + 1)
      manager.emitAgentStepStarted(label, operation)
      expect(events).toHaveLength(count + 1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('does not display or consume expired browser approvals', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    try {
      const approval = manager.registerAgentApproval('workspace-browser', 'fill', {
        error: { code: 'approval_required' },
      })!
      const now = vi.spyOn(Date, 'now').mockReturnValue(approval.expiresAtUnixMs)
      try {
        manager.emitAgentState('workspace-browser', 'idle', { action: 'inspect' })
        expect(events.at(-1)?.payload.approval).toBeNull()
        expect(() =>
          manager.resolveAgentApproval('workspace-browser', approval.approvalId, true)
        ).toThrow('expired')
        expect(() =>
          manager.resolveAgentApproval('workspace-browser', approval.approvalId, true)
        ).toThrow('not found')
      } finally {
        now.mockRestore()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('uses the committed document for approval while a navigation is pending', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-page-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    const label = 'workspace-browser'
    const committed = 'https://example.test/committed'
    const requested = 'https://example.test/pending'
    const loading = Promise.withResolvers<void>()
    try {
      contents.commitUrl(committed)
      manager.attach(label, contents as unknown as WebContents)
      await manager.open({
        label,
        url: committed,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      contents.loadURL.mockImplementationOnce(() => loading.promise)
      const navigation = manager.navigate(label, requested)
      try {
        await vi.waitFor(() => expect(contents.loadURL).toHaveBeenCalledWith(requested))
        expect(manager.state(label).url).toBe(requested)
        expect(manager.approvalPage(label)?.url).toBe(committed)
        const approval = manager.registerAgentApproval(label, 'fill', {
          error: { code: 'approval_required' },
        })!
        expect(approval.pageUrl).toBe(committed)
        manager.resolveAgentApproval(label, approval.approvalId, false)
      } finally {
        loading.resolve()
        await navigation
      }
    } finally {
      manager.close(label)
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('keeps user takeover resumable while an approval is pending', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    try {
      const approval = manager.registerAgentApproval('workspace-browser', 'fill', {
        error: { code: 'approval_required' },
      })!
      manager.setAgentControlPaused('workspace-browser', true)
      manager.emitAgentState('workspace-browser', 'idle', { action: 'inspect' })
      expect(events.at(-1)?.payload).toMatchObject({ status: 'paused', approval: null })
      manager.setAgentControlPaused('workspace-browser', false)
      expect(events.at(-1)?.payload).toMatchObject({ status: 'needs_user', approval })
      manager.resolveAgentApproval('workspace-browser', approval.approvalId, false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.each(['navigation', 'close'])(
    'cancels the original pending action on browser %s',
    async change => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
      const manager = new EmbeddedBrowserManager(directory)
      const contents = new FakeWebContents()
      manager.attach('workspace-browser', contents as unknown as WebContents)
      await manager.open({
        label: 'workspace-browser',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      try {
        const approval = manager.registerAgentApproval('workspace-browser', 'fill', {
          error: { code: 'approval_required' },
        })!
        const decision = manager.waitForAgentApproval(
          'workspace-browser',
          approval.approvalId,
          new AbortController().signal
        )
        if (change === 'navigation')
          contents.emit('did-start-navigation', {}, 'https://other.test/', false, true)
        else manager.close('workspace-browser')
        await expect(decision).resolves.toBe('cancelled')
        expect(() =>
          manager.resolveAgentApproval('workspace-browser', approval.approvalId, true)
        ).toThrow('not found')
      } finally {
        manager.close('workspace-browser')
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  test('distinguishes host registration from initial navigation completion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-navigation-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    let finishNavigation!: () => void
    contents.loadURL.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finishNavigation = resolve
        })
    )
    manager.attach('workspace-browser', contents as unknown as WebContents)
    const opening = manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: false,
      navigateExisting: true,
    })
    try {
      await vi.waitFor(() => expect(contents.loadURL).toHaveBeenCalled())
      expect(manager.has('workspace-browser')).toBe(true)
      expect(manager.state('workspace-browser').url).toBe('https://example.test/')
      let ready = false
      const completion = manager.waitForNavigation('workspace-browser').then(() => {
        ready = true
      })
      await Promise.resolve()
      expect(ready).toBe(false)
      contents.commitUrl('https://example.test/')
      finishNavigation()
      await completion
      expect(ready).toBe(true)
    } finally {
      finishNavigation?.()
      await opening
      manager.close('workspace-browser')
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('reports failed initial navigation instead of marking the browser ready', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-navigation-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockRejectedValue(new Error('net::ERR_NAME_NOT_RESOLVED (-105)'))
    manager.attach('workspace-browser', contents as unknown as WebContents)
    try {
      await manager.open({
        label: 'workspace-browser',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: false,
        navigateExisting: true,
      })
      await expect(manager.waitForNavigation('workspace-browser')).rejects.toThrow(
        'ERR_NAME_NOT_RESOLVED'
      )
    } finally {
      manager.close('workspace-browser')
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('waits for the target document when native load resolves on the bootstrap document', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-navigation-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockResolvedValue(undefined)
    contents.isLoadingMainFrame.mockReturnValue(true)
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: false,
      navigateExisting: true,
    })
    vi.useFakeTimers()
    try {
      let ready = false
      const completion = manager.waitForNavigation('workspace-browser').then(() => {
        ready = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(ready).toBe(false)
      contents.commitUrl('https://example.test/')
      contents.isLoadingMainFrame.mockReturnValue(false)
      await vi.advanceTimersByTimeAsync(50)
      await completion
      expect(ready).toBe(true)
    } finally {
      vi.useRealTimers()
      manager.close('workspace-browser')
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('authenticates a Smart app browser session before navigating to the runtime', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-auth-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = Object.assign(new FakeWebContents(), { session: electronMocks.browserSession })
    electronMocks.authCookiesGet.mockResolvedValue([{ name: 'dsh-auth-fixture', value: 'private' }])
    contents.loadURL.mockImplementation(async () => {
      expect(electronMocks.authCookiesSet).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'http://127.0.0.1:12345/',
          name: 'dsh-auth-fixture',
          value: 'private',
        })
      )
    })
    manager.attach('smart-app', contents as unknown as WebContents)
    try {
      await manager.open({
        label: 'smart-app',
        url: 'http://127.0.0.1:12345/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      expect(electronMocks.authCookiesGet).toHaveBeenCalledWith({
        url: 'http://127.0.0.1:12345/',
        name: expect.stringMatching(/^dsh-auth-[a-zA-Z0-9_-]{43}$/),
      })
      expect(contents.loadURL).toHaveBeenCalledOnce()
    } finally {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test.each(['will-navigate', 'will-redirect'])(
    'routes wework links from %s inside an embedded page to the host scheme handler',
    async eventName => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-browser-scheme-'))
      const openScheme = vi.fn()
      const manager = new EmbeddedBrowserManager(directory, () => {}, openScheme)
      const contents = Object.assign(new FakeWebContents(), {
        session: electronMocks.browserSession,
      })
      manager.attach('browser-link', contents as unknown as WebContents)
      try {
        await manager.open({
          label: 'browser-link',
          url: 'https://example.test/',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          visible: true,
          navigateExisting: true,
        })
        const event = { preventDefault: vi.fn() }
        contents.emit(eventName, event, 'wework://apps/wegent')

        expect(event.preventDefault).toHaveBeenCalledOnce()
        expect(openScheme).toHaveBeenCalledExactlyOnceWith('wework://apps/wegent')
        expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith('https://example.test/')
      } finally {
        await manager.stop()
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  test('routes wework links opened in a new embedded page', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-scheme-window-'))
    const openScheme = vi.fn()
    const manager = new EmbeddedBrowserManager(directory, () => {}, openScheme)
    const contents = Object.assign(new FakeWebContents(), { session: electronMocks.browserSession })
    manager.attach('browser-window', contents as unknown as WebContents)
    try {
      await manager.open({
        label: 'browser-window',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      const handler = contents.setWindowOpenHandler.mock.calls.at(-1)?.[0]
      expect(handler({ url: 'wework://smart-apps/42' })).toEqual({ action: 'deny' })
      expect(openScheme).toHaveBeenCalledExactlyOnceWith('wework://smart-apps/42')
    } finally {
      await manager.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('applies request headers only to an exact HTTPS origin and path prefix', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    manager.setRequestHeaderRule({
      id: 'plugin:test',
      origins: ['https://auth.example.test'],
      pathPrefixes: ['/login'],
      headers: { Authorization: 'Bearer secret' },
    })
    const listener = electronMocks.browserSession.webRequest.onBeforeSendHeaders.mock.calls[0]?.[0]
    const matching = vi.fn()
    listener(
      {
        url: 'https://auth.example.test/login?service=example',
        requestHeaders: { Accept: 'text/html' },
      },
      matching
    )
    expect(matching).toHaveBeenCalledWith({
      requestHeaders: { Accept: 'text/html', Authorization: 'Bearer secret' },
    })
    const unrelated = vi.fn()
    listener(
      {
        url: 'https://other.example.test/login',
        requestHeaders: { Accept: 'text/html' },
      },
      unrelated
    )
    expect(unrelated).toHaveBeenCalledWith({ requestHeaders: { Accept: 'text/html' } })
    await rm(directory, { recursive: true, force: true })
  })

  test('requires an explicit opt-in before sending request headers over HTTP', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)

    expect(() =>
      manager.setRequestHeaderRule({
        id: 'plugin:insecure-rejected',
        origins: ['http://auth.example.test'],
        pathPrefixes: ['/login'],
        headers: { Authorization: 'Bearer secret' },
      })
    ).toThrow('insecure HTTP is explicitly allowed')

    manager.setRequestHeaderRule({
      id: 'plugin:insecure-allowed',
      origins: ['http://auth.example.test'],
      pathPrefixes: ['/login'],
      headers: { Authorization: 'Bearer secret' },
      allowInsecure: true,
    })
    const listener = electronMocks.browserSession.webRequest.onBeforeSendHeaders.mock.calls[0]?.[0]
    const callback = vi.fn()
    listener(
      {
        url: 'http://auth.example.test/login',
        requestHeaders: { Accept: 'text/html' },
      },
      callback
    )
    expect(callback).toHaveBeenCalledWith({
      requestHeaders: { Accept: 'text/html', Authorization: 'Bearer secret' },
    })
    await rm(directory, { recursive: true, force: true })
  })

  test('owns hidden pages in the shared browser session without encoding a navigation flow', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const contents = new FakeWebContents()
    contents.isLoading.mockReturnValue(false)
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
      contents.emit('did-navigate', {}, url, 403, 'Forbidden')
    })
    electronMocks.createBackgroundWebContents.mockReturnValue(contents)
    const manager = new EmbeddedBrowserManager(directory)

    expect(manager.createBackgroundPage('plugin:test')).toMatchObject({
      id: 'plugin:test',
      url: 'about:blank',
      userAgent: 'Mozilla/5.0 Electron/43.4.1 Chrome/144.0.0.0',
    })
    expect(
      manager.setBackgroundPageUserAgent('plugin:test', 'Mozilla/5.0 Chrome/144.0.0.0')
    ).toMatchObject({
      userAgent: 'Mozilla/5.0 Chrome/144.0.0.0',
    })
    await expect(
      manager.navigateBackgroundPage('plugin:test', 'https://auth.example.test/login')
    ).resolves.toMatchObject({
      id: 'plugin:test',
      url: 'https://auth.example.test/login',
      isLoading: false,
      httpResponseCode: 403,
      httpStatusText: 'Forbidden',
    })
    manager.closeBackgroundPage('plugin:test')

    expect(contents.close).toHaveBeenCalledOnce()
    expect(() => manager.backgroundPageState('plugin:test')).toThrow(
      'Browser background page does not exist'
    )
    await rm(directory, { recursive: true, force: true })
  })

  test('publishes host cursor events and waits for renderer arrival', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))

    const moveSequence = manager.showAgentCursor('workspace-browser', 120, 80)
    const arrival = manager.waitForAgentCursorArrival('workspace-browser', moveSequence)
    manager.notifyAgentCursorArrived('workspace-browser', moveSequence)

    await expect(arrival).resolves.toBe(true)
    manager.hideAgentCursor('workspace-browser')
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'agent-cursor',
          payload: expect.objectContaining({
            label: 'workspace-browser',
            visible: true,
            x: 120,
            y: 80,
            moveSequence,
          }),
        }),
        expect.objectContaining({
          type: 'agent-cursor',
          payload: expect.objectContaining({
            label: 'workspace-browser',
            visible: false,
            moveSequence,
          }),
        }),
      ])
    )
    await rm(directory, { recursive: true, force: true })
  })

  test('settles pending cursor arrival when the browser label changes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    const moveSequence = manager.showAgentCursor('workspace-browser', 120, 80)
    const arrival = manager.waitForAgentCursorArrival('workspace-browser', moveSequence)

    manager.relabel('workspace-browser', 'workspace-browser-task-1')

    await expect(arrival).resolves.toBe(false)
    await rm(directory, { recursive: true, force: true })
  })

  test('skips cursor arrival wait when the embedded browser is hidden', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: false,
      navigateExisting: true,
    })

    const moveSequence = manager.showAgentCursor('workspace-browser', 120, 80)
    await expect(
      manager.waitForAgentCursorArrival('workspace-browser', moveSequence, 50)
    ).resolves.toBe(true)
    await rm(directory, { recursive: true, force: true })
  })

  test('completes a close without a replacement and waits for attachment only on reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    const initialState = await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    let closeCompleted = false
    const closeRequest = manager.requestClose('workspace-browser').then(() => {
      closeCompleted = true
    })
    let reopen: ReturnType<EmbeddedBrowserManager['open']> | undefined
    try {
      await Promise.resolve()

      expect(closeCompleted).toBe(true)
      expect(contents.close).toHaveBeenCalledOnce()
      expect(manager.has('workspace-browser')).toBe(false)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'close-request',
          payload: {
            label: 'workspace-browser',
            nativeLabel: initialState.nativeLabel,
          },
        })
      )

      const replacement = new FakeWebContents()
      replacement.loadURL.mockImplementation(async url => replacement.commitUrl(url))
      let reopenCompleted = false
      reopen = manager
        .open({
          label: 'workspace-browser',
          url: 'https://reopened.example.test/',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          visible: true,
          navigateExisting: true,
        })
        .then(state => {
          reopenCompleted = true
          return state
        })
      await Promise.resolve()
      expect(reopenCompleted).toBe(false)
      expect(replacement.loadURL).not.toHaveBeenCalled()

      manager.attach('workspace-browser', replacement as unknown as WebContents)
      const reopenedState = await reopen

      expect(reopenCompleted).toBe(true)
      expect(replacement.loadURL).toHaveBeenCalledWith('https://reopened.example.test/')
      expect(reopenedState.url).toBe('https://reopened.example.test/')
      expect(reopenedState.nativeLabel).not.toBe(initialState.nativeLabel)
    } finally {
      await manager.stop()
      await closeRequest.catch(() => {})
      await reopen?.catch(() => {})
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('keeps the host cursor visible briefly between adjacent agent actions', async () => {
    vi.useFakeTimers()
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))

    manager.emitAgentState('workspace-browser', 'running', { action: 'click' })
    manager.showAgentCursor('workspace-browser', 120, 80)
    manager.emitAgentState('workspace-browser', 'idle', { action: 'click' })

    expect(events.filter(event => event.type === 'agent-cursor').at(-1)?.payload).toMatchObject({
      visible: true,
    })

    vi.advanceTimersByTime(3_999)
    expect(events.filter(event => event.type === 'agent-cursor').at(-1)?.payload).toMatchObject({
      visible: true,
    })

    vi.advanceTimersByTime(1)
    expect(events.filter(event => event.type === 'agent-cursor').at(-1)?.payload).toMatchObject({
      visible: false,
    })

    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })

  test('cancels a pending cursor hide when another agent action starts', async () => {
    vi.useFakeTimers()
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))

    manager.emitAgentState('workspace-browser', 'running', { action: 'click' })
    manager.showAgentCursor('workspace-browser', 120, 80)
    manager.emitAgentState('workspace-browser', 'idle', { action: 'click' })
    vi.advanceTimersByTime(2_000)

    manager.emitAgentState('workspace-browser', 'running', { action: 'click' })
    vi.advanceTimersByTime(5_000)

    expect(events.filter(event => event.type === 'agent-cursor').at(-1)?.payload).toMatchObject({
      visible: true,
    })

    manager.emitAgentState('workspace-browser', 'idle', { action: 'click' })
    vi.advanceTimersByTime(4_000)
    expect(events.filter(event => event.type === 'agent-cursor').at(-1)?.payload).toMatchObject({
      visible: false,
    })

    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })

  test('pauses active agent control when the user presses the mouse in the page', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    manager.emitAgentState('workspace-browser', 'running', { action: 'waitFor' })

    contents.emit('before-mouse-event', {}, { type: 'mouseDown' })

    expect(manager.isAgentControlPaused('workspace-browser')).toBe(true)
    expect(events.at(-1)).toMatchObject({
      type: 'agent-state',
      payload: {
        label: 'workspace-browser',
        status: 'paused',
      },
    })
    await rm(directory, { recursive: true, force: true })
  })

  test('reloadAndWait stays pending until did-finish-load, rejects on load failure, and rejects when superseded', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    let reloadSettled = false
    const reloadPromise = manager.reloadAndWait('workspace-browser', 1_000).then(() => {
      reloadSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(reloadSettled).toBe(false)
    expect(contents.reload).toHaveBeenCalledTimes(1)
    contents.emit('did-start-navigation', {}, 'https://example.test/', false, true)
    contents.emit('did-redirect-navigation', {}, 'https://example.test/redirected', false, true)
    await Promise.resolve()
    await Promise.resolve()
    expect(reloadSettled).toBe(false)
    contents.emit('did-finish-load')
    await expect(reloadPromise).resolves.toBeUndefined()
    expect(reloadSettled).toBe(true)

    const supersededPromise = manager.reloadAndWait('workspace-browser', 1_000)
    contents.emit('did-start-navigation', {}, 'https://example.test/', false, true)
    contents.emit('did-start-navigation', {}, 'https://other.test/', false, true)
    contents.emit('did-finish-load')
    await expect(supersededPromise).rejects.toThrow('superseded')

    const failedPromise = manager.reloadAndWait('workspace-browser', 1_000)
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.test/', true)
    await expect(failedPromise).rejects.toThrow('ERR_NAME_NOT_RESOLVED')

    const provisionalAborted = manager.reloadAndWait('workspace-browser', 1_000)
    contents.emit('did-fail-provisional-load', {}, -3, 'ERR_ABORTED', 'https://example.test/', true)
    await expect(provisionalAborted).rejects.toThrow('aborted')

    // Cancelled navigation must not invoke loadURL or stop a superseding navigation.
    contents.loadURL.mockClear()
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      manager.navigate('workspace-browser', 'https://cancelled.test/', {
        signal: preAborted.signal,
      })
    ).rejects.toThrow('Browser operation cancelled')
    expect(contents.loadURL).not.toHaveBeenCalled()

    await manager.searchHistory({ text: '', endTimeMs: null, offset: 0, maxResults: 10 })
    await rm(directory, { recursive: true, force: true })
  })

  test('toggles the detached Inspector with a bare F12 keydown', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    const openEvent = emitBeforeInput(contents)

    expect(openEvent.preventDefault).toHaveBeenCalledOnce()
    expect(contents.openDevTools).toHaveBeenCalledWith({ mode: 'detach', activate: true })

    const closeEvent = emitBeforeInput(contents)

    expect(closeEvent.preventDefault).toHaveBeenCalledOnce()
    expect(contents.closeDevTools).toHaveBeenCalledOnce()
    await rm(directory, { recursive: true, force: true })
  })

  test('leaves modified and repeated F12 input to the browser page', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    const events = [
      emitBeforeInput(contents, { shift: true }),
      emitBeforeInput(contents, { isAutoRepeat: true }),
      emitBeforeInput(contents, { type: 'keyUp' }),
    ]

    for (const event of events) expect(event.preventDefault).not.toHaveBeenCalled()
    expect(contents.openDevTools).not.toHaveBeenCalled()
    expect(contents.closeDevTools).not.toHaveBeenCalled()
    await rm(directory, { recursive: true, force: true })
  })

  test('routes panel shortcuts by guest focus independently of active browser aliases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const host = new FakeWebContents()
    const manager = new EmbeddedBrowserManager(
      directory,
      event => events.push(event),
      undefined,
      undefined,
      id => (id === host.id ? 'main' : null)
    )
    const contents = Object.assign(new FakeWebContents(), {
      isFocused: vi.fn(() => true),
      hostWebContents: host,
    })
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const input = {
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
      rightWorkspacePanel: true,
    }
    manager.attach(input.label, contents as unknown as WebContents)
    try {
      const state = await manager.open(input)
      const key = {
        key: 'B',
        code: 'KeyB',
        shift: true,
        meta: process.platform === 'darwin',
        control: process.platform !== 'darwin',
      }
      const closeKey = { ...key, shift: false, key: 'w', code: 'KeyW' }
      const nativeClose = process.platform === 'darwin' || process.platform === 'win32'
      const closeEvents = () => events.filter(event => event.type === 'close-panel-tab-request')
      for (const event of [closeKey, { ...closeKey, isAutoRepeat: true }]) {
        expect(emitBeforeInput(contents, event).preventDefault).toHaveBeenCalledTimes(
          nativeClose ? 1 : 0
        )
      }
      expect(closeEvents().map(event => event.payload)).toEqual(
        nativeClose ? [{ label: input.label, nativeLabel: state.nativeLabel }] : []
      )
      for (const extra of [
        { isComposing: true },
        { shift: true },
        { alt: true },
        { type: 'keyUp' },
      ]) {
        expect(
          emitBeforeInput(contents, { ...closeKey, ...extra }).preventDefault
        ).not.toHaveBeenCalled()
      }
      expect(
        emitBeforeInput(contents, { ...key, isAutoRepeat: true }).preventDefault
      ).toHaveBeenCalledOnce()
      expect(
        emitBeforeInput(contents, { ...key, isComposing: true }).preventDefault
      ).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, key).preventDefault).toHaveBeenCalledOnce()

      manager.setActiveTab(input.label, 'workspace-browser-other')
      expect(manager.state(input.label).visible).toBe(false)
      expect(emitBeforeInput(contents, key).preventDefault).toHaveBeenCalledOnce()
      contents.isFocused.mockReturnValue(false)
      expect(emitBeforeInput(contents, closeKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, key).preventDefault).not.toHaveBeenCalled()
      contents.isFocused.mockReturnValue(true)
      await manager.open({ ...input, rightWorkspacePanel: false })
      expect(emitBeforeInput(contents, closeKey).preventDefault).not.toHaveBeenCalled()
      expect(closeEvents()).toHaveLength(nativeClose ? 1 : 0)
      expect(emitBeforeInput(contents, key).preventDefault).not.toHaveBeenCalled()
      expect(events.filter(event => event.type === 'toggle-panel-request')).toEqual([
        expect.objectContaining({
          payload: { label: input.label, nativeLabel: state.nativeLabel },
        }),
        expect.objectContaining({
          payload: { label: input.label, nativeLabel: state.nativeLabel },
        }),
      ])

      // Native guests must follow the configured shortcut for their owning window.
      await manager.open(input)
      const defaultSidePanelKey = {
        key: process.platform === 'darwin' ? '∫' : 'b',
        code: 'KeyB',
        alt: true,
        meta: process.platform !== 'win32',
        control: process.platform === 'win32',
      }
      manager.setRightPanelShortcut(
        'main',
        process.platform === 'win32' ? 'Control+Alt+B' : 'Alt+Command+B'
      )
      manager.setRightPanelShortcut('another-window', null)
      expect(emitBeforeInput(contents, defaultSidePanelKey).preventDefault).toHaveBeenCalledOnce()
      manager.setRightPanelShortcut('main', 'Control+Alt+L')
      expect(emitBeforeInput(contents, defaultSidePanelKey).preventDefault).not.toHaveBeenCalled()
      const remapped = { key: 'l', code: 'KeyL', alt: true, control: true }
      expect(emitBeforeInput(contents, remapped).preventDefault).toHaveBeenCalledOnce()
      manager.setRightPanelShortcut('main', 'Alt+L')
      expect(
        emitBeforeInput(contents, { ...remapped, control: false }).preventDefault
      ).not.toHaveBeenCalled()
      manager.setRightPanelShortcut('main', null)
      expect(emitBeforeInput(contents, remapped).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, key).preventDefault).toHaveBeenCalledOnce()
      expect(events.filter(event => event.type === 'toggle-panel-request')).toHaveLength(5)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('handles standard browser shortcuts inside focused guests and routes focused reload', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const hostFocus = vi.fn()
    const hostWebContents = {
      id: 42,
      focus: hostFocus,
      isDestroyed: () => false,
    } as unknown as WebContents
    const contents = new FakeWebContents()
    const isFocused = vi.fn(() => true)
    ;(contents as unknown as { isFocused: ReturnType<typeof vi.fn> }).isFocused = isFocused
    ;(contents as unknown as { hostWebContents: WebContents }).hostWebContents = hostWebContents
    ;(
      contents as unknown as { reloadIgnoringCache: ReturnType<typeof vi.fn> }
    ).reloadIgnoringCache = vi.fn()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser-shortcuts', contents as unknown as WebContents)
    try {
      const state = await manager.open({
        label: 'workspace-browser-shortcuts',
        url: 'https://example.test/page',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        rightWorkspacePanel: true,
        visible: true,
        pageFindEnabled: true,
      })
      const mod = {
        meta: process.platform === 'darwin',
        control: process.platform !== 'darwin',
      }
      // Reload and hard reload directly target the guest.
      expect(
        emitBeforeInput(contents, { ...mod, key: 'r', code: 'KeyR' }).preventDefault
      ).toHaveBeenCalledOnce()
      expect(contents.reload).toHaveBeenCalledOnce()
      expect(
        emitBeforeInput(contents, { ...mod, shift: true, key: 'R', code: 'KeyR' }).preventDefault
      ).toHaveBeenCalledOnce()
      expect(
        (contents as unknown as { reloadIgnoringCache: ReturnType<typeof vi.fn> })
          .reloadIgnoringCache
      ).toHaveBeenCalledOnce()

      // Page find has its own focus-aware route. Other chrome shortcuts use the generic route.
      const shortcutEvents = () =>
        events
          .filter(event => event.type === 'browser-shortcut-request')
          .map(event => event.payload)
      hostFocus.mockClear()
      for (const input of [
        { ...mod, key: 'f', code: 'KeyF' },
        { ...mod, key: 'l', code: 'KeyL' },
        { ...mod, key: 'd', code: 'KeyD' },
        { ...mod, key: 't', code: 'KeyT' },
      ]) {
        expect(emitBeforeInput(contents, input).preventDefault).toHaveBeenCalledOnce()
      }
      expect(hostFocus).toHaveBeenCalledTimes(4)
      expect(
        events.filter(event => event.type === 'find-request').map(event => event.payload)
      ).toEqual([
        { label: 'workspace-browser-shortcuts', nativeLabel: state.nativeLabel, action: 'open' },
      ])

      // Reopen, zoom, and tab-switch shortcuts emit without stealing focus from the webpage.
      hostFocus.mockClear()
      for (const input of [
        { ...mod, shift: true, key: 'T', code: 'KeyT' },
        { ...mod, key: '=', code: 'Equal' },
        { ...mod, key: '-', code: 'Minus' },
        { ...mod, key: '0', code: 'Digit0' },
        { ...mod, key: '2', code: 'Digit2' },
        { ...mod, key: '9', code: 'Digit9' },
      ]) {
        expect(emitBeforeInput(contents, input).preventDefault).toHaveBeenCalledOnce()
      }
      expect(hostFocus).not.toHaveBeenCalled()
      expect(shortcutEvents()).toEqual(
        [
          'focus-address',
          'bookmark',
          'new-tab',
          'reopen-tab',
          'zoom-in',
          'zoom-out',
          'zoom-reset',
          'select-tab-2',
          'select-tab-last',
        ].map(action => ({
          label: 'workspace-browser-shortcuts',
          nativeLabel: state.nativeLabel,
          action,
        }))
      )

      // view-source popup tabs are allowed only for http/https URLs.
      manager.requestPopupTab('workspace-browser-shortcuts', 'view-source:https://example.test/a')
      manager.requestPopupTab('workspace-browser-shortcuts', 'view-source:file:///etc/passwd')
      const popups = events.filter(event => event.type === 'popup').map(event => event.payload)
      expect(popups).toEqual([
        expect.objectContaining({
          url: 'view-source:https://example.test/a',
          origin: 'https://example.test',
        }),
      ])

      // Save-page filename sanitization strips dotfiles, reserved device names, and unsafe control/BiDi chars.
      expect(sanitizePageFilename('. .bashrc')).toBe('bashrc')
      expect(sanitizePageFilename('...   .hidden')).toBe('hidden')
      expect(sanitizePageFilename('foo. .')).toBe('foo')
      expect(sanitizePageFilename('CON')).toBe('_CON')
      expect(sanitizePageFilename('a\x7f\u202eb')).toBe('a__b')
      expect(sanitizePageFilename(`${'a'.repeat(79)}😀`)).toBe(`${'a'.repeat(79)}😀`)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('forwards page-find shortcuts from focused visible browser guests and focuses host', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const host = Object.assign(new FakeWebContents(), { focus: vi.fn() })
    let annotating = false
    const manager = new EmbeddedBrowserManager(
      directory,
      event => events.push(event),
      undefined,
      undefined,
      undefined,
      label => annotating && label === input.label
    )
    const contents = Object.assign(new FakeWebContents(), {
      isFocused: vi.fn(() => true),
      hostWebContents: host,
    })
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const input = {
      label: 'workspace-browser-collaboration-1',
      url: 'https://example.com',
      bounds: { x: 0, y: 0, width: 640, height: 480 },
      visible: true,
      navigateExisting: true,
      rightWorkspacePanel: false,
      pageFindEnabled: true,
    }
    manager.attach(input.label, contents as unknown as WebContents)
    try {
      const state = await manager.open(input)
      const isMac = process.platform === 'darwin'
      const findKey = {
        key: 'f',
        code: 'KeyF',
        meta: isMac,
        control: !isMac,
      }
      const nextKey = {
        key: 'g',
        code: 'KeyG',
        meta: isMac,
        control: !isMac,
      }
      const previousKey = { ...nextKey, shift: true }
      const escape = { key: 'Escape', code: 'Escape' }
      const findEvents = () => events.filter(event => event.type === 'find-request')

      for (const open of [false, true]) {
        manager.setFindOpen(input.label, open, true)
        annotating = true
        for (const key of [findKey, nextKey, previousKey, escape, { key: 'F3', code: 'F3' }]) {
          expect(emitBeforeInput(contents, key).preventDefault).not.toHaveBeenCalled()
        }
        expect(host.focus).not.toHaveBeenCalled()
        expect(findEvents()).toHaveLength(0)
        annotating = false
        expect(
          emitBeforeInput(contents, { ...findKey, isAutoRepeat: true }).preventDefault
        ).toHaveBeenCalledOnce()
      }
      manager.setFindOpen(input.label, false, false)
      expect(emitBeforeInput(contents, findKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      expect(host.focus).not.toHaveBeenCalled()
      manager.setFindOpen(input.label, false, true)

      // The page owns Escape and match navigation while page find is closed.
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, nextKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, previousKey).preventDefault).not.toHaveBeenCalled()
      if (!isMac) {
        expect(
          emitBeforeInput(contents, { key: 'F3', code: 'F3' }).preventDefault
        ).not.toHaveBeenCalled()
      }

      expect(emitBeforeInput(contents, findKey).preventDefault).toHaveBeenCalledOnce()
      expect(
        emitBeforeInput(contents, { ...findKey, isAutoRepeat: true }).preventDefault
      ).toHaveBeenCalledOnce()
      manager.setFindOpen(input.label, true, true)
      expect(emitBeforeInput(contents, nextKey).preventDefault).toHaveBeenCalledOnce()
      expect(
        emitBeforeInput(contents, { ...nextKey, isAutoRepeat: true }).preventDefault
      ).toHaveBeenCalledOnce()
      expect(emitBeforeInput(contents, previousKey).preventDefault).toHaveBeenCalledOnce()
      expect(contents.hostWebContents.focus).toHaveBeenCalledTimes(1)

      const expectedFindEvents = [
        { label: input.label, nativeLabel: state.nativeLabel, action: 'open' },
        { label: input.label, nativeLabel: state.nativeLabel, action: 'next' },
        { label: input.label, nativeLabel: state.nativeLabel, action: 'previous' },
      ]
      if (!isMac) {
        expect(
          emitBeforeInput(contents, { key: 'F3', code: 'F3' }).preventDefault
        ).toHaveBeenCalledOnce()
        expect(
          emitBeforeInput(contents, { key: 'F3', code: 'F3', shift: true }).preventDefault
        ).toHaveBeenCalledOnce()
        expectedFindEvents.push(
          { label: input.label, nativeLabel: state.nativeLabel, action: 'next' },
          { label: input.label, nativeLabel: state.nativeLabel, action: 'previous' }
        )
      } else {
        expect(
          emitBeforeInput(contents, { key: 'F3', code: 'F3' }).preventDefault
        ).not.toHaveBeenCalled()
      }
      expect(emitBeforeInput(contents, escape).preventDefault).toHaveBeenCalledOnce()
      expect(
        emitBeforeInput(contents, { ...escape, isAutoRepeat: true }).preventDefault
      ).toHaveBeenCalledOnce()
      expectedFindEvents.push({
        label: input.label,
        nativeLabel: state.nativeLabel,
        action: 'close',
      })
      expect(findEvents().map(event => event.payload)).toEqual(expectedFindEvents)
      expect(contents.hostWebContents.focus).toHaveBeenCalledTimes(1)
      manager.setFindOpen(input.label, false, true)
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      manager.setFindOpen(input.label, true, true)
      for (const extra of [
        { isComposing: true },
        { shift: true },
        { alt: true },
        { meta: true },
        { control: true },
        { type: 'keyUp' },
      ]) {
        expect(
          emitBeforeInput(contents, { ...escape, ...extra }).preventDefault
        ).not.toHaveBeenCalled()
      }

      for (const extra of [
        { isComposing: true },
        { shift: true },
        { alt: true },
        { type: 'keyUp' },
      ]) {
        expect(
          emitBeforeInput(contents, { ...findKey, ...extra }).preventDefault
        ).not.toHaveBeenCalled()
      }
      for (const extra of [{ isComposing: true }, { alt: true }, { type: 'keyUp' }]) {
        expect(
          emitBeforeInput(contents, { ...nextKey, ...extra }).preventDefault
        ).not.toHaveBeenCalled()
      }

      manager.setBounds(input.label, input.bounds, false)
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, findKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, nextKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, previousKey).preventDefault).not.toHaveBeenCalled()

      manager.setBounds(input.label, input.bounds, true)
      contents.isFocused.mockReturnValue(false)
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, findKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, nextKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, previousKey).preventDefault).not.toHaveBeenCalled()

      contents.isFocused.mockReturnValue(true)
      await manager.open({ ...input, pageFindEnabled: false })
      expect(emitBeforeInput(contents, escape).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, findKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, nextKey).preventDefault).not.toHaveBeenCalled()
      expect(emitBeforeInput(contents, previousKey).preventDefault).not.toHaveBeenCalled()
      expect(findEvents()).toHaveLength(expectedFindEvents.length)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('prefers configured right-panel shortcuts over page find in focused guests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const host = new FakeWebContents()
    const manager = new EmbeddedBrowserManager(
      directory,
      event => events.push(event),
      undefined,
      undefined,
      id => (id === host.id ? 'main' : null)
    )
    const contents = Object.assign(new FakeWebContents(), {
      isFocused: vi.fn(() => true),
      hostWebContents: host,
    })
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const input = {
      label: 'workspace-browser-panel-find',
      url: 'https://example.com',
      bounds: { x: 0, y: 0, width: 640, height: 480 },
      visible: true,
      navigateExisting: true,
      rightWorkspacePanel: true,
      pageFindEnabled: true,
    }
    manager.attach(input.label, contents as unknown as WebContents)
    try {
      const state = await manager.open(input)
      const isMac = process.platform === 'darwin'
      const findKey = {
        key: 'f',
        code: 'KeyF',
        meta: isMac,
        control: !isMac,
      }
      const nextKey = {
        key: 'g',
        code: 'KeyG',
        meta: isMac,
        control: !isMac,
      }
      const findEvents = () => events.filter(event => event.type === 'find-request')
      const toggleEvents = () => events.filter(event => event.type === 'toggle-panel-request')

      manager.setRightPanelShortcut('main', isMac ? 'Command+F' : 'Control+F')
      expect(emitBeforeInput(contents, findKey).preventDefault).toHaveBeenCalledOnce()
      expect(findEvents()).toHaveLength(0)
      expect(toggleEvents().map(event => event.payload)).toEqual([
        { label: input.label, nativeLabel: state.nativeLabel },
      ])

      manager.setRightPanelShortcut('main', isMac ? 'Command+G' : 'Control+G')
      expect(emitBeforeInput(contents, nextKey).preventDefault).toHaveBeenCalledOnce()
      expect(findEvents()).toHaveLength(0)
      expect(toggleEvents()).toHaveLength(2)

      manager.setRightPanelShortcut('main', null)
      expect(emitBeforeInput(contents, findKey).preventDefault).toHaveBeenCalledOnce()
      expect(emitBeforeInput(contents, nextKey).preventDefault).not.toHaveBeenCalled()
      manager.setFindOpen(input.label, true, true)
      expect(emitBeforeInput(contents, nextKey).preventDefault).toHaveBeenCalledOnce()
      expect(findEvents().map(event => event.payload)).toEqual([
        { label: input.label, nativeLabel: state.nativeLabel, action: 'open' },
        { label: input.label, nativeLabel: state.nativeLabel, action: 'next' },
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('shows the browser context menu and routes its actions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    contents.emit(
      'context-menu',
      {},
      {
        x: 80,
        y: 120,
        isEditable: false,
        formControlType: 'none',
        mediaType: 'none',
        linkURL: '',
        srcURL: '',
        selectionText: '',
      }
    )

    const items = electronMocks.menuBuildFromTemplate.mock.calls.at(-1)?.[0] as Array<{
      click?: () => void
      enabled?: boolean
      label?: string
      type?: string
    }>
    expect(items.map(item => item.label ?? item.type)).toEqual([
      '快速评论',
      '评论',
      'separator',
      '返回',
      '前进',
      '重新加载',
      'separator',
      '网页存储为...',
      '打印...',
      'separator',
      '查看网页源代码',
      '检查',
    ])
    expect(items[3]).toMatchObject({ enabled: false })
    expect(items[4]).toMatchObject({ enabled: false })
    expect(electronMocks.menuPopup).toHaveBeenCalledOnce()

    items[0].click?.()
    items[1].click?.()
    items[5].click?.()
    items[11].click?.()

    expect(contents.reload).toHaveBeenCalledOnce()
    expect(contents.inspectElement).toHaveBeenCalledWith(80, 120)
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'annotation-request',
          payload: expect.objectContaining({
            label: 'workspace-browser',
            mode: 'quick',
            x: 80,
            y: 120,
          }),
        }),
        expect.objectContaining({
          type: 'annotation-request',
          payload: expect.objectContaining({
            label: 'workspace-browser',
            mode: 'batch',
            x: 80,
            y: 120,
          }),
        }),
      ])
    )
    await rm(directory, { recursive: true, force: true })
  })

  test('shows link and image Save As actions while omitting navigation for non-plain browser context', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const downloadPolicy = {
      apply: vi.fn(),
      downloadUrlAs: vi.fn(),
      downloadsFolder: vi.fn(),
    }
    const manager = new EmbeddedBrowserManager(directory, undefined, undefined, downloadPolicy)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    contents.emit(
      'context-menu',
      {},
      {
        x: 20,
        y: 30,
        isEditable: false,
        formControlType: 'none',
        mediaType: 'none',
        linkURL: 'https://example.test/linked',
        srcURL: '',
        selectionText: '',
      }
    )

    const linkItems = electronMocks.menuBuildFromTemplate.mock.calls.at(-1)?.[0] as Array<{
      click?: () => void
      label?: string
      type?: string
    }>
    expect(linkItems.map(item => item.label ?? item.type)).toEqual([
      '快速评论',
      '评论',
      'separator',
      '在新标签页中打开链接',
      '在新窗口中打开链接',
      '在外部浏览器中打开',
      'separator',
      '复制链接地址',
      'separator',
      '链接存储为...',
      'separator',
      '检查',
    ])
    linkItems.find(item => item.label === '链接存储为...')?.click?.()
    expect(downloadPolicy.downloadUrlAs).toHaveBeenCalledWith(
      contents,
      'https://example.test/linked'
    )

    contents.emit(
      'context-menu',
      {},
      {
        x: 24,
        y: 44,
        isEditable: false,
        formControlType: 'none',
        mediaType: 'image',
        linkURL: '',
        srcURL: 'https://example.test/photo.png',
        selectionText: '',
      }
    )
    const imageItems = electronMocks.menuBuildFromTemplate.mock.calls.at(-1)?.[0] as Array<{
      click?: () => void
      label?: string
      type?: string
    }>
    expect(imageItems.map(item => item.label ?? item.type)).toEqual([
      '快速评论',
      '评论',
      'separator',
      '添加图片到对话草稿',
      '在新标签页中打开图片',
      '图片存储为...',
      '复制图片',
      '复制图片地址',
      'separator',
      '检查',
    ])
    imageItems.find(item => item.label === '图片存储为...')?.click?.()
    expect(downloadPolicy.downloadUrlAs).toHaveBeenCalledWith(
      contents,
      'https://example.test/photo.png'
    )
    await rm(directory, { recursive: true, force: true })
  })

  test('routes a popup to the current logical label and native browser identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    const nativeLabel = manager.state('workspace-browser').nativeLabel
    manager.relabel('workspace-browser', 'workspace-browser-task-1')

    const windowOpenHandler = contents.setWindowOpenHandler.mock.calls[0]?.[0] as
      | ((details: { url: string }) => { action: string })
      | undefined
    expect(windowOpenHandler?.({ url: 'https://example.test/linked-page' })).toEqual({
      action: 'deny',
    })

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'popup',
        payload: expect.objectContaining({
          parentLabel: 'workspace-browser-task-1',
          parentNativeLabel: nativeLabel,
          strategy: 'new-tab',
          url: 'https://example.test/linked-page',
        }),
      })
    )
    await rm(directory, { recursive: true, force: true })
  })

  test('ignores page state events from a replaced browser with the same label', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const previousContents = new FakeWebContents()
    previousContents.loadURL.mockImplementation(async url => {
      previousContents.commitUrl(url)
    })
    manager.attach('workspace-browser', previousContents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://previous.example/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    manager.close('workspace-browser')
    const currentContents = new FakeWebContents()
    currentContents.loadURL.mockImplementation(async url => {
      currentContents.commitUrl(url)
    })
    manager.attach('workspace-browser', currentContents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://current.example/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    events.length = 0

    previousContents.emit('did-stop-loading')
    expect(events).toEqual([])

    currentContents.emit('did-stop-loading')
    expect(events).toEqual([
      expect.objectContaining({
        type: 'page-state',
        payload: expect.objectContaining({
          label: 'workspace-browser',
          url: 'https://current.example/',
        }),
      }),
    ])
    await rm(directory, { recursive: true, force: true })
  })

  test('orders annotation updates across guest replacement and tab transfers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browser-annotation-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const label = 'workspace-browser'
    const source = 'workspace-browser-source'
    const manager: EmbeddedBrowserManager = new EmbeddedBrowserManager(
      directory,
      undefined,
      undefined,
      undefined,
      undefined,
      key => annotations.isActive(key),
      (key, next) => (next ? annotations.moveLabel(key, next) : annotations.closeLabel(key))
    )
    const annotations = new BrowserAnnotationController({ browser: manager, publish: vi.fn() })
    const attach = async (key: string) => {
      const contents = Object.assign(new FakeWebContents(), { send: vi.fn() })
      const url = 'https://example.test/'
      contents.loadURL.mockImplementation(async address => contents.commitUrl(address))
      manager.attach(key, contents as unknown as WebContents)
      await manager.open({
        label: key,
        url,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })
      annotations.handleRuntimeEvent(contents.id, {
        type: 'runtime-ready',
        pageSessionId: String(contents.id),
        pageUrl: url,
      })
    }
    try {
      await attach(source)
      await attach(label)
      annotations.start(label, 'batch')
      let previous = annotations.state(label)
      for (const transfer of [false, true]) {
        if (transfer) {
          manager.close(label)
          manager.relabel(source, label)
        } else await attach(label)
        const ready = annotations.state(label)
        expect(ready.mode).toBe('off')
        expect(ready.scope?.pageSessionId).not.toBe(previous.scope?.pageSessionId)
        expect(ready.runtimeRevision).toBeGreaterThan(previous.runtimeRevision)
        annotations.start(label, 'batch')
        const active = annotations.state(label)
        expect(active.mode).toBe('batch')
        expect(active.runtimeRevision).toBeGreaterThan(ready.runtimeRevision)
        annotations.stop(label)
        previous = annotations.state(label)
        expect(previous.mode).toBe('off')
        expect(previous.runtimeRevision).toBeGreaterThan(active.runtimeRevision)
      }
    } finally {
      await manager.stop()
    }
  })

  test('replaces an attached browser and ignores a stale identity-scoped close', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const previousContents = new FakeWebContents()
    previousContents.loadURL.mockImplementation(async url => {
      previousContents.commitUrl(url)
    })
    manager.attach('smart-app:test', previousContents as unknown as WebContents)
    const previousState = await manager.open({
      label: 'smart-app:test',
      url: 'https://previous.example/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    const currentContents = new FakeWebContents()
    currentContents.loadURL.mockImplementation(async url => {
      currentContents.commitUrl(url)
    })
    manager.attach('smart-app:test', currentContents as unknown as WebContents)
    const currentState = await manager.open({
      label: 'smart-app:test',
      url: 'https://current.example/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    expect(previousContents.close).toHaveBeenCalledOnce()
    expect(currentState.nativeLabel).not.toBe(previousState.nativeLabel)
    const targets = [{ label: 'smart-app:test', nativeLabel: previousState.nativeLabel }]
    const siblings = [new FakeWebContents(), new FakeWebContents()]
    for (const [index, sibling] of siblings.entries()) {
      const label = 'sibling-' + index
      manager.attach(label, sibling as unknown as WebContents)
      const state = await manager.open({
        label,
        url: 'https://sibling.example/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: false,
        navigateExisting: true,
      })
      targets.push({ label, nativeLabel: state.nativeLabel })
    }
    const decisions = targets.map(({ label }) => {
      const approval = manager.registerAgentApproval(label, 'fill', {
        error: { code: 'approval_required' },
      })!
      return manager.waitForAgentApproval(label, approval.approvalId, new AbortController().signal)
    })
    const beforeClose = events.length
    manager.closeMany(targets)
    manager.closeMany(targets)
    await expect(Promise.all(decisions.slice(1))).resolves.toEqual(['cancelled', 'cancelled'])
    for (const sibling of siblings) expect(sibling.close).toHaveBeenCalledOnce()
    expect(events.slice(beforeClose)).toMatchObject([
      { type: 'agent-state', payload: { status: 'closed', labels: ['sibling-0', 'sibling-1'] } },
    ])
    expect(currentContents.close).not.toHaveBeenCalled()
    manager.close('smart-app:test', previousState.nativeLabel)
    expect(manager.agentApprovalStates()).toMatchObject([
      { label: 'smart-app:test', status: 'needs_user' },
    ])
    expect(manager.state('smart-app:test')).toMatchObject({
      nativeLabel: currentState.nativeLabel,
      url: 'https://current.example/',
    })

    manager.close('smart-app:test', currentState.nativeLabel)
    await expect(decisions[0]).resolves.toBe('cancelled')
    expect(manager.agentApprovalStates()).toEqual([])
    expect(currentContents.close).toHaveBeenCalledOnce()
    await rm(directory, { recursive: true, force: true })
  })

  test('keeps existing browser routes valid after relabeling a browser entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const events: BrowserHostEvent[] = []
    const manager = new EmbeddedBrowserManager(directory, event => events.push(event))
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const temporaryLabel = 'workspace-browser-blank-1'
    const taskLabel = 'workspace-browser-task-1'
    manager.attach(temporaryLabel, contents as unknown as WebContents)
    await manager.open({
      label: temporaryLabel,
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    manager.setActiveTab(temporaryLabel, temporaryLabel)
    manager.setActiveTab('workspace-browser', temporaryLabel)
    manager.setAgentControlPaused(temporaryLabel, true)

    manager.relabel(temporaryLabel, taskLabel)
    expect(
      events.some(
        event =>
          event.type === 'agent-state' &&
          event.payload.label === temporaryLabel &&
          event.payload.status === 'closed'
      )
    ).toBe(true)
    expect(manager.agentApprovalStates()).toMatchObject([{ label: taskLabel, status: 'paused' }])

    expect(manager.activeLabel(temporaryLabel)).toBe(taskLabel)
    expect(manager.activeLabel('workspace-browser')).toBe(taskLabel)
    expect(manager.state(manager.activeLabel(temporaryLabel))).toMatchObject({
      label: taskLabel,
      url: 'https://example.test/',
    })

    contents.close()
    expect(manager.has(taskLabel)).toBe(false)
    expect(manager.agentApprovalStates()).toEqual([])
    expect(events.filter(event => event.type === 'agent-state').at(-1)?.payload).toMatchObject({
      label: taskLabel,
      status: 'closed',
    })
    await rm(directory, { recursive: true, force: true })
  })

  test('removes active tab routes that point to a closed browser', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const firstTaskLabel = 'workspace-browser-task-1'
    const secondTaskLabel = 'workspace-browser-task-2'
    manager.attach(secondTaskLabel, contents as unknown as WebContents)
    await manager.open({
      label: secondTaskLabel,
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    manager.setActiveTab(firstTaskLabel, secondTaskLabel)

    manager.close(secondTaskLabel)

    expect(manager.activeLabel(firstTaskLabel)).toBe(firstTaskLabel)
    await rm(directory, { recursive: true, force: true })
  })

  test('settles a pending target open when relabeling an attached browser', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const temporaryLabel = 'workspace-browser-blank-1'
    const taskLabel = 'workspace-browser-task-1'
    manager.attach(temporaryLabel, contents as unknown as WebContents)
    await manager.open({
      label: temporaryLabel,
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    const pendingOpen = manager.open({
      label: taskLabel,
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: false,
    })

    manager.relabel(temporaryLabel, taskLabel)

    await expect(pendingOpen).resolves.toMatchObject({
      label: taskLabel,
      url: 'https://example.test/',
    })
    manager.close(taskLabel)
    await rm(directory, { recursive: true, force: true })
  })

  test('clears migrated label state when the attached web contents is destroyed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    const temporaryLabel = 'workspace-browser-blank-1'
    const taskLabel = 'workspace-browser-task-1'
    manager.attach(temporaryLabel, contents as unknown as WebContents)
    await manager.open({
      label: temporaryLabel,
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })
    manager.setAgentControlPaused(temporaryLabel, true)
    manager.emitAgentState(temporaryLabel, 'running')
    manager.showAgentCursor(temporaryLabel, 120, 80)
    const approvalResult = {
      error: { code: 'approval_required' },
      approval: { actionKind: 'click' },
    }
    const approval = manager.registerAgentApproval(temporaryLabel, 'click', approvalResult)
    expect(approval).not.toBeNull()
    manager.resolveAgentApproval(temporaryLabel, approval?.approvalId ?? '', true)
    manager.relabel(temporaryLabel, taskLabel)

    contents.close()

    const internals = manager as unknown as {
      agentActive: Set<string>
      agentCursorStates: Map<string, unknown>
    }
    expect(manager.has(taskLabel)).toBe(false)
    expect(manager.isAgentControlPaused(taskLabel)).toBe(false)
    expect(() => manager.resolveAgentApproval(taskLabel, approval!.approvalId, true)).toThrow(
      'not found'
    )
    expect(internals.agentActive.has(taskLabel)).toBe(false)
    expect(internals.agentCursorStates.has(taskLabel)).toBe(false)
    await rm(directory, { recursive: true, force: true })
  })

  test('captures an embedded browser through Electron before using the CDP fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    contents.capturePage.mockResolvedValue({
      isEmpty: () => false,
      toDataURL: () => 'data:image/png;base64,native-embedded-browser',
    })
    contents.debugger.sendCommand.mockRejectedValue(new Error('UnknownVizError'))
    manager.attach('smart-app:test', contents as unknown as WebContents)

    await manager.open({
      label: 'smart-app:test',
      url: 'http://127.0.0.1:3080/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    await expect(manager.capture('smart-app:test')).resolves.toBe(
      'data:image/png;base64,native-embedded-browser'
    )
    expect(contents.capturePage).toHaveBeenCalledOnce()
    expect(contents.debugger.sendCommand).not.toHaveBeenCalled()
    await rm(directory, { recursive: true, force: true })
  })

  test('sends a focused native click to the embedded browser', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    const manager = new EmbeddedBrowserManager(directory)
    const contents = new FakeWebContents()
    contents.loadURL.mockImplementation(async url => {
      contents.commitUrl(url)
    })
    manager.attach('workspace-browser', contents as unknown as WebContents)
    await manager.open({
      label: 'workspace-browser',
      url: 'https://example.test/',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visible: true,
      navigateExisting: true,
    })

    await manager.clickAt('workspace-browser', 120.4, 48.6)

    expect(contents.focus).toHaveBeenCalledOnce()
    expect(contents.sendInputEvent.mock.calls).toEqual([
      [{ type: 'mouseMove', x: 120, y: 49 }],
      [{ type: 'mouseDown', x: 120, y: 49, button: 'left', clickCount: 1 }],
      [{ type: 'mouseUp', x: 120, y: 49, button: 'left', clickCount: 1 }],
    ])
    await rm(directory, { recursive: true, force: true })
  })

  test.each(['beforeDispatch', 'afterMove', 'unchanged'] as const)(
    'rechecks the hit target for an approved native click (%s)',
    async change => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-browser-native-approval-'))
      try {
        const manager = new EmbeddedBrowserManager(directory)
        const contents = new FakeWebContents()
        contents.loadURL.mockImplementation(async url => contents.commitUrl(url))
        manager.attach('workspace-browser', contents as unknown as WebContents)
        await manager.open({
          label: 'workspace-browser',
          url: 'https://example.test/',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          visible: true,
          navigateExisting: true,
        })
        let node = 1
        contents.getZoomFactor.mockReturnValue(2)
        contents.debugger.sendCommand.mockImplementation(async method => {
          if (method === 'DOM.getNodeForLocation')
            return { backendNodeId: node, frameId: 'fixture-frame' }
          return {}
        })
        const expected = await manager.inspectNativeClickTarget('workspace-browser', 160, 80)
        expect(contents.debugger.sendCommand).toHaveBeenCalledWith('DOM.getNodeForLocation', {
          x: 80,
          y: 40,
        })
        if (change === 'beforeDispatch') node = 2
        if (change === 'afterMove') {
          contents.sendInputEvent.mockImplementation(event => {
            if (event.type === 'mouseMove') node = 2
          })
        }
        const click = manager.clickAt('workspace-browser', 160, 80, expected)
        if (change === 'unchanged') {
          await click
          expect(contents.sendInputEvent.mock.calls.map(([event]) => event.type)).toEqual([
            'mouseMove',
            'mouseDown',
            'mouseUp',
          ])
        } else {
          await expect(click).rejects.toMatchObject({ code: 'approval_target_changed' })
          expect(
            contents.sendInputEvent.mock.calls.some(
              ([event]) => event.type === 'mouseDown' || event.type === 'mouseUp'
            )
          ).toBe(false)
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  test.each(['missing', 'changedDuringCommit', 'unchanged'] as const)(
    'validates the approved file input at the actual upload boundary (%s)',
    async change => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-browser-upload-approval-'))
      try {
        const manager = new EmbeddedBrowserManager(directory)
        const contents = new FakeWebContents()
        contents.loadURL.mockImplementation(async url => contents.commitUrl(url))
        manager.attach('workspace-browser', contents as unknown as WebContents)
        await manager.open({
          label: 'workspace-browser',
          url: 'https://example.test/',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          visible: true,
          navigateExisting: true,
        })
        let node = 2
        let backendNodeId = 41
        contents.debugger.sendCommand.mockImplementation(async method => {
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
          if (method === 'DOM.querySelector') return { nodeId: node }
          if (method === 'DOM.describeNode')
            return { node: { nodeName: 'INPUT', attributes: ['type', 'file'], backendNodeId } }
          return {}
        })
        const expected = await manager.inspectUploadTarget('workspace-browser', '#fixture')
        if (change === 'missing') node = 0
        const files = [join(directory, 'fixture.txt')]
        const upload = manager.uploadFiles(
          'workspace-browser',
          '#fixture',
          files,
          expected,
          async () => {
            // A fresh frontend node ID may refer to the same backend node.
            node = 3
            if (change === 'changedDuringCommit') backendNodeId = 42
          }
        )
        if (change === 'unchanged') {
          await expect(upload).resolves.toEqual({ selector: '#fixture' })
          expect(contents.debugger.sendCommand).toHaveBeenCalledWith('DOM.setFileInputFiles', {
            files,
            nodeId: 3,
          })
        } else {
          await expect(upload).rejects.toMatchObject({ code: 'approval_target_changed' })
          expect(
            contents.debugger.sendCommand.mock.calls.some(
              ([method]) => method === 'DOM.setFileInputFiles'
            )
          ).toBe(false)
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  test('waits for browser layout to settle before verifying a detached Inspector', async () => {
    vi.useFakeTimers()
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    try {
      const manager = new EmbeddedBrowserManager(directory)
      const contents = new FakeWebContents()
      contents.loadURL.mockImplementation(async url => {
        contents.commitUrl(url)
      })
      manager.attach('workspace-browser', contents as unknown as WebContents)
      await manager.open({
        label: 'workspace-browser',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })

      const verification = manager.verifyDetachedInspector('workspace-browser')
      setTimeout(() => {
        manager.setBounds('workspace-browser', { x: 0, y: 0, width: 801, height: 600 }, true)
      }, 600)
      await vi.advanceTimersByTimeAsync(2_500)

      await expect(verification).resolves.toMatchObject({
        beforeFrame: [0, 0, 801, 600],
        afterFrame: [0, 0, 801, 600],
        visible: true,
        closedVisible: false,
      })
      expect(contents.openDevTools).toHaveBeenCalledWith({ mode: 'detach', activate: true })
      expect(contents.closeDevTools).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('allows a detached Inspector to finish a slow native startup', async () => {
    vi.useFakeTimers()
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-manager-'))
    try {
      const manager = new EmbeddedBrowserManager(directory)
      const contents = new FakeWebContents()
      let inspectorOpened = false
      contents.loadURL.mockImplementation(async url => {
        contents.commitUrl(url)
      })
      contents.openDevTools.mockImplementation(() => {
        setTimeout(() => {
          inspectorOpened = true
        }, 6_000)
      })
      contents.isDevToolsOpened.mockImplementation(() => inspectorOpened)
      contents.closeDevTools.mockImplementation(() => {
        inspectorOpened = false
      })
      manager.attach('workspace-browser', contents as unknown as WebContents)
      await manager.open({
        label: 'workspace-browser',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })

      const verification = manager.verifyDetachedInspector('workspace-browser')
      await vi.advanceTimersByTimeAsync(8_000)

      await expect(verification).resolves.toMatchObject({
        visible: true,
        closedVisible: false,
      })
      expect(contents.openDevTools).toHaveBeenCalledOnce()
      expect(contents.closeDevTools).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('applies the download target policy before tracking embedded browser downloads', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-browser-download-'))
    const downloadsDir = join(directory, 'downloads')
    const events: BrowserHostEvent[] = []
    const policy = new DownloadTargetPolicy({
      defaultDownloadsDirectory: () => downloadsDir,
    })
    await policy.prepare()
    try {
      const manager = new EmbeddedBrowserManager(
        directory,
        event => events.push(event),
        undefined,
        policy
      )
      const contents = new FakeWebContents()
      contents.loadURL.mockImplementation(async url => {
        contents.commitUrl(url)
      })
      manager.attach('workspace-browser', contents as unknown as WebContents)
      await manager.open({
        label: 'workspace-browser',
        url: 'https://example.test/',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        visible: true,
        navigateExisting: true,
      })

      const willDownloadCall = electronMocks.browserSession.on.mock.calls.find(
        ([eventName]) => eventName === 'will-download'
      )
      const listener = willDownloadCall?.[1] as (
        event: unknown,
        item: unknown,
        webContents: WebContents
      ) => void
      expect(listener).toBeTypeOf('function')

      let savePath = ''
      const doneListeners: Array<(event: unknown, state: string) => void> = []
      const item = {
        cancel: vi.fn(),
        getFilename: () => 'video_123.mp4',
        getContentDisposition: () => '',
        getSavePath: () => savePath,
        getURL: () => 'https://example.test/video_123.mp4?sig=synthetic-download-secret',
        getURLChain: () => ['https://example.test/video_123.mp4'],
        getReceivedBytes: () => 0,
        getTotalBytes: () => 1024,
        setSavePath: vi.fn((path: string) => {
          savePath = path
        }),
        setSaveDialogOptions: vi.fn(),
        on: vi.fn(),
        once: vi.fn((event: string, cb: (event: unknown, state: string) => void) => {
          if (event === 'done') doneListeners.push(cb)
        }),
      }

      const normalEvent = { defaultPrevented: false, preventDefault: vi.fn() }
      listener(normalEvent, item, contents as unknown as WebContents)

      const expectedPath = join(downloadsDir, 'video_123.mp4')
      expect(item.setSavePath).toHaveBeenCalledExactlyOnceWith(expectedPath)
      expect(item.setSaveDialogOptions).not.toHaveBeenCalled()
      expect(events.find(event => event.type === 'download')?.payload).toMatchObject({
        status: 'started',
        path: expectedPath,
      })

      await writeFile(expectedPath, 'downloaded file')
      const index = Promise.withResolvers<never>()
      const worker = vi
        .spyOn(storageTasks, 'runBrowserStorageTask')
        .mockReturnValueOnce(index.promise)
      const search = manager.downloads.search('video')
      const queuedList = manager.downloads.list()
      const clearing = manager.clearData(['downloads'])
      try {
        expect(worker).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'index', table: 'downloads' })
        )
        for (const cb of doneListeners) cb({}, 'completed')
        const downloadEvents = events.filter(event => event.type === 'download')
        expect(downloadEvents.at(-1)?.payload).toMatchObject({ status: 'finished' })
        expect(downloadEvents.every(event => !('url' in event.payload))).toBe(true)
      } finally {
        index.reject(new Error('Index unavailable'))
        worker.mockRestore()
        await expect(search).rejects.toThrow('Index unavailable')
        await clearing
      }
      const { downloads: duringIndex } = await queuedList
      expect(duringIndex).toMatchObject([{ fileName: 'video_123.mp4', status: 'finished' }])
      expect(
        events.find(event => event.type === 'download' && event.payload.cleared)?.payload
      ).toMatchObject({ retained: { [duringIndex[0]!.id]: true } })

      const preventedEventsStart = events.length
      const preventedItem = {
        cancel: vi.fn(),
        getFilename: () => 'blocked.mp4',
        getContentDisposition: () => '',
        getSavePath: () => '',
        getURL: () => 'https://example.test/blocked.mp4',
        getURLChain: () => ['https://example.test/blocked.mp4'],
        getReceivedBytes: () => 0,
        getTotalBytes: () => 1024,
        setSavePath: vi.fn(),
        setSaveDialogOptions: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
      }
      const preventedEvent = {
        defaultPrevented: true,
        preventDefault: vi.fn(),
      }
      listener(preventedEvent, preventedItem, contents as unknown as WebContents)
      expect(events.slice(preventedEventsStart).some(event => event.type === 'download')).toBe(
        false
      )
      expect(preventedItem.on).not.toHaveBeenCalled()
      await manager.stop()

      const restored = new EmbeddedBrowserManager(directory)
      try {
        const { downloads } = await restored.downloads.list()
        expect(downloads).toMatchObject([
          {
            fileName: 'video_123.mp4',
            path: expectedPath,
            status: 'finished',
            fileExists: true,
            updatedAtMs: expect.any(Number),
            totalBytes: 1024,
          },
        ])
        const id = downloads[0]!.id
        await expect(restored.downloads.delete(id)).rejects.toThrow('no longer active')
        await expect(restored.downloads.openFile(expectedPath, false)).rejects.toThrow(
          'unavailable'
        )
        await restored.downloads.openFile(id, true)
        expect(electronMocks.showItemInFolder).toHaveBeenCalledWith(expectedPath)
        const moved = join(downloadsDir, 'moved.mp4')
        await rename(expectedPath, moved)
        expect((await restored.downloads.list()).downloads[0]?.fileExists).toBe(false)
        await expect(restored.downloads.openFile(id, false)).rejects.toThrow('unavailable')
        await restored.clearData(['cache'])
        expect((await restored.downloads.list()).downloads).toHaveLength(1)
        const storage = electronMocks.browserSession.clearStorageData
        const cache = electronMocks.browserSession.clearCache
        const priorCalls = [storage.mock.calls.length, cache.mock.calls.length]
        const db = new DatabaseSync(join(directory, 'browser-download-history.sqlite'))
        try {
          db.exec('BEGIN EXCLUSIVE')
          await expect(restored.clearData(null)).rejects.toMatchObject({ errcode: 5 })
          expect([storage.mock.calls.length, cache.mock.calls.length]).toEqual(priorCalls)
        } finally {
          db.close()
        }
        expect((await restored.downloads.list()).downloads).toHaveLength(1)
        const worker = vi
          .spyOn(storageTasks, 'runBrowserStorageTask')
          .mockRejectedValueOnce(new Error('Worker unavailable'))
        try {
          await expect(restored.clearData(['downloads'], 'hour')).rejects.toThrow(
            'Worker unavailable'
          )
          expect(worker).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'clearDownloads', since: expect.any(Number) })
          )
          expect((await restored.downloads.list()).downloads).toHaveLength(1)
        } finally {
          worker.mockRestore()
        }
        await restored.clearData(null)
        expect((await restored.downloads.list()).downloads).toEqual([])
        expect(await readFile(moved, 'utf8')).toBe('downloaded file')
      } finally {
        await restored.stop()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('embedded browser extension approvals and session lifecycle', () => {
  const choose = vi.fn()
  const confirm = vi.fn()
  let popup: TestPopup
  let rejectPopup = false
  let BrowserExtensions: typeof import('./browser-extensions.js').BrowserExtensions

  class TestPopup extends EventEmitter {
    readonly webContents = new FakeWebContents()
    readonly focus = vi.fn()
    private destroyed = false
    constructor(readonly options: BrowserWindowConstructorOptions) {
      super()
    }
    isDestroyed() {
      return this.destroyed
    }
    show() {}
    // A page can prevent a normal close, but never a forced teardown.
    close() {}
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
    async loadURL(url: string) {
      if (rejectPopup) throw new Error('Missing popup')
      this.webContents.commitUrl(url)
    }
  }

  beforeAll(async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({
      BrowserWindow: function (options: BrowserWindowConstructorOptions) {
        popup = new TestPopup(options)
        return popup
      },
      dialog: { showOpenDialog: choose, showMessageBox: confirm },
    }))
    vi.doMock('./native-dialog-copy.js', () => ({
      readNativeDialogCopy: async () =>
        JSON.parse(
          await readFile(
            new URL('../../../src/i18n/locales/en/common.json', import.meta.url),
            'utf8'
          )
        ).workbench,
    }))
    BrowserExtensions = (await import('./browser-extensions.js')).BrowserExtensions
  })
  afterAll(() => {
    vi.doUnmock('./native-dialog-copy.js')
    vi.doUnmock('electron')
    vi.resetModules()
  })

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'wework-extensions-'))
    const source = join(root, 'source')
    const copies = join(root, 'browser-extensions')
    const manifest = {
      manifest_version: 3,
      version: '1.0',
      name: 'Reading list',
      permissions: ['storage'],
      host_permissions: ['https://notes.test/*'],
      action: { default_popup: 'popup.html' },
    }
    await mkdir(source)
    await writeFile(join(source, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(source, 'popup.html'), '<p>Notes</p>')
    choose.mockReset().mockResolvedValue({ filePaths: [source], canceled: false })
    confirm.mockReset().mockResolvedValue({ response: 0 })
    rejectPopup = false
    const approve = () => confirm.mockResolvedValueOnce({ response: 1 })
    const active = new Set<string>()
    const runtime = Object.assign(new EventEmitter(), {
      loadExtension: vi.fn(async (path: string, options: { allowFileAccess: boolean }) => {
        if (options.allowFileAccess !== false) throw new Error('Unexpected file access')
        const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
        const id = 'a'.repeat(32)
        active.add(id)
        return {
          name: manifest.name,
          version: manifest.version,
          manifest,
          id,
          path,
          url: 'chrome-extension://' + id + '/',
        }
      }),
      removeExtension: (id: string) => active.delete(id),
    })
    const partition = { extensions: runtime } as unknown as Session
    const profile = new BrowserProfileStore(root)
    const changed = vi.fn()
    const create = () => new BrowserExtensions(root, partition, profile, changed)
    let host = create()
    const restart = () => {
      host.stop()
      host = create()
      return host
    }
    onTestFinished(async () => {
      host.stop()
      await profile.close()
      await rm(root, { recursive: true, force: true })
    })
    const parent = { isDestroyed: () => false } as BrowserWindow
    const update = (operation: string, key?: string, enabled?: boolean) =>
      host.update(parent, operation, key, enabled, 'en')
    async function install() {
      approve()
      return (await update('install'))[0]!.key
    }
    return {
      host,
      source,
      copies,
      manifest,
      approve,
      runtime,
      active,
      partition,
      profile,
      update,
      install,
      restart,
      changed,
    }
  }

  test('cancels the staged copy and refuses a changed manifest while approval is pending', async () => {
    const { copies, update, active, manifest, runtime } = await fixture()
    expect(await update('install')).toEqual([])
    expect(await readdir(copies)).toEqual([])
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({
      cancelId: 0,
      defaultId: 0,
      detail: expect.stringContaining('https://notes.test/*'),
    })
    confirm.mockImplementationOnce(async () => {
      const [key] = await readdir(copies)
      await writeFile(
        join(copies, key!, 'manifest.json'),
        JSON.stringify({ ...manifest, permissions: ['tabs'] })
      )
      return { response: 1 }
    })
    await expect(update('install')).rejects.toThrow()
    expect(runtime.loadExtension).not.toHaveBeenCalled()
    expect(active.size).toBe(0)
    expect(await readdir(copies)).toEqual([])
  })

  test('restores the approved copy, pins only while enabled, and closes popups even when the page vetoes close', async () => {
    const { host, source, copies, update, approve, partition, active, install, restart } =
      await fixture()
    const key = await install()
    await update('pin', key, true)
    const pinned = [{ key, name: 'Reading list' }]
    expect(await host.pinned()).toEqual(pinned)
    await host.open(key)
    expect(popup.options.webPreferences).toMatchObject({
      session: partition,
      sandbox: true,
      nodeIntegration: false,
    })
    expect(popup.webContents.getURL()).toBe('chrome-extension://' + 'a'.repeat(32) + '/popup.html')
    await host.open(key)
    expect(popup.focus).toHaveBeenCalledOnce()
    await update('enable', key, false)
    expect(popup.isDestroyed()).toBe(true)
    expect(active.size).toBe(0)
    expect(await host.pinned()).toEqual([])
    await expect(host.open(key)).rejects.toThrow()
    await update('enable', key, true)
    const restored = restart()
    expect(await restored.pinned()).toEqual(pinned)
    await restored.open(key)
    await update('remove', key)
    expect(active.size).toBe(1)
    approve()
    expect(await update('remove', key)).toEqual([])
    expect(popup.isDestroyed()).toBe(true)
    expect(active.size).toBe(0)
    expect(await restart().list()).toEqual([])
    expect(await readdir(copies)).toEqual([])
    expect(await readFile(join(source, 'popup.html'), 'utf8')).toBe('<p>Notes</p>')
  })

  test('requires a fresh decision for a changed installed manifest before restoring its pinned popup', async () => {
    const { copies, manifest, install, update, restart, active, approve, runtime } = await fixture()
    const key = await install()
    await update('pin', key, true)
    const changed = { ...manifest, host_permissions: ['https://mail.test/*'] }
    await writeFile(join(copies, key, 'manifest.json'), JSON.stringify(changed))
    const restored = restart()
    expect(await restored.pinned()).toEqual([])
    expect(await restored.list()).toMatchObject([{ key, failed: true }])
    await update('enable', key, true)
    expect(confirm.mock.calls.at(-1)?.[1].detail).toContain('https://mail.test/*')
    expect(active.size).toBe(0)
    expect(runtime.loadExtension).toHaveBeenCalledTimes(1)
    approve()
    await update('enable', key, true)
    expect(await restart().list()).toMatchObject([
      { key, enabled: true, permissions: ['storage', 'https://mail.test/*'] },
    ])
    expect(active.size).toBe(1)
  })

  test('invalidates the toolbar and popup when a runtime reload changes already approved access', async () => {
    const { host, runtime, active, update, install, changed } = await fixture()
    const key = await install()
    await update('pin', key, true)
    await host.open(key)
    const original = await runtime.loadExtension.mock.results.at(-1)!.value
    runtime.emit(
      'extension-loaded',
      {},
      { ...original, manifest: structuredClone(original.manifest) }
    )
    expect(await host.pinned()).toHaveLength(1)
    changed.mockClear()
    runtime.emit(
      'extension-loaded',
      {},
      {
        ...original,
        manifest: { ...original.manifest, optional_host_permissions: ['https://extra.test/*'] },
      }
    )
    expect(active.size).toBe(0)
    expect(popup.isDestroyed()).toBe(true)
    expect(await host.pinned()).toEqual([])
    expect(await host.list()).toMatchObject([{ key, failed: true }])
    expect(changed).toHaveBeenCalledOnce()
    expect(runtime.listenerCount('extension-loaded')).toBe(0)
  })

  test('releases a late native load after shutdown without installing a stale copy', async () => {
    const { host, runtime, active, copies, profile, install } = await fixture()
    const load = runtime.loadExtension.getMockImplementation()!
    runtime.loadExtension.mockImplementationOnce(async (...args) => {
      const extension = await load(...args)
      host.stop()
      return extension
    })
    await expect(install()).rejects.toThrow()
    expect(active.size).toBe(0)
    expect(profile.extensions()).toEqual([])
    expect(await readdir(copies)).toEqual([])
    expect(runtime.listenerCount('extension-loaded')).toBe(0)
  })

  test('keeps the original extension enabled when a duplicate public key or native unload fails', async () => {
    const { host, source, manifest, runtime, active, install, update, restart } = await fixture()
    await writeFile(
      join(source, 'manifest.json'),
      JSON.stringify({ ...manifest, key: Buffer.from('test-public-key').toString('base64') })
    )
    const key = await install()
    await expect(install()).rejects.toThrow()
    expect(await host.list()).toHaveLength(1)
    vi.spyOn(runtime, 'removeExtension').mockImplementationOnce(() => {
      throw new Error('Native unload failed')
    })
    await expect(update('enable', key, false)).rejects.toThrow('Native unload failed')
    expect(active.size).toBe(1)
    expect(await restart().list()).toMatchObject([{ key, enabled: true }])
    expect(active.size).toBe(1)
  })

  test('retains the last saved state on write failure and propagates a popup load failure', async () => {
    const { host, copies, profile, active, install, update, approve } = await fixture()
    const failWrite = () => {
      throw new Error('Storage busy')
    }
    vi.spyOn(profile, 'saveExtension').mockImplementationOnce(failWrite)
    await expect(install()).rejects.toThrow('Storage busy')
    expect(active.size).toBe(0)
    expect(await readdir(copies)).toEqual([])
    const key = await install()
    await update('enable', key, false)
    vi.spyOn(profile, 'saveExtension').mockImplementationOnce(failWrite)
    await expect(update('enable', key, true)).rejects.toThrow('Storage busy')
    expect(active.size).toBe(0)
    expect(await host.list()).toMatchObject([{ key, enabled: false }])
    await update('enable', key, true)
    vi.spyOn(profile, 'saveExtension').mockImplementationOnce(failWrite)
    await expect(update('enable', key, false)).rejects.toThrow('Storage busy')
    expect(active.size).toBe(1)
    rejectPopup = true
    await expect(host.open(key)).rejects.toThrow('Missing popup')
    expect(popup.isDestroyed()).toBe(true)
    rejectPopup = false
    await host.open(key)
    approve()
    vi.spyOn(profile, 'removeExtension').mockImplementationOnce(failWrite)
    await expect(update('remove', key)).rejects.toThrow('Storage busy')
    expect(active.size).toBe(1)
    expect(popup.isDestroyed()).toBe(false)
    expect(await host.list()).toMatchObject([{ key, enabled: true }])
  })
})
