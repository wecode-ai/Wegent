import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, request } from 'node:http'
import type { Socket } from 'node:net'
import { buffer } from 'node:stream/consumers'
import { ZipArchive } from 'archiver'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  EmbeddedBrowserBridge,
  embeddedBrowserScreenshotAvailable,
} from './embedded-browser-bridge.js'
import type { BrowserPageState, EmbeddedBrowserManager } from './embedded-browser-manager.js'
import { BrowserAgentApprovals } from './browser-agent-approvals.js'
import { BROWSER_OPERATION_DEADLINE } from './browser-operation-timeout.js'
import { BrowserOpenTargets } from './browser-open-targets.js'
import type { WebContents } from 'electron'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { BrowserExpressionError, BrowserScriptEvaluator } from './browser-script-evaluator.js'
import { BrowserApprovedUploads } from './browser-approved-uploads.js'
import { validateWorkspaceExport, workspaceExportTarget } from './browser-workspace-export.js'
import { workspaceResponseAllowed } from './browser-document-exports.js'

const bridges: EmbeddedBrowserBridge[] = []
const uploadStores: BrowserApprovedUploads[] = []

afterEach(async () => {
  await Promise.all(bridges.splice(0).map(bridge => bridge.stop()))
  await Promise.all(uploadStores.splice(0).map(store => store.stop()))
})

describe('Workspace export', () => {
  const origin = 'https://docs.google.com'
  const sheet = origin + '/spreadsheets/d/Sheet_1/'

  test('binds exports to the open document and restricts gid to single-sheet formats', () => {
    const doc = origin + '/document/u/2/d/Doc-1/'
    const slides = origin + '/presentation/d/Deck_1/'
    expect(workspaceExportTarget(doc + 'edit?resourcekey=private#heading', 'docx')).toEqual({
      ok: true,
      kind: 'document',
      format: 'docx',
      url: doc + 'export?format=docx',
    })
    expect(workspaceExportTarget(slides + 'present?slide=id.2', 'pptx')).toMatchObject({
      kind: 'presentation',
      url: slides + 'export/pptx',
    })
    const page = sheet + 'edit?gid=0&range=A1#gid=0'
    expect(workspaceExportTarget(page, 'csv')).toMatchObject({
      kind: 'spreadsheet',
      url: sheet + 'export?format=csv&gid=0',
    })
    expect(workspaceExportTarget(sheet + 'view#gid=42', 'tsv')).toMatchObject({
      url: sheet + 'export?format=tsv&gid=42',
    })
    expect(workspaceExportTarget(page, 'xlsx')).toMatchObject({ url: sheet + 'export?format=xlsx' })
    expect(workspaceExportTarget(sheet + 'preview', 'csv')).toMatchObject({
      url: sheet + 'export?format=csv',
    })
  })

  test('withholds a document response on a sign-in redirect, denied CDN or mismatched file type', () => {
    const target = workspaceExportTarget(sheet + 'edit#gid=2', 'csv')
    if (!target.ok) throw new Error(target.error.message)
    const final = 'https://doc-a1-05-sheets.googleusercontent.com/result'
    const item = {
      getURL: () => final,
      getURLChain: () => [target.url, final],
      getMimeType: () => 'text/csv',
      getFilename: () => 'Example.csv',
    }
    const allow = (origins: ReadonlySet<string>) =>
      origins.size === 1 && origins.has(new URL(final).origin)
    expect(workspaceResponseAllowed(item, target, allow)).toBe(true)
    expect(workspaceResponseAllowed(item, target, () => false)).toBe(false)
    const pdf = { ...item, getFilename: () => 'report.pdf' }
    const asPdf = { ...target, format: 'pdf' }
    expect(
      workspaceResponseAllowed({ ...pdf, getMimeType: () => 'application/pdf' }, asPdf, allow)
    ).toBe(true)
    expect(workspaceResponseAllowed({ ...pdf, getMimeType: () => 'text/html' }, asPdf, allow)).toBe(
      false
    )
    for (const other of [
      'https://accounts.google.com/signin',
      'https://doc-a1-05-sheets.googleusercontent.com.invalid/file',
      'https://doc-a1-05-docs.googleusercontent.com/file',
    ]) {
      expect(
        workspaceResponseAllowed(
          { ...item, getURLChain: () => [target.url, other, final] },
          target,
          () => true
        )
      ).toBe(false)
    }
    expect(
      workspaceResponseAllowed(
        { ...item, getURLChain: () => [target.url + '&gid=3', final] },
        target,
        allow
      )
    ).toBe(false)
    expect(
      workspaceResponseAllowed(
        { ...item, getMimeType: () => 'text/html; charset=utf-8' },
        target,
        allow
      )
    ).toBe(false)
    expect(
      workspaceResponseAllowed({ ...item, getFilename: () => 'Example.csv.exe' }, target, allow)
    ).toBe(false)
  })

  test('rejects ambiguous worksheets, untrusted URLs and format injection', () => {
    for (const page of [
      'http://docs.google.com/spreadsheets/d/Sheet/edit',
      'https://docs.google.com.invalid/spreadsheets/d/Sheet/edit',
      'https://user@docs.google.com/spreadsheets/d/Sheet/edit',
      origin + '/spreadsheets/d/Other/../Sheet/edit',
      origin + '/spreadsheets/d/Other%2fSheet/edit',
      sheet + 'copy',
      sheet + 'export?format=csv',
      sheet + 'edit?gid=12#gid=34',
      sheet + 'edit#gid=1%26format%3Dxlsx',
    ]) {
      expect(workspaceExportTarget(page, 'csv').ok, page).toBe(false)
    }
    for (const format of ['pptx', 'csv&gid=7', ['csv'], null]) {
      expect(workspaceExportTarget(sheet + 'edit', format).ok).toBe(false)
    }
  })

  test('checks the downloaded content and rejects login pages, wrong Office parts and partial files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-workspace-export-'))
    const file = join(root, 'document.xlsx')
    try {
      const archive = new ZipArchive()
      const bytes = buffer(archive)
      archive.append('<workbook/>', { name: 'xl/workbook.xml' })
      await archive.finalize()
      await writeFile(file, await bytes)
      expect(await validateWorkspaceExport(file, 'xlsx')).toBe(true)
      expect(await validateWorkspaceExport(file, 'xlsx', AbortSignal.abort())).toBe(false)
      expect(await validateWorkspaceExport(file, 'docx')).toBe(false)
      await writeFile(file, '\uFEFF  <!DOCTYPE html><title>Sign in</title>')
      expect(await validateWorkspaceExport(file, 'csv')).toBe(false)
      expect(await validateWorkspaceExport(file, 'xlsx')).toBe(false)
      await writeFile(file, '')
      expect(await validateWorkspaceExport(file, 'txt')).toBe(false)
      await writeFile(file, 'a'.repeat(4095) + '文字,表格')
      expect(await validateWorkspaceExport(file, 'csv')).toBe(true)
      const pdf = '%PDF-1.7\n' + ' '.repeat(8192)
      await writeFile(file, pdf)
      expect(await validateWorkspaceExport(file, 'pdf')).toBe(false)
      await writeFile(file, pdf + '%%EOF\n')
      expect(await validateWorkspaceExport(file, 'pdf')).toBe(true)
      const link = join(root, 'redirect.pdf')
      await symlink(file, link)
      expect(await validateWorkspaceExport(link, 'pdf')).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('EmbeddedBrowserBridge', () => {
  test('does not reuse idle HTTP connections between browser mutations', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-connections-'))
    const browser = fakeBrowser()
    browser.evaluate.mockResolvedValue({ ok: true })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => true)
    bridges.push(bridge)
    await bridge.start()
    const env = bridge.environment()
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const sockets: Socket[] = []
    const fill = () =>
      new Promise<void>((resolve, reject) => {
        const pending = request(
          env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser',
          {
            agent,
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
              'content-type': 'application/json',
            },
          },
          response => {
            expect(response.statusCode).toBe(200)
            response.resume()
            response.once('end', resolve)
            response.once('error', reject)
          }
        )
        pending.once('socket', socket => sockets.push(socket))
        pending.once('error', reject)
        pending.end(JSON.stringify({ action: 'fill', selector: '#editor', text: 'edit' }))
      })
    try {
      await fill()
      await fill()
      expect(browser.evaluate).toHaveBeenCalledTimes(2)
      expect(sockets).toHaveLength(2)
      expect(sockets[0] === sockets[1]).toBe(false)
    } finally {
      agent.destroy()
    }
  })

  test('reads full control for each operation and preserves user takeover', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-full-control-'))
    const browser = fakeBrowser()
    let enabled = true
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => enabled)
    bridges.push(bridge)
    await bridge.start()
    const env = bridge.environment()
    const fill = async (options?: Record<string, unknown>) => {
      const response = await fetch(env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'fill', selector: '#editor', text: 'edit', options }),
      })
      return response.json()
    }
    browser.evaluate.mockResolvedValue({ ok: true })
    await expect(fill()).resolves.toMatchObject({ ok: true, data: { ok: true } })
    expect(browser.evaluate.mock.calls[0]?.[1]).toContain('"riskApproved":true')
    expect(browser.manager.registerAgentApproval).not.toHaveBeenCalled()
    expect(browser.manager.waitForAgentApproval).not.toHaveBeenCalled()
    enabled = false
    await fill({ riskApproved: true })
    expect(browser.evaluate.mock.calls[1]?.[1]).toContain('"riskApproved":false')
    enabled = true
    vi.mocked(browser.manager.isAgentControlPaused).mockReturnValue(true)
    await expect(fill()).resolves.toMatchObject({ data: { error: { code: 'user_control' } } })
    expect(browser.evaluate).toHaveBeenCalledTimes(2)
  })

  test.each([
    { approved: true, takeover: false },
    { approved: false, takeover: false },
    { approved: true, takeover: true },
    { approved: false, takeover: false, replace: true },
  ])(
    'settles the original operation (approved=$approved, takeover=$takeover, replace=$replace)',
    async ({ approved, takeover, replace }) => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
      const browser = fakeBrowser()
      const approvals = new BrowserAgentApprovals(() => undefined)
      vi.mocked(browser.manager.registerAgentApproval).mockImplementation((label, action, result) =>
        approvals.register(label, action, result)
      )
      vi.mocked(browser.manager.waitForAgentApproval).mockImplementation((label, id, signal) =>
        approvals.wait(label, id, signal)
      )
      browser.evaluate
        .mockResolvedValueOnce(await capturedDomApproval())
        .mockResolvedValueOnce({ ok: true, effect: { valueChanged: true } })
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
      bridges.push(bridge)
      await bridge.start()
      const env = bridge.environment()
      let completed = false
      const response = fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'fill',
          selector: '#editor',
          text: 'the exact approved text',
        }),
      }).then(result => {
        completed = true
        return result.json()
      })
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      expect(completed).toBe(false)
      expect(browser.evaluate).toHaveBeenCalledTimes(1)
      if (replace) {
        const states = vi.mocked(browser.manager.emitAgentState).mock.calls
        const beforeClose = states.length
        approvals.cancelLabel('workspace-browser', { closing: true })
        browser.guestIdentity.mockReturnValue(2)
        await expect(response).resolves.toMatchObject({
          ok: true,
          data: { ok: false, error: { code: 'approval_cancelled' } },
        })
        expect(states).toHaveLength(beforeClose)
        expect(browser.evaluate).toHaveBeenCalledTimes(1)
        return
      }
      vi.mocked(browser.manager.isAgentControlPaused).mockReturnValue(takeover)
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        approved
      )
      await expect(response).resolves.toMatchObject({
        ok: true,
        data: !approved
          ? { ok: false, error: { code: 'approval_rejected' } }
          : takeover
            ? { ok: false, error: { code: 'user_control' } }
            : { ok: true, effect: { valueChanged: true } },
      })
      expect(browser.evaluate).toHaveBeenCalledTimes(approved && !takeover ? 2 : 1)
      if (approved && !takeover) {
        expect(browser.evaluate.mock.calls[1]?.[1]).toContain('"riskApproved":true')
        expect(browser.evaluate.mock.calls[1]?.[1]).toContain('the exact approved text')
      }
      const operationStarts = vi
        .mocked(browser.manager.emitAgentState)
        .mock.calls.filter(([, status, detail]) => status === 'running' && detail?.startedOperation)
      expect(operationStarts).toEqual([
        [
          'workspace-browser',
          'running',
          expect.objectContaining({
            action: 'fill',
            startedOperation: { action: 'fill', target: '#editor' },
          }),
        ],
      ])
      expect(approvals.latest('workspace-browser')).toBeNull()
    }
  )

  test('reports the expired batch step so a direct retry can clear its notice', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-batch-expiry-'))
    const browser = fakeBrowser()
    const approvals = new BrowserAgentApprovals(() => undefined)
    vi.mocked(browser.manager.registerAgentApproval).mockImplementation((label, action, result) =>
      approvals.register(label, action, result)
    )
    // The approval decision comes from the host; exercise the result without
    // waiting for the wall-clock approval timeout and batch budget.
    vi.mocked(browser.manager.waitForAgentApproval).mockImplementationOnce(async () => 'expired')
    browser.evaluate
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(await capturedDomApproval())
      .mockResolvedValueOnce({ ok: true })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    try {
      await bridge.start()
      const env = bridge.environment()
      const post = (body: Record<string, unknown>) =>
        fetch(env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }).then(response => response.json())
      const operation = { action: 'fill', target: '#editor' }
      await expect(
        post({
          action: 'batch',
          steps: [{ action: 'inspect' }, { action: 'fill', selector: '#editor', text: 'fixture' }],
        })
      ).resolves.toMatchObject({
        ok: true,
        data: { completedSteps: 1, error: { code: 'approval_expired' } },
      })
      expect(browser.manager.emitAgentState).toHaveBeenLastCalledWith(
        'workspace-browser',
        'needs_user',
        expect.objectContaining({ ...operation, errorCode: 'approval_expired' })
      )
      vi.mocked(browser.manager.emitAgentState).mockClear()
      await expect(
        post({ action: 'fill', selector: '#editor', text: 'fixture' })
      ).resolves.toMatchObject({
        ok: true,
        data: { ok: true },
      })
      expect(browser.manager.emitAgentState).toHaveBeenCalledWith(
        'workspace-browser',
        'running',
        expect.objectContaining({ startedOperation: operation })
      )
      browser.evaluate.mockResolvedValueOnce({ ok: true })
      vi.mocked(browser.manager.emitAgentStepStarted).mockClear()
      await expect(
        post({ action: 'batch', steps: [{ action: 'fill', selector: '#editor', text: 'fixture' }] })
      ).resolves.toMatchObject({ ok: true, data: { ok: true } })
      expect(browser.manager.emitAgentStepStarted).toHaveBeenCalledTimes(1)
      expect(browser.manager.emitAgentStepStarted).toHaveBeenCalledWith(
        'workspace-browser',
        operation
      )
    } finally {
      approvals.cancelLabel('workspace-browser')
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test('cancels pending authorization when the original HTTP request disconnects', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    const approvals = new BrowserAgentApprovals(() => undefined)
    vi.mocked(browser.manager.registerAgentApproval).mockImplementation((label, action, result) =>
      approvals.register(label, action, result)
    )
    vi.mocked(browser.manager.waitForAgentApproval).mockImplementation((label, id, signal) =>
      approvals.wait(label, id, signal)
    )
    browser.evaluate.mockResolvedValue(await capturedDomApproval())
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    await bridge.start()
    const env = bridge.environment()
    const controller = new AbortController()
    const response = fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'fill', selector: '#editor', text: 'do not execute' }),
    }).catch(error => error)
    await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
    controller.abort()
    await response
    await vi.waitFor(() => expect(approvals.latest('workspace-browser')).toBeNull())
    expect(browser.evaluate).toHaveBeenCalledTimes(1)
  })

  test('reveals the retained tab while waiting for its pending navigation to the same URL', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    browser.state.mockReturnValue({
      ...browser.state(),
      url: 'https://example.test/',
      isLoading: true,
    })
    let finishNavigation!: () => void
    const navigation = new Promise<void>(resolve => {
      finishNavigation = resolve
    })
    browser.waitForNavigation.mockReturnValue(navigation)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    await bridge.start()
    const env = bridge.environment()
    let completed = false
    const response = fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'open', url: 'https://example.test/' }),
    }).then(result => {
      completed = true
      return result
    })
    try {
      await vi.waitFor(() =>
        expect(browser.waitForNavigation).toHaveBeenCalledWith(
          'workspace-browser',
          expect.any(Number),
          expect.any(AbortSignal)
        )
      )
      expect(browser.requestPanel).toHaveBeenCalledWith('workspace-browser', true)
      expect(completed).toBe(false)
    } finally {
      finishNavigation()
      await response
    }
    await expect((await response).json()).resolves.toMatchObject({ ok: true, data: { ok: true } })
    expect(browser.navigate).not.toHaveBeenCalled()
  })

  test('limits viewport screenshots to macOS', () => {
    expect(embeddedBrowserScreenshotAvailable('darwin')).toBe(true)
    expect(embeddedBrowserScreenshotAvailable('linux')).toBe(false)
    expect(embeddedBrowserScreenshotAvailable('win32')).toBe(false)
  })

  test('publishes an authenticated runtime identity and rejects invalid tokens', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)

    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      schemaVersion: number
      address: string
      token: string
    }
    expect(identity).toMatchObject({
      schemaVersion: 1,
      address: expect.stringMatching(/^127\.0\.0\.1:\d+$/),
      token: expect.any(String),
    })
    expect(bridge.environment()).toEqual({
      WEWORK_EMBEDDED_BROWSER_BRIDGE_URL: `http://${identity.address}`,
      WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN: identity.token,
    })
    expect((await stat(runtimePath)).mode & (process.platform === 'win32' ? 0o600 : 0o777)).toBe(
      0o600
    )

    const unauthorized = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer invalid',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'status' }),
    })
    expect(unauthorized.status).toBe(401)

    const authorized = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'status' }),
    })
    await expect(authorized.json()).resolves.toEqual({
      ok: true,
      data: { open: false, label: 'workspace-browser' },
    })
  })

  test('routes opens through the frontend request and active browser label', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.activeLabel.mockReturnValue('workspace-browser-2')
    browser.requestOpen.mockImplementation(() => {
      browser.has.mockReturnValue(true)
      browser.state.mockReturnValue({
        label: 'workspace-browser-2',
        nativeLabel: 'workspace-browser-2',
        title: null,
        url: 'about:blank',
        isLoading: false,
        navigationError: null,
      })
      return () => false
    })
    browser.navigate.mockImplementation(async (_label, url) => {
      browser.state.mockReturnValue({
        label: 'workspace-browser-2',
        nativeLabel: 'workspace-browser-2',
        title: null,
        url,
        isLoading: false,
        navigationError: null,
      })
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'open',
        label: 'workspace-browser',
        url: 'https://example.test/',
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ok: true },
    })
    expect(browser.requestOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        baseLabel: 'workspace-browser',
        targetLabel: 'workspace-browser-2',
        source: 'agent',
      })
    )
    expect(browser.navigate).toHaveBeenCalledWith(
      'workspace-browser-2',
      'https://example.test/',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        deadlineEpochMs: expect.any(Number),
      })
    )
  })

  test.each(['unchanged', 'revoked', 'tabChanged'] as const)(
    'checks host cursor arrival and current browser before a click (%s)',
    async change => {
      const revoked = change === 'revoked'
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
      const browser = fakeBrowser()
      let resolveArrival: (arrived: boolean) => void = () => undefined
      const arrival = new Promise<boolean>(resolve => {
        resolveArrival = resolve
      })
      browser.evaluate.mockImplementation(async (_label, expression) => {
        if (expression.includes('"previewOnly":true')) {
          return {
            ok: true,
            target: {
              rect: { x: 40, y: 30, width: 120, height: 40 },
              viewportRect: { x: 200, y: 100, width: 50, height: 20 },
            },
          }
        }
        return { ok: true, action: 'click' }
      })
      browser.waitForAgentCursorArrival.mockReturnValue(arrival)
      let enabled = revoked
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => enabled)
      bridges.push(bridge)
      const runtimePath = await bridge.start()
      const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
        address: string
        token: string
      }

      const responsePromise = fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'click',
          label: 'workspace-browser',
          selector: '#run-agent',
          timeoutMs: 5_000,
        }),
      })

      try {
        await vi.waitFor(() => {
          expect(browser.showAgentCursor).toHaveBeenCalledWith('workspace-browser', 225, 110)
        })
        expect(browser.waitForAgentCursorArrival).toHaveBeenCalledWith(
          'workspace-browser',
          expect.any(Number),
          expect.any(Number)
        )
        const cursorBudgetArg = browser.waitForAgentCursorArrival.mock.calls[0]?.[2]
        expect(cursorBudgetArg).toBeGreaterThan(0)
        expect(cursorBudgetArg).toBeLessThanOrEqual(5_000)
        expect(browser.evaluate).toHaveBeenCalledOnce()
        if (revoked) enabled = false
        if (change === 'tabChanged') browser.activeLabel.mockReturnValue('workspace-browser-2')
        resolveArrival(true)

        const response = await responsePromise
        if (change !== 'unchanged') {
          await expect(response.json()).resolves.toMatchObject({
            ok: true,
            data: { ok: false, error: { code: 'approval_target_changed' } },
          })
        } else {
          await expect(response.json()).resolves.toEqual({
            ok: true,
            data: { ok: true, action: 'click' },
          })
        }
        expect(browser.evaluate).toHaveBeenCalledTimes(change === 'unchanged' ? 2 : 1)
        for (const call of browser.evaluate.mock.calls) {
          expect(call[2]).toMatchObject({ awaitPromise: false })
        }
        expect(browser.hideAgentCursor).not.toHaveBeenCalled()
      } finally {
        resolveArrival(false)
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )

  test('does not dispatch a click when the host cursor does not arrive', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.evaluate.mockResolvedValue({
      ok: true,
      target: { rect: { x: 40, y: 30, width: 120, height: 40 } },
    })
    browser.waitForAgentCursorArrival.mockResolvedValue(false)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'click',
        label: 'workspace-browser',
        selector: '#run-agent',
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: 'Timed out waiting for embedded browser agent cursor arrival',
    })
    expect(browser.evaluate).toHaveBeenCalledOnce()
  })

  test('stops waiting when the receiving workbench closes before mounting the tab', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    const targets = browser.manager.openTargets
    const pane = { baseLabel: 'workspace-browser-a', active: true, visible: true, surfaceId: 'a' }
    targets.update('main', 'a', pane)
    targets.update('workspace-2', 'b', {
      ...pane,
      baseLabel: 'workspace-browser-b',
      surfaceId: 'b',
    })
    targets.focusedWindow = 'workspace-2'
    browser.requestOpen.mockImplementation(({ baseLabel }) => {
      const target = targets.resolve(baseLabel)!
      queueMicrotask(() => targets.clearWindow('workspace-2'))
      return target.surface.isClosed
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    try {
      await bridge.start()
      const env = bridge.environment()
      const response = await fetch(env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL + '/browser', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'open',
          label: 'workspace-browser',
          url: 'https://example.test/',
        }),
      })
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: 'The workbench closed before the browser tab opened.',
      })
      expect(browser.requestOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          baseLabel: 'workspace-browser-b',
          targetLabel: 'workspace-browser-b',
        })
      )
      expect(browser.navigate).not.toHaveBeenCalled()
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test('follows an active browser label published after the open request', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.activeLabel
      .mockReturnValueOnce('workspace-browser')
      .mockReturnValue('workspace-browser-blank-0')
    browser.has.mockImplementation(label => label === 'workspace-browser-blank-0')
    browser.state.mockReturnValue({
      label: 'workspace-browser-blank-0',
      nativeLabel: 'workspace-browser-blank-0',
      title: null,
      url: 'about:blank',
      isLoading: false,
      navigationError: null,
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'open',
        label: 'workspace-browser',
        url: 'https://example.test/',
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ok: true },
    })
    expect(browser.requestOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        baseLabel: 'workspace-browser',
        targetLabel: 'workspace-browser',
        source: 'agent',
      })
    )
    expect(browser.navigate).toHaveBeenCalledWith(
      'workspace-browser-blank-0',
      'https://example.test/',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        deadlineEpochMs: expect.any(Number),
      })
    )
  })

  test('accepts the final page URL after navigation redirects', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    browser.state.mockReturnValue({
      label: 'workspace-browser',
      nativeLabel: 'workspace-browser',
      title: 'Fixture',
      url: 'https://example.test/fixture',
      isLoading: false,
      navigationError: null,
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'open',
        url: 'https://example.test/redirect',
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ok: true },
    })
    expect(browser.navigate).toHaveBeenCalledWith(
      'workspace-browser',
      'https://example.test/redirect',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        deadlineEpochMs: expect.any(Number),
      })
    )
  })

  test('waits for a browser that is remounting before evaluating its condition', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(false)
    browser.evaluate.mockImplementation(async () => {
      if (!browser.has()) {
        throw new Error('Embedded browser is unavailable: workspace-browser')
      }
      return { ok: true, kind: 'browser.wait' }
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }
    setTimeout(() => browser.has.mockReturnValue(true), 25)

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'waitFor',
        text: 'Browser data cache fixture',
        timeoutMs: 1_000,
        options: { pollMs: 50 },
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ok: true, kind: 'browser.wait' },
    })
    expect(browser.evaluate).toHaveBeenCalledOnce()
  })

  test('retries a wait evaluation interrupted by page navigation', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    let attempts = 0
    browser.evaluate.mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('Inspected target navigated or closed')
      return { ok: true, kind: 'browser.wait' }
    })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'waitFor',
        timeoutMs: 1_000,
        options: { condition: { textVisible: 'Parent directory' }, pollMs: 50 },
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { ok: true, kind: 'browser.wait' },
    })
    expect(browser.evaluate).toHaveBeenCalledTimes(2)
  })

  test.each(['evaluate', 'waitFor'] as const)(
    'fails closed when the browser rejects a read-only expression (%s)',
    async action => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-readonly-'))
      const browser = fakeBrowser()
      browser.has.mockReturnValue(true)
      browser.evaluate.mockRejectedValue(
        new BrowserExpressionError('read_only_rejected', 'Read-only evaluation rejected')
      )
      if (action === 'waitFor') {
        browser.evaluate.mockResolvedValueOnce({ documentId: 'fixture', initial: {}, startedAt: 0 })
      }
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
      bridges.push(bridge)
      try {
        await bridge.start()
        const env = bridge.environment()
        const response = await fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ action, expression: 'fixtureExpression' }),
        })
        await expect(response.json()).resolves.toMatchObject({
          ok: true,
          data: { ok: false, error: { code: 'read_only_expression_rejected' } },
        })
        if (action === 'evaluate') {
          expect(browser.evaluate).toHaveBeenCalledExactlyOnceWith(
            'workspace-browser',
            '(fixtureExpression)',
            expect.objectContaining({ readOnly: true })
          )
        } else {
          expect(browser.evaluate.mock.calls[0]?.[1]).not.toContain('fixtureExpression')
          expect(browser.evaluate.mock.calls[1]?.[1]).toContain('fixtureExpression')
          expect(browser.evaluate.mock.calls[1]?.[2]).toMatchObject({ readOnly: true })
          expect(browser.evaluate).toHaveBeenCalledTimes(2)
        }
      } finally {
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )

  test('evaluates a guarded wait coherently across ordinary predicate errors and document replacement', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-readonly-wait-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    browser.evaluate
      .mockResolvedValueOnce({ documentId: 'fixture', initial: {}, startedAt: 0 })
      .mockRejectedValueOnce(
        new BrowserExpressionError('javascript_exception', 'Browser expression evaluation failed')
      )
      .mockResolvedValueOnce({ ok: false, reason: 'observation_unavailable' })
      .mockResolvedValueOnce({ documentId: 'replacement', initial: {}, startedAt: 0 })
      .mockResolvedValueOnce({ ok: true, kind: 'browser.wait' })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    try {
      await bridge.start()
      const env = bridge.environment()
      const response = await fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'waitFor',
          options: {
            condition: { expression: 'fixtureExpression === "$&"', textVisible: 'fixture' },
          },
        }),
      })
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        data: { ok: true, kind: 'browser.wait' },
      })
      expect(browser.evaluate.mock.calls[0]?.[1]).toContain('"probeMode":"prepare"')
      expect(browser.evaluate.mock.calls[0]?.[1]).not.toContain('fixtureExpression')
      expect(browser.evaluate.mock.calls[0]?.[2]?.readOnly).toBeUndefined()
      expect(browser.evaluate.mock.calls[1]?.[1]).toContain('"probeMode":"guarded"')
      expect(browser.evaluate.mock.calls[1]?.[1]).toContain(
        '"evaluateExpression":() => (fixtureExpression === "$&")'
      )
      expect(browser.evaluate.mock.calls[1]?.[1]).toContain('"textVisible":"fixture"')
      expect(browser.evaluate.mock.calls[1]?.[2]).toMatchObject({ readOnly: true })
      expect(browser.evaluate.mock.calls[2]?.[1]).toContain('"documentId":"fixture"')
      expect(browser.evaluate.mock.calls[3]?.[1]).toContain('"probeMode":"prepare"')
      expect(browser.evaluate.mock.calls[3]?.[1]).not.toContain('fixtureExpression')
      expect(browser.evaluate.mock.calls[4]?.[1]).toContain('"documentId":"replacement"')
      expect(browser.evaluate).toHaveBeenCalledTimes(5)
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test('reports browser availability errors distinctly from read-only rejection', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-evaluate-unavailable-'))
    const browser = fakeBrowser()
    browser.evaluate.mockRejectedValue(
      new Error('Embedded browser is unavailable: workspace-browser')
    )
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    try {
      await bridge.start()
      const env = bridge.environment()
      const response = await fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'evaluate', expression: 'fixtureExpression' }),
      })
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: 'Embedded browser is unavailable: workspace-browser',
      })
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test('stopping the bridge cancels an in-flight wait probe without awaiting Chromium', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-wait-cancel-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const pending = Promise.withResolvers<unknown>()
    browser.evaluate.mockReturnValueOnce(pending.promise)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    let timer: NodeJS.Timeout | undefined
    try {
      await bridge.start()
      const env = bridge.environment()
      const response = fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'waitFor',
          expression: 'fixtureExpression',
          timeoutMs: 60_000,
        }),
      }).then(response => response.json())
      await vi.waitFor(() => expect(browser.evaluate).toHaveBeenCalledOnce())
      const stopping = bridge.stop()
      await Promise.race([
        stopping,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Wait probe blocked shutdown')), 1_000)
        }),
      ])
      await expect(response).resolves.toEqual({ ok: false, error: 'Browser operation cancelled' })
      const cancelledOptions = browser.evaluate.mock.calls[0]?.[2] as
        | { timeoutMs?: number; signal?: AbortSignal }
        | undefined
      expect(cancelledOptions?.timeoutMs).toBeGreaterThan(0)
      expect(cancelledOptions?.signal?.aborted).toBe(true)
      pending.resolve({ ok: true })
      expect(browser.evaluate).toHaveBeenCalledOnce()
    } finally {
      if (timer) clearTimeout(timer)
      pending.resolve({ ok: true })
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test.each(['prepare', 'guarded'] as const)(
    'enforces one wait deadline even during %s evaluation',
    async phase => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-wait-deadline-'))
      const browser = fakeBrowser()
      browser.has.mockReturnValue(true)
      let release!: () => void
      const delayed = new Promise(resolve => {
        release = () => resolve({ ok: true, documentId: 'fixture', initial: {}, startedAt: 0 })
      })
      if (phase === 'guarded') {
        browser.evaluate.mockResolvedValueOnce({ documentId: 'fixture', initial: {}, startedAt: 0 })
      }
      browser.evaluate.mockReturnValueOnce(delayed)
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
      bridges.push(bridge)
      try {
        await bridge.start()
        const env = bridge.environment()
        const response = await fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            action: 'waitFor',
            expression: 'fixtureExpression',
            timeoutMs: 500,
          }),
        })
        await expect(response.json()).resolves.toMatchObject({
          ok: true,
          data: { ok: false, error: { code: 'wait_timeout' } },
        })
        const timedOutOptions = browser.evaluate.mock.calls.at(-1)?.[2] as
          | { timeoutMs?: number; signal?: AbortSignal }
          | undefined
        expect(timedOutOptions?.timeoutMs).toBeGreaterThan(0)
        expect(timedOutOptions?.signal).toBeInstanceOf(AbortSignal)
        release()
        expect(browser.evaluate).toHaveBeenCalledTimes(phase === 'prepare' ? 1 : 2)
      } finally {
        release()
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )

  test('routes native clicks through Electron input events', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => true)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const response = await fetch(`http://${identity.address}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${identity.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        action: 'nativeClick',
        x: 120.4,
        y: 48.6,
      }),
    })

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        kind: 'browser.action',
        action: 'click',
        backend: 'electron-send-input-event',
        executionKind: 'trusted-event',
        synthetic: false,
      },
    })
    expect(browser.clickAt).toHaveBeenCalledWith(
      'workspace-browser',
      120.4,
      48.6,
      undefined,
      expect.any(Function)
    )
  })

  test('uploads a local file through the CDP file-input bridge', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const uploadPath = join(executorHome, 'upload.png')
    await writeFile(uploadPath, 'png-bytes')
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    let enabled = true
    let revokeBeforeCommit = false
    let completedUploads = 0
    browser.uploadFiles.mockImplementation(
      async (_label, _selector, _files, _target, beforeCommit) => {
        if (revokeBeforeCommit) enabled = false
        await beforeCommit?.()
        completedUploads += 1
        return { selector: 'input[type="file"]' }
      }
    )
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => enabled)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    const upload = () =>
      fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'uploadFile', path: uploadPath }),
      }).then(response => response.json())

    await expect(upload()).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        kind: 'browser.action',
        action: 'uploadFile',
        backend: 'electron-cdp-setFileInputFiles',
        selector: 'input[type="file"]',
        fileCount: 1,
      },
    })
    expect(browser.uploadFiles).toHaveBeenCalledWith(
      'workspace-browser',
      null,
      [uploadPath],
      undefined,
      expect.any(Function)
    )
    expect(completedUploads).toBe(1)
    revokeBeforeCommit = true
    await expect(upload()).resolves.toMatchObject({
      ok: true,
      data: { ok: false, error: { code: 'approval_target_changed' } },
    })
    expect(completedUploads).toBe(1)
  })

  test('rejects upload paths that are not absolute existing files', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }
    const request = (body: Record<string, unknown>) =>
      fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    const relative = await request({ action: 'uploadFile', path: 'upload.png' })
    expect((await relative.json()).ok).toBe(false)
    const missing = await request({
      action: 'uploadFile',
      path: join(executorHome, 'missing.png'),
    })
    expect((await missing.json()).ok).toBe(false)
    expect(browser.uploadFiles).not.toHaveBeenCalled()
  })

  test('clears default browser data kinds and forwards explicit kinds', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => true)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }
    const request = (body: Record<string, unknown>) =>
      fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    await expect(
      request({ action: 'clearData' }).then(response => response.json())
    ).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        kind: 'browser.action',
        action: 'clearData',
        cleared: ['cookies', 'cache', 'storage'],
      },
    })
    expect(browser.clearData).toHaveBeenLastCalledWith(['cookies', 'cache', 'storage'])

    await request({
      action: 'clearData',
      options: { kinds: ['cache'] },
    })
    expect(browser.clearData).toHaveBeenLastCalledWith(['cache'])
    await request({
      action: 'clearData',
      options: { kinds: ['history', 'downloads'], range: 'hour' },
    })
    expect(browser.clearData).toHaveBeenLastCalledWith(['history', 'downloads'], 'hour')
    const count = browser.clearData.mock.calls.length
    for (const options of [
      { kinds: [] },
      { kinds: 'history' },
      { kinds: ['cache'], range: 'day' },
      { range: 'hour' },
      { kinds: ['history'], range: null },
    ]) {
      const response = await request({ action: 'clearData', options })
      expect((await response.json()).ok).toBe(false)
    }
    expect(browser.clearData).toHaveBeenCalledTimes(count)

    const invalid = await request({
      action: 'clearData',
      options: { kinds: ['passwords'] },
    })
    expect((await invalid.json()).ok).toBe(false)
  })

  test.each(['uploadFile', 'clearData', 'nativeClick'] as const)(
    'requires approval for %s when browser full control is disabled',
    async action => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-approval-'))
      const browser = fakeBrowser()
      const approvals = new BrowserAgentApprovals(() => undefined)
      vi.mocked(browser.manager.registerAgentApproval).mockImplementation((label, kind, result) =>
        approvals.register(label, kind, result)
      )
      vi.mocked(browser.manager.waitForAgentApproval).mockImplementation((label, id, signal) =>
        approvals.wait(label, id, signal)
      )
      let enabled = false
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => enabled)
      bridges.push(bridge)
      const path = join(executorHome, 'upload.txt')
      try {
        if (action === 'uploadFile') await writeFile(path, 'test fixture')
        await bridge.start()
        const env = bridge.environment()
        const body = {
          uploadFile: { action, path },
          clearData: { action, kinds: ['cache'] },
          nativeClick: { action, x: 100, y: 100 },
        }[action]
        const effect = {
          uploadFile: browser.uploadFiles,
          clearData: browser.clearData,
          nativeClick: browser.clickAt,
        }[action]
        const requestAction = () =>
          fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
          }).then(response => response.json())

        await expect(requestAction()).resolves.toMatchObject({
          ok: false,
          error: 'Embedded browser is unavailable: workspace-browser',
        })
        expect(browser.manager.registerAgentApproval).not.toHaveBeenCalled()
        expect(effect).not.toHaveBeenCalled()
        browser.has.mockReturnValue(true)

        for (const { approved, takeover } of [
          { approved: false, takeover: false },
          { approved: true, takeover: true },
          { approved: true, takeover: false },
        ]) {
          const pending = requestAction()
          await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
          expect(effect).not.toHaveBeenCalled()
          expect(browser.stageApprovedUpload).not.toHaveBeenCalled()
          const approval = approvals.latest('workspace-browser')!
          expect(approval.actionKind).toBe(action)
          vi.mocked(browser.manager.isAgentControlPaused).mockReturnValue(takeover)
          approvals.resolve('workspace-browser', approval.approvalId, approved)
          await expect(pending).resolves.toMatchObject({
            ok: true,
            data: !approved
              ? { ok: false, error: { code: 'approval_rejected' } }
              : takeover
                ? { ok: false, error: { code: 'user_control' } }
                : { ok: true },
          })
          expect(effect).toHaveBeenCalledTimes(approved && !takeover ? 1 : 0)
          vi.mocked(browser.manager.isAgentControlPaused).mockReturnValue(false)
        }

        enabled = true
        await expect(requestAction()).resolves.toMatchObject({ ok: true, data: { ok: true } })
        expect(effect).toHaveBeenCalledTimes(2)
        expect(approvals.latest('workspace-browser')).toBeNull()
      } finally {
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )

  test('binds approved uploads to the destination and the bytes selected by the user', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-upload-target-'))
    const browser = fakeBrowser()
    const approvals = new BrowserAgentApprovals(() => undefined)
    vi.mocked(browser.manager.registerAgentApproval).mockImplementation((label, kind, result) =>
      approvals.register(label, kind, result)
    )
    vi.mocked(browser.manager.waitForAgentApproval).mockImplementation((label, id, signal) =>
      approvals.wait(label, id, signal)
    )
    let currentUrl = 'https://trusted.example/upload'
    let currentBackendNodeId = 41
    let changeBeforeCommit = false
    let changeAfterSnapshot = false
    let completedUploads = 0
    let uploadedContent: string | undefined
    browser.has.mockReturnValue(true)
    browser.state.mockImplementation(() => ({
      label: 'workspace-browser',
      nativeLabel: 'workspace-browser',
      title: 'Upload',
      url: currentUrl,
      isLoading: false,
      navigationError: null,
    }))
    browser.inspectUploadTarget.mockImplementation(async (_label, selector) => ({
      url: currentUrl,
      selector: selector?.trim() || 'input[type="file"]',
      backendNodeId: currentBackendNodeId,
      contentsId: 1,
      navigationRevision: 0,
    }))
    browser.uploadFiles.mockImplementation(
      async (_label, _selector, files, expectedTarget, beforeCommit, beforeDispatch) => {
        if (
          expectedTarget &&
          (expectedTarget.url !== currentUrl ||
            expectedTarget.backendNodeId !== currentBackendNodeId)
        ) {
          throw Object.assign(new Error('Target changed'), { code: 'approval_target_changed' })
        }
        if (changeBeforeCommit) await writeFile(files[0]!, 'updated before upload')
        const committedFiles = (await beforeCommit?.()) ?? files
        if (changeAfterSnapshot) await writeFile(files[0]!, 'updated after snapshot')
        beforeDispatch?.()
        uploadedContent = await readFile(committedFiles[0]!, 'utf8')
        completedUploads += 1
        return { selector: expectedTarget?.selector ?? 'input[type="file"]' }
      }
    )
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome, async () => false)
    bridges.push(bridge)
    try {
      const safeFile = join(executorHome, 'safe.txt')
      const secretFile = join(executorHome, 'secret.txt')
      const linkPath = join(executorHome, 'selected.txt')
      await writeFile(safeFile, 'safe')
      await writeFile(secretFile, 'secret')
      await symlink(safeFile, linkPath)
      await bridge.start()
      const env = bridge.environment()
      const callUpload = (path: string) =>
        fetch(`${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ action: 'uploadFile', path, selector: '#resume' }),
        }).then(response => response.json())

      // 1. Page navigates to another URL while awaiting approval.
      const navPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      currentUrl = 'https://evil.example/collect'
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(navPending).resolves.toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'approval_target_changed' } },
      })

      // 2. Same URL, but the file input DOM node is replaced while awaiting approval.
      currentUrl = 'https://trusted.example/upload'
      const domPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      currentBackendNodeId = 99
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(domPending).resolves.toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'approval_target_changed' } },
      })

      // 3. Symlink is retargeted to another file while awaiting approval.
      const symlinkPending = callUpload(linkPath)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      await rm(linkPath)
      await symlink(secretFile, linkPath)
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(symlinkPending).resolves.toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'approval_target_changed' } },
      })
      expect(browser.uploadFiles).toHaveBeenCalledTimes(2)

      // 4. A modification at the same path still invalidates the original approval.
      const modifiedPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      await writeFile(safeFile, 'changed content')
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(modifiedPending).resolves.toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'approval_target_changed' } },
      })
      expect(browser.uploadFiles).toHaveBeenCalledTimes(2)

      // 5. Recheck the approved file at the commit boundary after asynchronous DOM lookup.
      changeBeforeCommit = true
      const commitPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(commitPending).resolves.toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'approval_target_changed' } },
      })
      expect(completedUploads).toBe(0)
      changeBeforeCommit = false

      // 6. The original source may change after staging, but Chromium must
      // receive the approved bytes from the private retained snapshot.
      changeAfterSnapshot = true
      const stagedPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(stagedPending).resolves.toMatchObject({
        ok: true,
        data: { ok: true, fileCount: 1 },
      })
      expect(uploadedContent).toBe('updated before upload')
      expect(await readFile(safeFile, 'utf8')).toBe('updated after snapshot')
      changeAfterSnapshot = false

      // 7. Unchanged page, DOM node, and file succeed cleanly.
      const validPending = callUpload(safeFile)
      await vi.waitFor(() => expect(approvals.latest('workspace-browser')).not.toBeNull())
      approvals.resolve(
        'workspace-browser',
        approvals.latest('workspace-browser')!.approvalId,
        true
      )
      await expect(validPending).resolves.toMatchObject({
        ok: true,
        data: { ok: true, selector: '#resume', fileCount: 1 },
      })
      expect(browser.uploadFiles).toHaveBeenCalledTimes(5)
      expect(completedUploads).toBe(2)
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test('executes batch steps inside one debugger session and stops on failure', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-bridge-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const withDebuggerSession = vi.fn()
    browser.manager.withDebuggerSession = async (label, operation) => {
      withDebuggerSession(label, operation)
      return operation()
    }
    browser.evaluate
      .mockResolvedValueOnce({ ok: true, action: 'fill' })
      .mockResolvedValueOnce({ ok: true, action: 'press' })
      .mockResolvedValueOnce({ ok: true, kind: 'browser.wait', reason: 'page_stable' })
      .mockResolvedValueOnce({
        kind: 'browser.inspect',
        inspectText: 'Page: Done\nURL: https://example.test/',
      })
    const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
    bridges.push(bridge)
    const runtimePath = await bridge.start()
    const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
      address: string
      token: string
    }

    try {
      const okResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 1, text: 'hello' },
            { action: 'press', key: 'Enter' },
          ],
          inspectAfter: true,
        }),
      })
      await expect(okResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: true,
          kind: 'browser.batch',
          completedSteps: 2,
          totalSteps: 2,
          inspect: { kind: 'browser.inspect' },
        },
      })
      expect(withDebuggerSession).toHaveBeenCalledOnce()

      browser.evaluate.mockResolvedValueOnce({
        ok: false,
        action: 'fill',
        error: { code: 'element_not_found', message: 'Missing element' },
      })
      const failedResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 99, text: 'missing' },
            { action: 'press', key: 'Enter' },
          ],
          inspectAfter: true,
        }),
      })
      await expect(failedResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.batch',
          completedSteps: 0,
          totalSteps: 2,
          error: { code: 'element_not_found' },
        },
      })
      expect(browser.evaluate).toHaveBeenCalledTimes(5)

      // Thrown exception mid-batch preserves completed step history instead of failing the HTTP envelope.
      browser.evaluate
        .mockResolvedValueOnce({ ok: true, action: 'fill' })
        .mockRejectedValueOnce(new Error('Target detached mid-batch'))
      const thrownResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 1, text: 'submitted' },
            { action: 'press', key: 'Enter' },
          ],
        }),
      })
      await expect(thrownResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.batch',
          completedSteps: 1,
          totalSteps: 2,
          steps: [
            { index: 0, action: 'fill', ok: true },
            { index: 1, action: 'press', ok: false },
          ],
          error: { code: 'operation_failed', message: 'Target detached mid-batch' },
        },
      })

      // Active tab switch mid-batch aborts remaining steps instead of acting on the new tab.
      browser.activeLabel.mockReturnValue('workspace-browser')
      browser.evaluate.mockImplementationOnce(async () => {
        browser.activeLabel.mockReturnValue('workspace-browser-2')
        return { ok: true, action: 'fill' }
      })
      const tabSwitchResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 1, text: 'tab-a' },
            { action: 'press', key: 'Enter' },
          ],
        }),
      })
      await expect(tabSwitchResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.batch',
          completedSteps: 1,
          totalSteps: 2,
          error: { code: 'approval_target_changed' },
        },
      })

      // Total batch timeout aborts an in-flight evaluate instead of waiting 10s,
      // signals underlying CDP cancellation, and blocks overlapping retries until settled.
      browser.activeLabel.mockReturnValue('workspace-browser')
      const stalledEval = Promise.withResolvers<unknown>()
      let capturedSignal: AbortSignal | undefined
      browser.evaluate
        .mockResolvedValueOnce({ ok: true, action: 'fill' })
        .mockImplementationOnce((_label, _expression, options) => {
          capturedSignal = options?.signal
          return stalledEval.promise
        })
      const evalTimeoutStartedAt = performance.now()
      const evalTimeoutResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          timeoutMs: 80,
          steps: [
            { action: 'fill', index: 1, text: 'fast' },
            { action: 'press', key: 'Enter' },
          ],
        }),
      })
      await expect(evalTimeoutResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.batch',
          completedSteps: 1,
          totalSteps: 2,
          steps: [
            { index: 0, action: 'fill', ok: true },
            { index: 1, action: 'press', ok: false },
          ],
          error: { code: 'batch_timeout', suggestedNextAction: 'inspect' },
        },
      })
      expect(performance.now() - evalTimeoutStartedAt).toBeLessThan(1_500)
      expect(capturedSignal?.aborted).toBe(true)

      // While the timed-out mutation has not yet settled in Chromium, reject overlapping mutations.
      const overlapResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'press',
          key: 'Enter',
          timeoutMs: 120,
        }),
      })
      await expect(overlapResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.action',
          action: 'press',
          error: { code: 'operation_in_flight', suggestedNextAction: 'inspect' },
        },
      })

      // Once the terminated CDP call settles, subsequent mutations on the tab proceed normally.
      stalledEval.reject(new Error('Execution was terminated'))
      await Promise.resolve()

      // Multiple concurrent waiters woken when an older mutation settles never execute in parallel.
      const firstMutation = Promise.withResolvers<unknown>()
      const secondMutation = Promise.withResolvers<unknown>()
      let activeMutations = 0
      let maxConcurrentMutations = 0
      browser.evaluate.mockImplementation(async () => {
        activeMutations += 1
        maxConcurrentMutations = Math.max(maxConcurrentMutations, activeMutations)
        try {
          if (browser.evaluate.mock.calls.length === 1) return await firstMutation.promise
          return await secondMutation.promise
        } finally {
          activeMutations -= 1
        }
      })
      browser.evaluate.mockClear()
      const postPress = (timeoutMs = 150) =>
        fetch(`http://${identity.address}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${identity.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ action: 'press', key: 'Enter', timeoutMs }),
        }).then(response => response.json())

      const reqA = postPress(2_000)
      await vi.waitFor(() => expect(browser.evaluate).toHaveBeenCalledTimes(1))
      const pausedChecksBeforeWaiters = vi.mocked(browser.manager.isAgentControlPaused).mock.calls
        .length
      const reqB = postPress(2_000)
      const reqC = postPress(2_000)
      // Each request checks isAgentControlPaused in handleRequest + runAction pre-check (2 each).
      await vi.waitFor(() =>
        expect(
          vi.mocked(browser.manager.isAgentControlPaused).mock.calls.length
        ).toBeGreaterThanOrEqual(pausedChecksBeforeWaiters + 4)
      )
      firstMutation.resolve({ ok: true, action: 'press' })
      await vi.waitFor(() => expect(browser.evaluate).toHaveBeenCalledTimes(2))
      // While the winner (B or C) holds the slot, wait for the other waiter's operation_in_flight event.
      const loserResult = await Promise.race([reqB, reqC])
      expect(loserResult).toMatchObject({
        ok: true,
        data: { ok: false, error: { code: 'operation_in_flight' } },
      })
      expect(maxConcurrentMutations).toBe(1)
      secondMutation.resolve({ ok: true, action: 'press' })
      const [resA, resB, resC] = await Promise.all([reqA, reqB, reqC])
      expect(resA).toMatchObject({ ok: true, data: { ok: true, action: 'press' } })
      const waiterCodes = [resB, resC].map(res =>
        res.data?.ok ? 'ok' : (res.data?.error?.code ?? 'unknown')
      )
      expect(waiterCodes.sort()).toEqual(['ok', 'operation_in_flight'])
      expect(maxConcurrentMutations).toBe(1)
      browser.evaluate.mockReset()

      // Approval expiry observes the same budget as its batch or step.
      const expectApprovalExpiry = async (stepTimeout: boolean) => {
        const approvals = new BrowserAgentApprovals(() => undefined)
        browser.evaluate.mockReset()
        browser.evaluate.mockResolvedValueOnce(await capturedDomApproval())
        let markWaiting!: () => void
        const waiting = new Promise<void>(resolve => {
          markWaiting = resolve
        })
        vi.mocked(browser.manager.registerAgentApproval).mockImplementationOnce(
          (label, action, result, pageContext, deadline) => {
            const approval = approvals.register(label, action, result, pageContext, deadline)!
            expect(approval.expiresAtUnixMs - Date.now()).toBe(80)
            return approval
          }
        )
        vi.mocked(browser.manager.waitForAgentApproval).mockImplementationOnce(
          (label, id, signal) => {
            const decision = approvals.wait(label, id, signal)
            markWaiting()
            return decision
          }
        )
        vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
        try {
          const response = fetch(`http://${identity.address}/browser`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${identity.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              action: 'batch',
              timeoutMs: stepTimeout ? 5_000 : 80,
              steps: [
                {
                  action: 'fill',
                  index: 1,
                  text: 'needs-approval',
                  ...(stepTimeout ? { timeoutMs: 80 } : {}),
                },
              ],
            }),
          }).then(result => result.json())
          await Promise.race([
            waiting,
            response.then(() => {
              throw new Error('Batch returned before requesting approval')
            }),
          ])
          await vi.advanceTimersByTimeAsync(80)
          await expect(response).resolves.toMatchObject({
            ok: true,
            data: {
              ok: false,
              kind: 'browser.batch',
              completedSteps: 0,
              totalSteps: 1,
              error: { code: 'approval_expired' },
            },
          })
          expect(approvals.latest('workspace-browser')).toBeNull()
          expect(browser.evaluate).toHaveBeenCalledTimes(1)
        } finally {
          approvals.cancelLabel('workspace-browser')
          vi.useRealTimers()
        }
      }
      await expectApprovalExpiry(false)

      // An unbudgeted click keeps its short default; an explicit batch deadline covers arrival.
      for (const timeoutMs of [undefined, 8_000]) {
        browser.waitForAgentCursorArrival.mockClear()
        browser.evaluate
          .mockResolvedValueOnce({
            ok: true,
            previewOnly: true,
            target: { rect: { x: 20, y: 20, width: 60, height: 30 } },
          })
          .mockResolvedValueOnce({ ok: true, action: 'click' })
        const batchClickResponse = await fetch(`http://${identity.address}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${identity.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            action: 'batch',
            timeoutMs,
            steps: [{ action: 'click', index: 1 }],
          }),
        })
        await expect(batchClickResponse.json()).resolves.toMatchObject({
          ok: true,
          data: { ok: true, kind: 'browser.batch', completedSteps: 1, totalSteps: 1 },
        })
        expect(browser.waitForAgentCursorArrival).toHaveBeenCalledWith(
          'workspace-browser',
          expect.any(Number),
          expect.any(Number)
        )

        const budget = browser.waitForAgentCursorArrival.mock.calls[0]?.[2]
        if (timeoutMs === undefined) expect(budget).toBe(1_500)
        else {
          expect(budget).toBeGreaterThan(1_500)
          expect(budget).toBeLessThanOrEqual(timeoutMs)
        }
      }

      // Batch retries a dynamic semantic target after a prior mutation and respects autoSettle: false.
      browser.evaluate.mockReset()
      browser.evaluate
        .mockResolvedValueOnce({ ok: true, action: 'fill' })
        .mockResolvedValueOnce({
          ok: false,
          action: 'click',
          error: { code: 'element_not_found', message: 'Menu item not mounted yet' },
        })
        .mockResolvedValueOnce({
          ok: true,
          previewOnly: true,
          target: { rect: { x: 40, y: 40, width: 80, height: 24 } },
        })
        .mockResolvedValueOnce({ ok: true, action: 'click' })
        .mockResolvedValueOnce({
          kind: 'browser.inspect',
          inspectText: 'Page: Updated\nURL: https://example.test/',
        })
      const semanticRetryResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          autoSettle: false,
          inspectAfter: true,
          steps: [
            { action: 'fill', index: 1, text: 'open menu' },
            { action: 'click', role: 'menuitemcheckbox', name: 'English', waitForTargetMs: 500 },
          ],
        }),
      })
      await expect(semanticRetryResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: true,
          kind: 'browser.batch',
          completedSteps: 2,
          totalSteps: 2,
          inspect: { kind: 'browser.inspect' },
        },
      })
      expect(browser.evaluate).toHaveBeenCalledTimes(5)

      // Per-step timeoutMs applies cumulatively across dynamic target retries without resetting.
      browser.evaluate.mockReset()
      const seenDeadlines: number[] = []
      const firstAttempt = Promise.withResolvers<unknown>()
      const secondAttemptStarted = Promise.withResolvers<void>()
      let evalCalls = 0
      browser.evaluate
        .mockResolvedValueOnce({ ok: true, action: 'fill' })
        .mockImplementation(async (_label, _script, options) => {
          evalCalls += 1
          if (typeof options?.timeoutMs === 'number') seenDeadlines.push(options.timeoutMs)
          if (evalCalls === 1) {
            return firstAttempt.promise
          }
          secondAttemptStarted.resolve()
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new Error('Browser operation cancelled')),
              { once: true }
            )
          })
        })
      const stepTimeoutStartedAt = performance.now()
      const stepTimeoutPromise = fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          timeoutMs: 5_000,
          steps: [
            { action: 'fill', index: 1, text: 'trigger' },
            {
              action: 'click',
              role: 'button',
              name: 'Never mounts',
              timeoutMs: 320,
              waitForTargetMs: 1_500,
            },
          ],
        }),
      })
      await vi.waitFor(() => {
        expect(seenDeadlines.length).toBe(1)
      })
      await new Promise(resolve => setTimeout(resolve, 40))
      firstAttempt.resolve({
        ok: false,
        action: 'click',
        error: { code: 'element_not_found', message: 'Still missing' },
      })
      await secondAttemptStarted.promise
      const stepTimeoutResponse = await stepTimeoutPromise
      const stepTimeoutPayload = (await stepTimeoutResponse.json()) as {
        ok: boolean
        data: { ok: boolean; completedSteps: number; error?: { code?: string } }
      }
      expect(stepTimeoutPayload.ok).toBe(true)
      expect(stepTimeoutPayload.data.ok).toBe(false)
      expect(stepTimeoutPayload.data.completedSteps).toBe(1)
      expect(stepTimeoutPayload.data.error?.code).toBe('operation_timed_out')
      expect(performance.now() - stepTimeoutStartedAt).toBeLessThan(900)
      expect(seenDeadlines.length).toBe(2)
      expect(seenDeadlines[1]).toBeLessThan(seenDeadlines[0])

      await expectApprovalExpiry(true)

      // Batch retries an inspected button that transitions from disabled (element_not_actionable) after fill.
      browser.evaluate.mockReset()
      browser.evaluate
        .mockResolvedValueOnce({ ok: true, action: 'fill' })
        .mockResolvedValueOnce({
          ok: false,
          action: 'click',
          error: { code: 'element_not_actionable', message: 'Target element is disabled.' },
        })
        .mockResolvedValueOnce({
          ok: true,
          previewOnly: true,
          target: { rect: { x: 20, y: 20, width: 60, height: 30 } },
        })
        .mockResolvedValueOnce({ ok: true, action: 'click' })
      const disabledRetryResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 1, text: 'hello' },
            { action: 'click', index: 2, waitForTargetMs: 500 },
          ],
        }),
      })
      await expect(disabledRetryResponse.json()).resolves.toMatchObject({
        ok: true,
        data: { ok: true, kind: 'browser.batch', completedSteps: 2, totalSteps: 2 },
      })

      // A trailing inspect step with inspectAfter=true must not run a duplicate final inspect.
      browser.evaluate.mockClear()
      browser.evaluate.mockResolvedValueOnce({
        kind: 'browser.inspect',
        inspectId: 'insp-reused',
        inspectText: 'Page: Reused',
      })
      const reuseInspectResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          inspectAfter: true,
          inspectOptions: { mode: 'compact' },
          steps: [{ action: 'inspect', options: { mode: 'compact' } }],
        }),
      })
      await expect(reuseInspectResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: true,
          kind: 'browser.batch',
          completedSteps: 1,
          totalSteps: 1,
          inspect: { inspectId: 'insp-reused', inspectText: 'Page: Reused' },
        },
      })
      expect(browser.evaluate).toHaveBeenCalledTimes(1)

      // Replacing the guest WebContents under the same pinned label aborts subsequent batch steps.
      browser.evaluate.mockReset()
      let currentGuestId = 101
      browser.guestIdentity.mockImplementation(() => currentGuestId)
      browser.evaluate.mockImplementationOnce(async () => {
        currentGuestId = 202
        return { ok: true, action: 'fill' }
      })
      const replacedGuestResponse = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [
            { action: 'fill', index: 1, text: 'first' },
            { action: 'fill', index: 2, text: 'must-not-run-on-replacement' },
          ],
        }),
      })
      await expect(replacedGuestResponse.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          completedSteps: 1,
          error: { code: 'approval_target_changed' },
        },
      })
      expect(browser.evaluate).toHaveBeenCalledTimes(1)

      // Overlapping inspect completing while a batch runs does not emit idle until the batch ends.
      browser.evaluate.mockReset()
      vi.mocked(browser.manager.emitAgentState).mockClear()
      const holdBatchStep = Promise.withResolvers<unknown>()
      browser.evaluate
        .mockImplementationOnce(() => holdBatchStep.promise)
        .mockResolvedValueOnce({ kind: 'browser.inspect', inspectId: 'overlap' })
      const runningBatch = fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          steps: [{ action: 'fill', index: 1, text: 'hold' }],
        }),
      })
      await vi.waitFor(() => {
        expect(browser.evaluate).toHaveBeenCalledTimes(1)
      })
      const overlappingInspect = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'inspect' }),
      })
      await expect(overlappingInspect.json()).resolves.toMatchObject({ ok: true })
      expect(
        vi.mocked(browser.manager.emitAgentState).mock.calls.some(([, status]) => status === 'idle')
      ).toBe(false)
      holdBatchStep.resolve({ ok: true, action: 'fill' })
      await expect((await runningBatch).json()).resolves.toMatchObject({
        ok: true,
        data: { ok: true },
      })
      expect(
        vi.mocked(browser.manager.emitAgentState).mock.calls.some(([, status]) => status === 'idle')
      ).toBe(true)

      // Relabeling a tab keeps the mutation lease attached to the same guest WebContents.
      browser.evaluate.mockReset()
      currentGuestId = 303
      let activeTabLabel = 'workspace-browser'
      browser.activeLabel.mockImplementation(() => activeTabLabel)
      const holdRelabelMutation = Promise.withResolvers<unknown>()
      browser.evaluate.mockImplementationOnce(() => holdRelabelMutation.promise)
      const relabeledFirstMutation = fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'fill', index: 1, text: 'first', timeoutMs: 2_000 }),
      })
      await vi.waitFor(() => {
        expect(browser.evaluate).toHaveBeenCalledTimes(1)
      })
      activeTabLabel = 'workspace-browser-relabeled'
      for (const action of [
        { action: 'fill', index: 2, text: 'second', timeoutMs: 60 },
        { action: 'navigate', url: 'https://example.test/attachment' },
      ]) {
        const overlappingRelabeled = await fetch(`http://${identity.address}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${identity.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(action),
        })
        await expect(overlappingRelabeled.json()).resolves.toMatchObject({
          ok: true,
          data: { ok: false, error: { code: 'operation_in_flight' } },
        })
      }
      holdRelabelMutation.resolve({ ok: true, action: 'fill' })
      await expect((await relabeledFirstMutation).json()).resolves.toMatchObject({
        ok: true,
        data: { ok: true },
      })
      browser.activeLabel.mockImplementation(() => 'workspace-browser')
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test.each(['batch', 'step', 'final inspect'] as const)(
    'cancels the %s signal when evaluation reports the deadline before the timer runs',
    async scope => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-deadline-'))
      const browser = fakeBrowser()
      browser.has.mockReturnValue(true)
      const bridge = new EmbeddedBrowserBridge(browser.manager, executorHome)
      bridges.push(bridge)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
      try {
        const identity = JSON.parse(await readFile(await bridge.start(), 'utf8')) as {
          address: string
          token: string
        }
        const stepTimeout = scope === 'step'
        const inspectAfter = scope === 'final inspect'
        let signal: AbortSignal | undefined
        if (inspectAfter) browser.evaluate.mockResolvedValueOnce({ ok: true, action: 'press' })
        browser.evaluate.mockImplementationOnce(async (_label, _expression, options) => {
          signal = options.signal
          // Advance the monotonic clock without delivering the scheduled timeout.
          clock.mockReturnValue(80)
          throw new Error('Evaluation timed out')
        })
        const response = await fetch(`http://${identity.address}/browser`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${identity.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            action: 'batch',
            timeoutMs: stepTimeout ? 5_000 : 80,
            steps: [{ action: 'press', key: 'Enter', timeoutMs: stepTimeout ? 80 : undefined }],
            inspectAfter,
            autoSettle: false,
          }),
        })
        await expect(response.json()).resolves.toMatchObject({
          ok: true,
          data: {
            ok: false,
            completedSteps: inspectAfter ? 1 : 0,
            error: { code: stepTimeout ? 'operation_timed_out' : 'batch_timeout' },
          },
        })
        expect(signal?.reason).toBe(BROWSER_OPERATION_DEADLINE)
      } finally {
        clock.mockRestore()
        vi.useRealTimers()
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )

  test('enforces batch timeout when fullControlEnabled hangs on settings I/O', async () => {
    const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-batch-settings-timeout-'))
    const browser = fakeBrowser()
    browser.has.mockReturnValue(true)
    const bridge = new EmbeddedBrowserBridge(
      browser.manager,
      executorHome,
      () => new Promise<boolean>(() => undefined)
    )
    bridges.push(bridge)
    try {
      const runtimePath = await bridge.start()
      const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
        address: string
        token: string
      }
      const startedAt = performance.now()
      const response = await fetch(`http://${identity.address}/browser`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${identity.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'batch',
          timeoutMs: 80,
          steps: [{ action: 'press', key: 'Enter' }],
        }),
      })
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        data: {
          ok: false,
          kind: 'browser.batch',
          completedSteps: 0,
          totalSteps: 1,
          error: { code: 'batch_timeout', suggestedNextAction: 'inspect' },
        },
      })
      expect(performance.now() - startedAt).toBeLessThan(1_500)
      expect(browser.evaluate).not.toHaveBeenCalled()
    } finally {
      await bridge.stop()
      await rm(executorHome, { recursive: true, force: true })
    }
  })

  test.each(['paused', 'tabChanged', 'revoked'] as const)(
    'rechecks control state after waiting for the mutation lease (%s)',
    async change => {
      const executorHome = await mkdtemp(join(tmpdir(), 'wework-browser-lease-recheck-'))
      const browser = fakeBrowser()
      browser.has.mockReturnValue(true)
      const firstMutation = Promise.withResolvers<unknown>()
      browser.evaluate.mockImplementationOnce(() => firstMutation.promise)
      let fullControl = true
      const bridge = new EmbeddedBrowserBridge(
        browser.manager,
        executorHome,
        async () => fullControl
      )
      bridges.push(bridge)
      try {
        const runtimePath = await bridge.start()
        const identity = JSON.parse(await readFile(runtimePath, 'utf8')) as {
          address: string
          token: string
        }
        const postPress = () =>
          fetch(`http://${identity.address}/browser`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${identity.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ action: 'press', key: 'Enter', timeoutMs: 2_000 }),
          }).then(response => response.json())

        const reqA = postPress()
        await vi.waitFor(() => expect(browser.evaluate).toHaveBeenCalledTimes(1))
        const pausedChecksBeforeB = vi.mocked(browser.manager.isAgentControlPaused).mock.calls
          .length
        const reqB = postPress()
        // With fullControl=true, B checks isAgentControlPaused in handleRequest, dispatchWithApproval, and runAction pre-check (3 calls).
        await vi.waitFor(() =>
          expect(
            vi.mocked(browser.manager.isAgentControlPaused).mock.calls.length
          ).toBeGreaterThanOrEqual(pausedChecksBeforeB + 3)
        )

        if (change === 'paused') {
          vi.mocked(browser.manager.isAgentControlPaused).mockReturnValue(true)
        } else if (change === 'tabChanged') {
          browser.activeLabel.mockReturnValue('workspace-browser-2')
        } else {
          fullControl = false
        }

        firstMutation.resolve({ ok: true, action: 'press' })
        const [resA, resB] = await Promise.all([reqA, reqB])
        expect(resA).toMatchObject({ ok: true, data: { ok: true, action: 'press' } })
        expect(resB).toMatchObject({
          ok: true,
          data: {
            ok: false,
            error: {
              code: change === 'paused' ? 'user_control' : 'approval_target_changed',
            },
          },
        })
        expect(browser.evaluate).toHaveBeenCalledTimes(1)
      } finally {
        firstMutation.resolve({ ok: true, action: 'press' })
        await bridge.stop()
        await rm(executorHome, { recursive: true, force: true })
      }
    }
  )
})

function fakeBrowser() {
  const uploadedSnapshots = new BrowserApprovedUploads()
  uploadStores.push(uploadedSnapshots)
  const stageApprovedUpload = vi.fn<EmbeddedBrowserManager['stageApprovedUpload']>((file, signal) =>
    uploadedSnapshots.create(file, signal)
  )
  const activeLabel = vi.fn((label: string) => label)
  const has = vi.fn<(label?: string) => boolean>(() => false)
  const requestOpen = vi.fn<EmbeddedBrowserManager['requestOpen']>(() => () => false)
  const requestPanel = vi.fn<EmbeddedBrowserManager['requestPanel']>()
  type FixtureState = Pick<
    BrowserPageState,
    'label' | 'nativeLabel' | 'title' | 'url' | 'isLoading' | 'navigationError'
  >
  const state = vi.fn(
    (): FixtureState => ({
      label: 'workspace-browser',
      nativeLabel: 'workspace-browser',
      title: null,
      url: null,
      isLoading: false,
      navigationError: null,
    })
  )
  const navigate = vi.fn<EmbeddedBrowserManager['navigate']>(async () => undefined)
  const waitForNavigation = vi.fn<EmbeddedBrowserManager['waitForNavigation']>(
    async () => undefined
  )
  const evaluate = vi.fn()
  const clickAt = vi.fn<EmbeddedBrowserManager['clickAt']>(
    async (_label, _x, _y, _expected, beforeDispatch) => {
      beforeDispatch?.()
    }
  )
  const inspectNativeClickTarget = vi.fn<EmbeddedBrowserManager['inspectNativeClickTarget']>(
    async () => ({
      contentsId: 1,
      url: 'https://example.test/',
      frameId: 'fixture-frame',
      backendNodeId: 42,
      navigationRevision: 0,
      scale: 1,
      metricsRevision: 0,
      emulated: false,
    })
  )
  const inspectUploadTarget = vi.fn<EmbeddedBrowserManager['inspectUploadTarget']>(
    async (_label, selector) => ({
      url: 'https://example.test/',
      selector: selector ?? 'input[type="file"]',
      backendNodeId: 43,
      contentsId: 1,
      navigationRevision: 0,
    })
  )
  const uploadFiles = vi.fn<EmbeddedBrowserManager['uploadFiles']>(
    async (_label, _selector, _files, _expectedTarget, beforeCommit, beforeDispatch) => {
      await beforeCommit?.()
      beforeDispatch?.()
      return { selector: 'input[type="file"]' }
    }
  )
  const clearData = vi.fn(async () => 1)
  const guestIdentity = vi.fn(() => 1)
  const navigationToken = vi.fn(() => 1)
  const approvalPage = vi.fn(() => ({
    contentsId: guestIdentity(),
    url: 'https://example.test/',
    navigationRevision: 0,
    title: 'Fixture',
  }))
  const hideAgentCursor = vi.fn()
  const showAgentCursor = vi.fn(() => 1)
  const waitForAgentCursorArrival = vi.fn<EmbeddedBrowserManager['waitForAgentCursorArrival']>(
    async () => true
  )
  const manager = {
    openTargets: new BrowserOpenTargets(),
    profile: { version: 0, rule: () => 'inherit' },
    activeLabel,
    has,
    guestIdentity,
    navigationToken,
    approvalPage,
    requestOpen,
    requestPanel,
    state,
    navigate,
    waitForNavigation,
    reload: vi.fn(),
    requestClose: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    evaluate,
    clickAt,
    inspectNativeClickTarget,
    isAgentControlPaused: vi.fn(() => false),
    registerAgentApproval: vi.fn(() => null),
    waitForAgentApproval: vi.fn(),
    emitAgentState: vi.fn(),
    emitAgentStepStarted: vi.fn(),
    hideAgentCursor,
    showAgentCursor,
    waitForAgentCursorArrival,
    inspectUploadTarget,
    uploadFiles,
    stageApprovedUpload,
    clearData,
  } as unknown as EmbeddedBrowserManager
  return {
    activeLabel,
    clearData,
    clickAt,
    guestIdentity,
    navigationToken,
    inspectNativeClickTarget,
    evaluate,
    has,
    hideAgentCursor,
    inspectUploadTarget,
    manager,
    navigate,
    waitForNavigation,
    requestOpen,
    requestPanel,
    showAgentCursor,
    state,
    uploadFiles,
    stageApprovedUpload,
    waitForAgentCursorArrival,
  }
}

async function capturedDomApproval() {
  const contents = new FakeWebContents()
  contents.debugger.isAttached.mockReturnValue(true)
  contents.debugger.sendCommand.mockImplementation(async method => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'fixture-approval' } }
    if (method === 'Runtime.callFunctionOn') {
      return {
        result: {
          value: {
            ok: false,
            approval: { reason: 'Confirm field' },
            error: { code: 'approval_required' },
          },
        },
      }
    }
    return {}
  })
  return new BrowserScriptEvaluator(contents as unknown as WebContents).evaluate('fixture', {
    awaitPromise: false,
    captureDomApproval: true,
  })
}
