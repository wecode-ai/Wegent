import { validateDataRange, RANGE_DAYS } from '../shared/browser-profile.js'
import { BROWSER_APPROVAL_TIMEOUT_MS } from './browser-agent-approvals.js'
import { checkSiteAccess, fileActions, siteDenied } from './browser-site-access.js'
import { verifyDownloadedDocument } from './browser-document-exports.js'
import { BrowserDocumentTools } from './browser-document-tools.js'
import { workspaceExportFormats } from './browser-workspace-export.js'
import {
  resolveOwner,
  routeLabel,
  staleTab,
  tabActions,
  type BrowserRoute,
} from './browser-tab-actions.js'
import { publicPageUrl, describeTab } from './browser-tab-directory.js'
import { captureDocument, type CaptureRect } from './web-contents-capture.js'
import { dispatchPointer, pointerInput, pointerTargets } from './browser-pointer.js'
import { browserTrigger, downloadTimeout } from './browser-trigger-events.js'
import { accessibilityTree } from './browser-diagnostics.js'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  sameTargetPage,
  type BrowserTargetPage,
  type BrowserNativeClickTargetSnapshot,
  type BrowserUploadTargetSnapshot,
} from './browser-approved-targets.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import {
  BROWSER_DEVICE_MAX_DIMENSION,
  BROWSER_DEVICE_MIN_HEIGHT,
  BROWSER_DEVICE_MIN_WIDTH,
  BrowserViewportResizeSupersededError,
  type BrowserViewportSize,
} from '../shared/browser-viewport.js'
import {
  BrowserExpressionError,
  takeDomApprovalTarget,
  type BrowserDomApprovalTarget,
  type BrowserScriptEvaluationOptions,
} from './browser-script-evaluator.js'
import {
  uploadFileIdentity,
  type ApprovedUploadFile,
  type ApprovedUploadSnapshot,
} from './browser-approved-uploads.js'
import {
  BATCH_FAILED_STEP,
  runEmbeddedBrowserBatch,
  type EmbeddedBrowserBatchResult,
} from './embedded-browser-batch.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'
import { BrowserMutationLeaseManager } from './embedded-browser-mutation-lease.js'
import { BROWSER_OPERATION_DEADLINE, withTimeout } from './browser-operation-timeout.js'

const RUNTIME_FILE = 'embedded-browser-bridge.json'
const DEFAULT_LABEL = 'workspace-browser'
const OPEN_TIMEOUT_MS = 15_000
const DEFAULT_EVAL_TIMEOUT_MS = 10_000
const WAIT_DEADLINE_MESSAGE = 'Embedded browser wait deadline exceeded'
const MAX_BODY_BYTES = 1024 * 1024
const EMBEDDED_BROWSER_DATA_KINDS = ['cookies', 'cache', 'storage', 'history', 'downloads'] as const
type EmbeddedBrowserDataKind = (typeof EMBEDDED_BROWSER_DATA_KINDS)[number]
const DEFAULT_CLEAR_DATA_KINDS: readonly EmbeddedBrowserDataKind[] = ['cookies', 'cache', 'storage']

interface BrowserBridgeRequest {
  action: string
  url?: string
  path?: string
  paths?: string[]
  expression?: string
  selector?: string
  role?: string
  name?: string
  exact?: boolean
  text?: string
  key?: string
  x?: number
  y?: number
  timeoutMs?: number
  cursorTimeoutMs?: number
  waitForTargetMs?: number
  autoSettle?: boolean
  settleMs?: number
  label?: string
  browserSessionId?: string
  tabId?: string
  documentId?: string
  accessValid?: () => boolean
  canRead?: (target?: string) => boolean
  siteUploadAllowed?: boolean
  expectedGuestId?: number
  onResolvedTarget?: (target: { label: string; guestId: number | null }) => void
  options?: Record<string, unknown>
  inspectId?: string
  index?: number
  ref?: string
  kinds?: string[]
  steps?: BrowserBridgeRequest[]
  inspectAfter?: boolean
  inspectOptions?: Record<string, unknown>
}

interface BrowserBridgeResponse {
  ok: boolean
  data?: unknown
  error?: string
}

interface RuntimeRecord {
  schemaVersion: 1
  pid: number
  address: string
  token: string
  startedAtUnixMs: number
}

export class EmbeddedBrowserBridge {
  private readonly documentTools = new BrowserDocumentTools()
  private server: Server | null = null
  private runtimePath: string | null = null
  private baseUrl: string | null = null
  private token: string | null = null
  private readonly inFlight = new Set<AbortController>()
  private readonly activeObservableOps = new Map<string, number>()
  private readonly mutationLeases = new BrowserMutationLeaseManager()

  constructor(
    private readonly browser: EmbeddedBrowserManager,
    private readonly executorHome: string,
    private readonly fullControlEnabled: () => Promise<boolean> = async () => false
  ) {}

  async start(): Promise<string> {
    if (this.server && this.runtimePath) return this.runtimePath
    const token = randomBytes(32).toString('base64url')
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, token)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Failed to read embedded browser bridge address')
    }
    const runtimePath = join(this.executorHome, 'runtime', RUNTIME_FILE)
    const record: RuntimeRecord = {
      schemaVersion: 1,
      pid: process.pid,
      address: `127.0.0.1:${address.port}`,
      token,
      startedAtUnixMs: Date.now(),
    }
    try {
      await writeRuntimeRecord(runtimePath, record)
    } catch (error) {
      server.close()
      throw error
    }
    this.server = server
    this.runtimePath = runtimePath
    this.baseUrl = `http://127.0.0.1:${address.port}`
    this.token = token
    return runtimePath
  }

  environment(): NodeJS.ProcessEnv {
    if (!this.baseUrl || !this.token) {
      throw new Error('Embedded browser bridge has not started')
    }
    return {
      WEWORK_EMBEDDED_BROWSER_BRIDGE_URL: this.baseUrl,
      WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN: this.token,
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    const runtimePath = this.runtimePath
    this.server = null
    this.runtimePath = null
    this.baseUrl = null
    this.token = null
    this.documentTools.dispose()
    for (const controller of this.inFlight) controller.abort()
    await Promise.allSettled([
      runtimePath ? rm(runtimePath, { force: true }) : Promise.resolve(),
      server ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve(),
    ])
  }

  private async handleRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
    token: string
  ): Promise<void> {
    // A browser mutation cannot be replayed after an idle-socket close race.
    response.setHeader('connection', 'close')
    response.setHeader('access-control-allow-origin', '*')
    response.setHeader('access-control-allow-headers', 'content-type, authorization')
    response.setHeader('content-type', 'application/json')
    if (request.headers.authorization !== `Bearer ${token}`) {
      writeResponse(response, 401, {
        ok: false,
        error: 'Unauthorized embedded browser bridge request',
      })
      return
    }
    if (request.method === 'GET' && request.url === '/status') {
      await this.dispatchAndWrite(response, { action: 'status' })
      return
    }
    if (request.method !== 'POST' || request.url !== '/browser') {
      writeResponse(response, 404, {
        ok: false,
        error: 'Unknown embedded browser bridge endpoint',
      })
      return
    }
    try {
      const body = await readJsonBody(request)
      await this.dispatchAndWrite(response, body)
    } catch (error) {
      writeResponse(response, 400, {
        ok: false,
        error: errorMessage(error),
      })
    }
  }

  private async dispatchAndWrite(
    response: import('node:http').ServerResponse,
    request: BrowserBridgeRequest
  ): Promise<void> {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    this.inFlight.add(controller)
    response.once('close', cancel)
    try {
      writeResponse(response, 200, {
        ok: true,
        data: await this.dispatch(request, controller.signal),
      })
    } catch (error) {
      writeResponse(response, 200, {
        ok: false,
        error: errorMessage(error),
      })
    } finally {
      response.off('close', cancel)
      this.inFlight.delete(controller)
    }
  }

  private async dispatch(request: BrowserBridgeRequest, signal: AbortSignal): Promise<unknown> {
    if (
      [
        'saveAssets',
        'export',
        'exportDocument',
        'exportSubtitles',
        'clipboard',
        'webTools',
        'callWebTool',
      ].includes(request.action) &&
      (!request.tabId || !request.documentId)
    )
      return staleTab()
    // Capture the pane before an approval can switch focus to a different task.
    const requested = request.label?.trim() || DEFAULT_LABEL
    const scope =
      requested === DEFAULT_LABEL
        ? (this.browser.openTargets.resolve(DEFAULT_LABEL)?.baseLabel ?? requested)
        : requested
    const scopedTabs = ['newTab', 'tabs', 'finishTabs'].includes(request.action)
    if (request.documentId && !request.tabId) return staleTab()
    const baseLabel: BrowserRoute = request.tabId
      ? {
          owner: resolveOwner(this.browser, scope),
          tabId: request.tabId,
          documentId: request.documentId,
        }
      : scopedTabs
        ? resolveOwner(this.browser, scope)
        : scope
    const label = routeLabel(this.browser, baseLabel)
    if (!label) return staleTab()
    const action = request.action
    const observable = isObservableAction(action)
    const guestId =
      observable || typeof baseLabel !== 'string' ? this.browser.guestIdentity(label) : null
    if (typeof baseLabel !== 'string') {
      request = { ...request, expectedGuestId: guestId ?? undefined }
    }
    const privateStep = this.browser.handoff?.(label)
    const privacyRevision = this.browser.privacyRevision?.(label)
    if (privateStep && !['tabs', 'status', 'finishTabs'].includes(action)) {
      const state = { paused: true, handoff: privateStep, tabId: request.tabId }
      if (action === 'tab' || action === 'present') return { ok: true, ...state }
      return { ...agentControlPausedResult(action), ...state }
    }
    const mutating = isMutatingAction(action)
    const target = actionTarget(request)
    if (mutating && this.browser.isAgentControlPaused(label)) {
      const result = agentControlPausedResult(action)
      this.browser.emitAgentState(label, 'paused', {
        action,
        target,
        message: 'User is controlling the embedded browser.',
        errorCode: 'user_control',
      })
      return result
    }
    // A cancelled operation can settle after its tab closed or the label was reused.
    const operationKey = `${guestId}:${label}`
    const stillCurrent = () => guestId === null || this.browser.guestIdentity(label) === guestId
    if (observable) {
      this.activeObservableOps.set(
        operationKey,
        (this.activeObservableOps.get(operationKey) ?? 0) + 1
      )
      this.browser.emitAgentState(label, 'running', {
        action,
        target,
        startedOperation: { action, target },
      })
    }

    const releaseObservable = (): number => {
      if (!observable) return 0
      const remaining = Math.max(0, (this.activeObservableOps.get(operationKey) ?? 1) - 1)
      if (remaining === 0) this.activeObservableOps.delete(operationKey)
      else this.activeObservableOps.set(operationKey, remaining)
      return remaining
    }

    try {
      if (observable || action === 'selectTab' || action === 'handoff') {
        const waking = this.browser.wakeTab?.(label)
        if (waking)
          await withTimeout(
            waking,
            request.timeoutMs,
            'Timed out while waking the browser tab',
            signal
          )
      }
      const response = await this.dispatchWithApproval(baseLabel, label, request, signal)
      const result =
        action !== 'handoff' && privacyRevision !== this.browser.privacyRevision?.(label)
          ? agentControlPausedResult(action)
          : response
      const object =
        result && typeof result === 'object' && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : null
      if (observable) {
        const remaining = releaseObservable()
        if (!stillCurrent()) return result
        const error = object?.error as { code?: unknown; message?: unknown } | undefined
        const errorCode = typeof error?.code === 'string' ? error.code : null
        const nextStatus = object?.ok === false ? 'needs_user' : 'idle'
        if (nextStatus !== 'idle' || remaining === 0) {
          const failedStep =
            action === 'batch' && errorCode === 'approval_expired'
              ? (object as EmbeddedBrowserBatchResult | null)?.[BATCH_FAILED_STEP]
              : undefined
          const failedRequest = failedStep ? request.steps?.[failedStep.index] : undefined
          const resultLabel = failedStep?.label ?? label
          if (resultLabel !== label && remaining === 0) {
            this.browser.emitAgentState(label, 'idle', { action, target })
          }
          this.browser.emitAgentState(resultLabel, nextStatus, {
            action: failedStep?.action ?? action,
            target: failedRequest ? actionTarget(failedRequest) : target,
            message: typeof error?.message === 'string' ? error.message : null,
            errorCode,
          })
        }
      }
      return result
    } catch (error) {
      if (observable) {
        const remaining = releaseObservable()
        if (
          remaining === 0 &&
          stillCurrent() &&
          !(error instanceof BrowserViewportResizeSupersededError)
        ) {
          this.browser.emitAgentState(label, 'error', {
            action,
            target,
            message: errorMessage(error),
            errorCode: 'operation_failed',
          })
        }
      }
      throw error
    }
  }

  private async dispatchWithApproval(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    deadline?: number
  ): Promise<unknown> {
    const mutating = isMutatingAction(request.action)
    if (this.browser.handoff?.(label) && !['tabs', 'status', 'finishTabs'].includes(request.action))
      return agentControlPausedResult(request.action)
    if (typeof baseLabel !== 'string' && routeLabel(this.browser, baseLabel) !== label)
      return staleTab()
    const approvalDeadline = Math.min(
      deadline ?? Infinity,
      performance.now() + BROWSER_APPROVAL_TIMEOUT_MS
    )
    const assetNames =
      request.action === 'saveAssets'
        ? this.documentTools.assetSummary(this.browser, label, request)
        : undefined
    const access = await checkSiteAccess(
      this.browser,
      label,
      request,
      signal,
      approvalDeadline,
      assetNames
    )
    if (access.failure) return access.failure
    request = {
      ...request,
      accessValid: access.valid,
      canRead: access.canRead,
      siteUploadAllowed: access.allowUpload,
    }
    // A parallel attachment navigation must not inherit a click's download approval.
    const navigation = ['open', 'navigate', 'reload', 'back', 'forward'].includes(request.action)
    const lease =
      navigation && this.browser.has(label)
        ? await this.acquireMutationLease(label, request.action, 0, signal)
        : null
    if (lease && !lease.ok) return lease.response
    let result: unknown
    try {
      if (lease && routeLabel(this.browser, baseLabel) !== label) return staleTab()
      result = await this.dispatchGranted(
        baseLabel,
        label,
        request,
        signal,
        mutating,
        access,
        approvalDeadline,
        deadline
      )
    } finally {
      lease?.release()
    }
    if (
      request.action !== 'handoff' &&
      request.action !== 'newTab' &&
      request.action !== 'history' &&
      request.canRead &&
      !request.canRead()
    )
      return siteDenied('The page or site permissions changed. Check the target before continuing.')
    return result
  }

  private async dispatchGranted(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    mutating: boolean,
    access: Awaited<ReturnType<typeof checkSiteAccess>>,
    approvalDeadline: number,
    deadline?: number
  ): Promise<unknown> {
    if (
      mutating &&
      !access.forceApproval &&
      (access.allowUpload ||
        (await this.readFullControlEnabled(signal, request.timeoutMs, deadline)))
    ) {
      if (signal.aborted) throw new Error('Browser operation cancelled')
      if (this.browser.isAgentControlPaused(label)) return agentControlPausedResult(request.action)
      return this.dispatchAction(
        baseLabel,
        label,
        { ...request, options: { ...request.options, riskApproved: true } },
        signal,
        true,
        undefined,
        true
      )
    }
    const page =
      mutating && request.action !== 'clearData' ? this.browser.approvalPage(label) : null
    const result = await this.dispatchAction(
      baseLabel,
      label,
      mutating
        ? {
            ...request,
            options: {
              ...request.options,
              requireApproval: access.forceApproval,
              riskApproved: false,
            },
          }
        : request,
      signal
    )
    if (!mutating || !result || typeof result !== 'object' || Array.isArray(result)) return result
    const response = result as Record<string, unknown>
    const domTarget = takeDomApprovalTarget(response)
    const pendingTarget: ApprovedBrowserTarget | null =
      domTarget && page
        ? { kind: 'dom', target: domTarget, page }
        : takePendingApprovalTarget(response)
    try {
      if ((response.error as { code?: unknown } | undefined)?.code !== 'approval_required')
        return result
      if (
        request.action !== 'clearData' &&
        (!pendingTarget || !page || !this.approvalPageMatches(label, page))
      ) {
        return approvalTargetChangedResult(
          request.action,
          'The browser document or target changed before approval.'
        )
      }
      const source = response.approval as { pageUrl?: string; pageTitle?: string } | undefined
      if (signal.aborted) throw new Error('Browser operation cancelled')
      const approval = this.browser.registerAgentApproval(
        label,
        request.action,
        response,
        {
          pageUrl: pendingTarget?.kind === 'dom' ? source?.pageUrl : page?.url,
          pageTitle: pendingTarget?.kind === 'dom' ? source?.pageTitle : page?.title,
        },
        approvalDeadline
      )
      if (!approval) return result
      const decision = this.browser.waitForAgentApproval(label, approval.approvalId, signal)
      this.browser.emitAgentState(label, 'needs_user', {
        action: request.action,
        errorCode: 'approval_required',
      })
      const outcome = await decision
      if (outcome === 'approved' && signal.reason === BROWSER_OPERATION_DEADLINE) {
        throw new Error('Browser operation deadline elapsed after approval')
      }
      if (outcome !== 'approved' || signal.aborted) {
        const code =
          signal.aborted && signal.reason !== BROWSER_OPERATION_DEADLINE ? 'cancelled' : outcome
        return {
          ...response,
          approval: null,
          error: {
            code: `approval_${code}`,
            message: `Browser action approval was ${code}.`,
            recoverable: false,
          },
        }
      }
      const remaining = deadline === undefined ? undefined : Math.ceil(deadline - performance.now())
      if (remaining !== undefined && remaining <= 0) {
        throw new Error('Browser operation deadline elapsed after approval')
      }
      if (this.browser.isAgentControlPaused(label)) return agentControlPausedResult(request.action)
      if (
        routeLabel(this.browser, baseLabel) !== label ||
        (page && !this.approvalPageMatches(label, page))
      ) {
        return approvalTargetChangedResult(
          request.action,
          'The approved browser document changed before execution.'
        )
      }
      this.browser.emitAgentState(label, 'running', {
        action: request.action,
        target: actionTarget(request),
      })
      return await this.dispatchAction(
        baseLabel,
        label,
        {
          ...request,
          ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
          options: { ...request.options, riskApproved: true },
        },
        signal,
        true,
        pendingTarget
      )
    } finally {
      domTarget?.release()
    }
  }

  private approvalPageMatches(label: string, expected: BrowserTargetPage): boolean {
    const page = this.browser.approvalPage(label)
    return page !== null && sameTargetPage(expected, page)
  }

  private async dispatchAction(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    riskApproved = false,
    approvedTarget?: ApprovedBrowserTarget | null,
    fullControlGrant = false
  ): Promise<unknown> {
    if (typeof baseLabel !== 'string' && routeLabel(this.browser, baseLabel) !== label)
      return staleTab()
    if (request.accessValid && !request.accessValid())
      return siteDenied('The page or website permission changed.')
    switch (request.action) {
      case 'tabs':
      case 'tab':
      case 'selectTab':
      case 'hidePanel':
      case 'handoff':
      case 'finishTabs':
      case 'present':
        if (request.action === 'present' && !this.browser.has(label)) {
          return {
            ok: true,
            kind: 'browser.presentation',
            presentation: 'closed',
            visible: false,
            reparent: false,
          }
        }
        return tabActions(
          this.browser,
          typeof baseLabel === 'string' ? resolveOwner(this.browser, baseLabel) : baseLabel.owner,
          label,
          request
        )
      case 'assets':
      case 'saveAssets':
      case 'export':
      case 'exportDocument':
      case 'exportSubtitles':
      case 'clipboard':
      case 'webTools':
      case 'callWebTool': {
        const timeout = clampNumber(request.options?.timeoutMs, 100, 40000, 38000)
        const lease = await this.acquireMutationLease(label, request.action, timeout, signal)
        if (!lease.ok) return lease.response
        const deadline = AbortSignal.timeout(timeout)
        const abort = AbortSignal.any([signal, deadline])
        const valid = () =>
          routeLabel(this.browser, baseLabel) === label &&
          (!request.accessValid || request.accessValid())
        const operation = lease
          .attach(this.documentTools.dispatch(this.browser, label, request, abort, valid))
          .finally(lease.release)
        const response =
          request.action === 'exportDocument' || request.action === 'export'
            ? operation.then(receipt =>
                verifyDownloadedDocument(
                  receipt,
                  request.action === 'export' ? 'pdf' : request.options?.format,
                  valid,
                  abort
                )
              )
            : operation
        try {
          return await withTimeout(
            response,
            undefined,
            'Browser document operation timed out',
            abort
          )
        } catch (error) {
          if (!signal.aborted && deadline.aborted && fileActions.has(request.action))
            return downloadTimeout()
          throw error
        }
      }
      case 'history': {
        const actor = request.options?.actor
        const entries = await this.browser.searchHistory({
          text: String(request.options?.text ?? ''),
          endTimeMs: null,
          offset: 0,
          maxResults: clampNumber(request.options?.limit, 1, 100, 25),
          ...(actor === 'user' || actor === 'agent' || actor === 'unknown' ? { actor } : {}),
        })
        if (request.accessValid && !request.accessValid()) return siteDenied()
        return {
          ok: true,
          kind: 'browser.history',
          entries: this.browser.profile
            .readable(entries, entry => entry.url)
            .map(entry => ({
              url: publicPageUrl(entry.url),
              title: entry.title,
              actor: entry.actor ?? 'unknown',
              visitTimeMs: entry.visitTimeMs,
            })),
        }
      }
      case 'console':
        return this.browser.consoleEntries(label, request.options ?? {})
      case 'axProbe':
        return this.browser.has(label)
          ? accessibilityTree(
              this.browser.webContents(label),
              request.options ?? {},
              signal,
              clampNumber(request.timeoutMs, 100, 10_000, 5_000)
            )
          : staleTab()
      case 'newTab': {
        const owner = typeof baseLabel === 'string' ? baseLabel : baseLabel.owner
        const newLabel = 'browser-agent-' + randomBytes(12).toString('hex')
        const url = new URL(requiredString(request.url, 'url'))
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
          throw new Error('A web URL without credentials is required.')
        await this.open(owner, newLabel, request, signal)
        const id = this.browser.guestIdentity(newLabel)
        const record = id == null ? undefined : this.browser.tabs.byGuest(id)
        if (!record || (owner !== DEFAULT_LABEL && record.owner !== owner)) return staleTab()
        record.tab.openedInBackground = request.options?.background === true
        this.browser.tabs.setPurpose(
          record,
          request.options?.temporary === true ? 'temporary' : 'deliverable',
          request.browserSessionId
        )
        this.browser.publishTabState(newLabel)
        if (request.canRead && !request.canRead(newLabel))
          return siteDenied('The new tab redirected to a restricted site.')
        return { ok: true, ...describeTab(record, this.browser.activeLabel(record.owner)) }
      }
      case 'status':
        return { open: this.browser.has(label), label }
      case 'pageState':
        return this.browser.state(label)
      case 'open':
      case 'navigate':
        return this.open(baseLabel, label, request, signal)
      case 'reload': {
        const reloadTimeoutMs = clampNumber(
          request.timeoutMs,
          500,
          OPEN_TIMEOUT_MS,
          OPEN_TIMEOUT_MS
        )
        if (this.browser.isAgentControlPaused(label)) {
          return agentControlPausedResult(request.action)
        }
        if (routeLabel(this.browser, baseLabel) !== label) {
          return approvalTargetChangedResult(
            request.action,
            'Active browser tab changed before reload.'
          )
        }
        if (
          request.expectedGuestId != null &&
          typeof this.browser.guestIdentity === 'function' &&
          this.browser.guestIdentity(label) !== request.expectedGuestId
        ) {
          return approvalTargetChangedResult(
            request.action,
            'Active browser tab changed before reload.'
          )
        }
        if (typeof this.browser.reloadAndWait === 'function') {
          await this.browser.reloadAndWait(label, reloadTimeoutMs, signal)
        } else {
          this.browser.reload(label)
        }
        return { ok: true, action: 'reload', ...this.browser.state(label) }
      }
      case 'resize': {
        const size = viewportResizeSize(request.options ?? {})
        const viewport = await this.browser.requestViewportResize(label, size, signal)
        return { ok: true, kind: 'browser.viewport', mode: size ? 'fixed' : 'panel', ...viewport }
      }
      case 'close': {
        if (!riskApproved && request.options?.requireApproval === true) {
          const page = this.browser.approvalPage(label)
          const pending = browserApprovalRequired('close', 'Close this browser tab?', {
            ...(request.tabId ? { tabId: request.tabId } : {}),
            label,
          })
          if (page) attachPendingApprovalTarget(pending, { kind: 'page', page })
          return pending
        }
        await this.browser.requestClose(label)
        return { ok: true }
      }
      case 'closeTab': {
        if (!request.tabId) return staleTab()
        const page = this.browser.approvalPage(label)
        if (!page) return staleTab()
        const record = this.browser.tabs.byGuest(page.contentsId)
        if (
          !riskApproved &&
          (request.options?.requireApproval === true ||
            !record?.sessionId ||
            record.sessionId !== request.browserSessionId)
        ) {
          const pending = browserApprovalRequired('close', 'Close this browser tab?', {
            tabId: request.tabId,
          })
          attachPendingApprovalTarget(pending, { kind: 'page', page })
          return pending
        }
        await this.browser.requestClose(label, true)
        return { ok: true }
      }
      case 'back':
      case 'forward': {
        const back = request.action === 'back'
        const state = this.browser.state(label)
        if (!(back ? state.canGoBack : state.canGoForward)) {
          return {
            ok: false,
            error: { code: 'history_boundary', message: 'No history entry in that direction.' },
          }
        }
        await this.browser.navigateHistoryAndWait(label, request.action, request.timeoutMs, signal)
        return { ok: true, action: request.action }
      }
      case 'evaluate':
        return this.evaluateDiagnostic(
          label,
          requiredString(request.expression, 'expression'),
          request.timeoutMs,
          signal
        )
      case 'locate': {
        const template = await loadBrowserRuntimeScript('embedded_browser_action.js')
        const script = template.replace('__WEWORK_ACTION_INPUT__', () =>
          JSON.stringify({ action: 'locate', options: { locator: request.options?.locator } })
        )
        return this.evaluate(label, script, { awaitPromise: false }, request.timeoutMs, signal)
      }
      case 'inspect': {
        const inspectScript = (
          await loadBrowserRuntimeScript('embedded_browser_inspect.js')
        ).replace('__WEWORK_INSPECT_OPTIONS__', () => JSON.stringify(request.options ?? {}))
        if (
          request.expectedGuestId != null &&
          typeof this.browser.guestIdentity === 'function' &&
          this.browser.guestIdentity(label) !== request.expectedGuestId
        ) {
          return approvalTargetChangedResult(
            request.action,
            'Active browser tab changed before inspect.'
          )
        }
        const inspectResult = await this.evaluate(
          label,
          inspectScript,
          undefined,
          Math.min(request.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS, DEFAULT_EVAL_TIMEOUT_MS),
          signal
        )
        if (
          request.expectedGuestId != null &&
          typeof this.browser.guestIdentity === 'function' &&
          this.browser.guestIdentity(label) !== request.expectedGuestId
        ) {
          return approvalTargetChangedResult(
            request.action,
            'Active browser tab changed during inspect.'
          )
        }
        if (typeof baseLabel !== 'string' && routeLabel(this.browser, baseLabel) !== label)
          return staleTab()
        return inspectResult
      }
      case 'click':
        return this.runClickAction(
          baseLabel,
          label,
          request,
          signal,
          fullControlGrant,
          approvedTarget?.kind === 'dom' ? approvedTarget : undefined
        )
      case 'typeText':
      case 'fill':
      case 'hover':
      case 'focus':
      case 'select':
      case 'setChecked':
      case 'scroll':
      case 'scrollIntoView':
      case 'press':
        return this.runAction(
          baseLabel,
          label,
          request,
          signal,
          false,
          fullControlGrant,
          approvedTarget?.kind === 'dom' ? approvedTarget : undefined
        )
      case 'pointer': {
        const input = pointerInput(request.options ?? {})
        const page = this.browser.webContents(label)
        const inspect = (point: { x: number; y: number }) =>
          this.browser.inspectPointerTarget(label, point)
        const targets =
          approvedTarget?.kind === 'pointer'
            ? approvedTarget.targets
            : await pointerTargets(input, inspect)
        if (!riskApproved) {
          const start = input.points[0]
          const end = input.points.at(-1)!
          const pending = browserApprovalRequired(
            'pointer',
            `${input.kind} (${input.button}) at (${start.x}, ${start.y})${input.kind === 'drag' ? ' → (' + end.x + ', ' + end.y + ')' : ''}?`,
            { start, end, modifiers: input.modifiers, gesture: input.kind, button: input.button }
          )
          attachPendingApprovalTarget(pending, { kind: 'pointer', targets })
          return pending
        }
        const timeout = clampNumber(request.timeoutMs, 100, 10000, 10000)
        const deadline = performance.now() + timeout
        const lease = await this.acquireMutationLease(label, 'pointer', timeout, signal)
        if (!lease.ok) return lease.response
        try {
          const failure = await this.checkMutationDispatchState(
            baseLabel,
            label,
            'pointer',
            signal,
            fullControlGrant,
            timeout,
            undefined,
            targets[0].contentsId
          )
          if (failure) return failure
          const guard = () => {
            if (performance.now() >= deadline) throw new Error('Pointer operation timed out')
            this.assertApprovedDispatch(baseLabel, label, signal, targets[0].contentsId)
            if (request.accessValid && !request.accessValid())
              throw Object.assign(new Error('Pointer permission changed.'), {
                code: 'approval_target_changed',
              })
            if (!this.approvalPageMatches(label, targets[0]))
              throw Object.assign(new Error('The pointer document changed.'), {
                code: 'approval_target_changed',
              })
          }
          if (input.kind !== 'move') this.browser.markInteraction?.(label)
          return await withTimeout(
            lease.attach(
              dispatchPointer(
                page,
                input,
                targets,
                inspect,
                guard,
                p => {
                  this.browser.showAgentCursor(label, p.x, p.y)
                },
                signal,
                deadline
              )
            ),
            Math.max(1, deadline - performance.now()),
            'Pointer operation timed out',
            signal
          )
        } catch (error) {
          if ((error as { code?: string }).code === 'approval_target_changed')
            return approvalTargetChangedResult('pointer', errorMessage(error))
          if ((error as { code?: string }).code === 'user_control')
            return agentControlPausedResult('pointer')
          throw error
        } finally {
          lease.release()
        }
      }
      case 'nativeClick': {
        const x = requiredCoordinate(request.x, 'x')
        const y = requiredCoordinate(request.y, 'y')
        const timeoutMs = Math.min(
          request.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
          DEFAULT_EVAL_TIMEOUT_MS
        )
        if (!this.browser.has(label)) throw new Error(`Embedded browser is unavailable: ${label}`)
        if (!riskApproved) {
          const clickTarget = await withTimeout(
            this.browser.inspectNativeClickTarget(label, x, y),
            timeoutMs,
            'Timed out inspecting embedded browser native click target',
            signal
          )
          const pending = browserApprovalRequired(
            request.action,
            `Click browser position (${x}, ${y})?`,
            {
              x,
              y,
            }
          )
          attachPendingApprovalTarget(pending, { kind: 'nativeClick', target: clickTarget })
          return pending
        }
        try {
          if (!fullControlGrant && approvedTarget?.kind !== 'nativeClick') {
            return approvalTargetChangedResult(
              request.action,
              'The approved click target could not be verified.'
            )
          }
          const actionDeadline = performance.now() + timeoutMs
          const preCheck = await this.checkMutationDispatchState(
            baseLabel,
            label,
            request.action,
            signal,
            fullControlGrant,
            timeoutMs,
            'Browser control settings changed before click.',
            request.expectedGuestId
          )
          if (preCheck) return preCheck
          const lease = await this.acquireMutationLease(
            label,
            request.action,
            Math.max(1, Math.ceil(actionDeadline - performance.now())),
            signal
          )
          if (!lease.ok) return lease.response
          try {
            const postCheck = await this.checkMutationDispatchState(
              baseLabel,
              label,
              request.action,
              signal,
              fullControlGrant,
              Math.ceil(actionDeadline - performance.now()),
              'Browser control settings changed before click.',
              request.expectedGuestId
            )
            if (postCheck) return postCheck
            const remainingTimeoutMs = Math.ceil(actionDeadline - performance.now())
            if (remainingTimeoutMs <= 0) {
              throw new Error('Timed out waiting for embedded browser native click')
            }
            const clickOperation = lease.attach(
              this.browser.clickAt(
                label,
                x,
                y,
                approvedTarget?.kind === 'nativeClick' ? approvedTarget.target : undefined,
                () => {
                  if (performance.now() >= actionDeadline) {
                    throw new Error('Timed out waiting for embedded browser native click')
                  }
                  this.assertApprovedDispatch(baseLabel, label, signal, request.expectedGuestId)
                  if (request.accessValid && !request.accessValid())
                    throw Object.assign(new Error('Website access changed.'), {
                      code: 'approval_target_changed',
                    })
                }
              )
            )
            await withTimeout(
              clickOperation,
              remainingTimeoutMs,
              'Timed out waiting for embedded browser native click',
              signal
            )
          } finally {
            lease.release()
          }
        } catch (error) {
          if ((error as { code?: unknown })?.code === 'user_control')
            return agentControlPausedResult(request.action)
          if ((error as { code?: unknown })?.code === 'approval_target_changed')
            return approvalTargetChangedResult(request.action, errorMessage(error))
          throw error
        }
        return {
          ok: true,
          kind: 'browser.action',
          action: 'click',
          backend: 'electron-send-input-event',
          executionKind: 'trusted-event',
          synthetic: false,
        }
      }
      case 'waitFor':
        return this.waitForCondition(label, request, signal)
      case 'batch':
        return this.runBatch(baseLabel, label, request, signal)
      case 'uploadFile':
        return this.uploadFile(
          baseLabel,
          label,
          request,
          signal,
          riskApproved,
          approvedTarget?.kind === 'uploadFile' ? approvedTarget.target : undefined,
          fullControlGrant
        )
      case 'clearData':
        return this.clearData(label, request, riskApproved)
      case 'screenshot':
        if (
          !embeddedBrowserScreenshotAvailable() &&
          !request.options?.fullPage &&
          !request.options?.clip
        ) {
          throw new Error('Embedded browser screenshots are currently supported on macOS only')
        }
        return this.screenshot(label, request.options)
      case 'nativeInputProbe':
        return nativeInputProbe(request)
      case 'capabilities':
        return browserCapabilities()
      default:
        throw new Error(`Unknown embedded browser bridge action: ${request.action}`)
    }
  }

  private async open(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; error?: unknown }> {
    const url = requiredString(request.url, 'url')
    const timeoutMs = request.timeoutMs ?? OPEN_TIMEOUT_MS
    const openDeadline = performance.now() + timeoutMs
    const background =
      request.options?.background === true ||
      (typeof baseLabel !== 'string' &&
        this.browser.tabs.get(baseLabel.owner, baseLabel.tabId)?.tab.openedInBackground === true)
    let resolvedLabel = label
    if (this.browser.has(label)) {
      // The renderer owns panel selection, including transitions still in progress.
      if (!background) this.browser.requestPanel(label, true)
    } else {
      if (typeof baseLabel !== 'string') throw new Error('The requested browser tab was closed.')
      const isTargetClosed = this.browser.requestOpen({
        id: `agent-open-${Date.now()}-${randomBytes(6).toString('hex')}`,
        url,
        baseLabel,
        source: 'agent',
        disposition: request.action === 'newTab' ? 'new-tab' : 'current-tab',
        expiresAt: Date.now() + timeoutMs,
        ...(background && { background: true }),
        targetLabel: label,
        parentLabel: null,
        browserSessionId: request.browserSessionId ?? null,
      })
      await waitFor(
        () => {
          if (isTargetClosed())
            throw new Error('The workbench closed before the browser tab opened.')
          if (request.action === 'newTab') return this.browser.has(resolvedLabel)
          const activeLabel = routeLabel(this.browser, baseLabel)
          if (this.browser.has(activeLabel)) {
            resolvedLabel = activeLabel
            return true
          }
          return this.browser.has(resolvedLabel)
        },
        Math.max(1, Math.ceil(openDeadline - performance.now())),
        signal
      )
    }
    if (signal?.aborted) throw new Error('Browser operation cancelled')
    if (Math.ceil(openDeadline - performance.now()) <= 0) {
      throw new Error('Timed out waiting for embedded browser navigation')
    }
    const state = this.browser.state(resolvedLabel)
    const navController = new AbortController()
    let waitNavigationToken: number | undefined
    let waitNavigationGuestId: number | undefined
    const onExternalAbort = () => {
      navController.abort()
      if (waitNavigationToken !== undefined) {
        this.browser.stopNavigation?.(resolvedLabel, waitNavigationToken, waitNavigationGuestId)
      }
    }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      if (
        request.canRead &&
        !request.canRead(resolvedLabel) &&
        state.url !== url &&
        request.action === 'newTab'
      )
        throw new Error('New tab changed before navigation.')
      if (state.url !== url) {
        const navigateRemaining = Math.max(1, Math.ceil(openDeadline - performance.now()))
        await withTimeout(
          this.browser.navigate(resolvedLabel, url, {
            signal: navController.signal,
            deadlineEpochMs: openDeadline,
            actor: 'agent',
          }),
          navigateRemaining,
          'Timed out waiting for embedded browser navigation',
          navController.signal
        )
      }
      const waitRemaining = Math.ceil(openDeadline - performance.now())
      if (waitRemaining <= 0) {
        throw new Error('Timed out waiting for embedded browser navigation')
      }
      waitNavigationToken = this.browser.navigationToken?.(resolvedLabel) ?? undefined
      waitNavigationGuestId = this.browser.guestIdentity?.(resolvedLabel) ?? undefined
      await withTimeout(
        this.browser.waitForNavigation(resolvedLabel, waitRemaining, navController.signal),
        waitRemaining,
        'Timed out waiting for embedded browser navigation',
        navController.signal
      )
    } catch (error) {
      if (signal?.aborted || errorMessage(error).startsWith('Timed out')) {
        navController.abort()
        if (waitNavigationToken !== undefined) {
          this.browser.stopNavigation?.(resolvedLabel, waitNavigationToken, waitNavigationGuestId)
        }
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
    }
    if (typeof request.onResolvedTarget === 'function') {
      request.onResolvedTarget({
        label: resolvedLabel,
        guestId: waitNavigationGuestId ?? this.browser.guestIdentity?.(resolvedLabel) ?? null,
      })
    }
    if (request.action !== 'newTab' && request.canRead && !request.canRead(resolvedLabel)) {
      return siteDenied('The page redirected to a restricted site.')
    }
    return { ok: true }
  }

  private readFullControlEnabled(
    signal: AbortSignal,
    timeoutMs?: number,
    deadline?: number
  ): Promise<boolean> {
    if (signal.aborted) return Promise.reject(new Error('Browser operation cancelled'))
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
        ? Math.min(Math.ceil(timeoutMs), DEFAULT_EVAL_TIMEOUT_MS)
        : DEFAULT_EVAL_TIMEOUT_MS
    if (effectiveTimeoutMs <= 0) {
      return Promise.reject(new Error('Timed out reading browser control settings'))
    }
    // Let the batch or step timer classify its deadline without racing a second timer.
    const settingsTimeoutMs =
      deadline !== undefined && deadline - performance.now() <= effectiveTimeoutMs
        ? undefined
        : effectiveTimeoutMs
    return withTimeout(
      this.fullControlEnabled(),
      settingsTimeoutMs,
      'Timed out reading browser control settings',
      signal
    )
  }

  private async checkMutationDispatchState(
    baseLabel: BrowserRoute,
    label: string,
    action: string,
    signal: AbortSignal,
    fullControlGrant: boolean,
    timeoutMs?: number,
    revokedMessage = 'Browser control settings changed before execution.',
    expectedGuestId?: number
  ): Promise<Record<string, unknown> | null> {
    if (fullControlGrant && !(await this.readFullControlEnabled(signal, timeoutMs))) {
      return approvalTargetChangedResult(action, revokedMessage)
    }
    if (signal.aborted) throw new Error('Browser operation cancelled')
    if (this.browser.isAgentControlPaused(label)) return agentControlPausedResult(action)
    if (routeLabel(this.browser, baseLabel) !== label) {
      return approvalTargetChangedResult(action, 'Active browser tab changed before execution.')
    }
    if (
      expectedGuestId != null &&
      typeof this.browser.guestIdentity === 'function' &&
      this.browser.guestIdentity(label) !== expectedGuestId
    ) {
      return approvalTargetChangedResult(action, 'Active browser tab changed before execution.')
    }
    return null
  }

  private mutationLeaseKey(label: string): string {
    const guestId = this.browser.guestIdentity?.(label)
    return guestId != null ? `guest:${guestId}` : `label:${label}`
  }

  private acquireMutationLease(
    label: string,
    action: string,
    timeoutMs: number,
    signal: AbortSignal
  ) {
    return this.mutationLeases.acquire(
      this.mutationLeaseKey(label),
      action,
      timeoutMs,
      signal,
      withTimeout
    )
  }

  private async evaluate(
    label: string,
    expression: string,
    options?: BrowserScriptEvaluationOptions,
    timeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
    signal?: AbortSignal,
    timeoutMessage = 'Timed out waiting for embedded browser evaluation',
    attachOperation?: <T>(operation: Promise<T>) => Promise<T>
  ): Promise<unknown> {
    if (signal?.aborted) throw new Error('Browser operation cancelled')
    const effectiveTimeoutMs = Math.ceil(timeoutMs)
    if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
      throw new Error(timeoutMessage)
    }
    const operation = this.browser.evaluate(label, expression, {
      ...options,
      timeoutMs: effectiveTimeoutMs,
      ...(signal ? { signal } : {}),
    })
    if (attachOperation) {
      attachOperation(operation)
    } else {
      // Prevent late CDP rejections after a timeout race from surfacing unhandled.
      void operation.catch(() => undefined)
    }
    try {
      return await withTimeout(operation, effectiveTimeoutMs, timeoutMessage, signal)
    } catch (error) {
      if (options?.captureDomApproval) {
        // A timed-out native evaluation may still return a retained DOM handle.
        void operation.then(
          value => {
            if (value && typeof value === 'object')
              takeDomApprovalTarget(value as Record<string, unknown>)?.release()
          },
          () => undefined
        )
      }
      throw error
    }
  }

  private evaluateReadOnly(
    label: string,
    expression: string,
    timeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.evaluate(label, `(${expression})`, { readOnly: true }, timeoutMs, signal)
  }

  private async evaluateDiagnostic(
    label: string,
    expression: string,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<unknown> {
    try {
      return {
        ok: true,
        value: await this.evaluateReadOnly(
          label,
          expression,
          Math.min(timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS, DEFAULT_EVAL_TIMEOUT_MS),
          signal
        ),
      }
    } catch (error) {
      if (error instanceof BrowserExpressionError && error.kind === 'read_only_rejected') {
        return readOnlyExpressionRejectedResult()
      }
      throw error
    }
  }

  private withBrowserSession<T>(label: string, operation: () => Promise<T>): Promise<T> {
    if (typeof this.browser.withDebuggerSession === 'function') {
      return this.browser.withDebuggerSession(label, operation)
    }
    return operation()
  }

  private runBatch(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    return runEmbeddedBrowserBatch(
      {
        has: targetLabel => this.browser.has(targetLabel),
        activeLabel: () => routeLabel(this.browser, baseLabel),
        guestIdentity: targetLabel => this.browser.guestIdentity?.(targetLabel) ?? null,
        isAgentControlPaused: targetLabel => this.browser.isAgentControlPaused(targetLabel),
        withBrowserSession: (targetLabel, operation) =>
          this.withBrowserSession(targetLabel, operation),
        dispatchWithApproval: (_targetBase, targetLabel, stepRequest, stepSignal, deadline) => {
          const request = stepRequest as BrowserBridgeRequest
          this.browser.emitAgentStepStarted(targetLabel, {
            action: request.action,
            target: actionTarget(request),
          })
          return this.dispatchWithApproval(baseLabel, targetLabel, request, stepSignal, deadline)
        },
        waitForSettle: (targetLabel, timeoutMs, quietMs, stepSignal) =>
          this.waitForBatchSettle(targetLabel, timeoutMs, quietMs, stepSignal),
        dispatchInspect: (
          _targetBase,
          targetLabel,
          options,
          timeoutMs,
          stepSignal,
          expectedGuestId
        ) =>
          this.dispatchWithApproval(
            baseLabel,
            targetLabel,
            {
              action: 'inspect',
              options,
              timeoutMs,
              ...(expectedGuestId != null ? { expectedGuestId } : {}),
            },
            stepSignal
          ),
        isMutatingAction,
        approvalTargetChangedResult,
        agentControlPausedResult,
      },
      typeof baseLabel === 'string' ? baseLabel : baseLabel.owner,
      label,
      request as Parameters<typeof runEmbeddedBrowserBatch>[3],
      signal
    )
  }

  private async runClickAction(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    fullControlGrant: boolean,
    approvedTarget?: ApprovedDomAction
  ): Promise<unknown> {
    return this.withBrowserSession(label, async () => {
      const clickDeadline = performance.now() + (request.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS)
      const remaining = () => Math.ceil(clickDeadline - performance.now())
      const preview = await this.runAction(
        baseLabel,
        label,
        request,
        signal,
        true,
        false,
        approvedTarget
      )
      const point = actionCursorPoint(request, preview)
      if (!point) return preview
      const cursorTimeoutMs = Math.min(request.cursorTimeoutMs ?? Infinity, remaining())
      if (cursorTimeoutMs <= 0) {
        throw new Error('Timed out waiting for embedded browser agent cursor arrival')
      }
      const moveSequence = this.browser.showAgentCursor(label, point.x, point.y)
      const arrived = await withTimeout(
        this.browser.waitForAgentCursorArrival(label, moveSequence, cursorTimeoutMs),
        cursorTimeoutMs,
        'Timed out waiting for embedded browser agent cursor arrival',
        signal
      )
      if (!arrived) throw new Error('Timed out waiting for embedded browser agent cursor arrival')
      if (this.browser.isAgentControlPaused(label)) return agentControlPausedResult(request.action)
      const timeoutMs = remaining()
      if (timeoutMs <= 0) throw new Error('Timed out waiting for embedded browser evaluation')
      return this.runAction(
        baseLabel,
        label,
        {
          ...request,
          timeoutMs,
          ...(request.options?.locator
            ? {
                options: {
                  ...request.options,
                  locatorIdentity: (preview as { target?: { locatorIdentity?: string } }).target
                    ?.locatorIdentity,
                },
              }
            : {}),
        },
        signal,
        false,
        fullControlGrant,
        approvedTarget
      )
    })
  }

  private async runAction(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    previewOnly = false,
    fullControlGrant = false,
    approvedTarget?: ApprovedDomAction
  ): Promise<unknown> {
    const timeoutMs = Math.min(
      request.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
      DEFAULT_EVAL_TIMEOUT_MS
    )
    const actionDeadline = performance.now() + timeoutMs
    const scriptTemplate = await loadBrowserRuntimeScript('embedded_browser_action.js')
    const preCheck = await this.checkMutationDispatchState(
      baseLabel,
      label,
      request.action,
      signal,
      fullControlGrant,
      timeoutMs,
      undefined,
      request.expectedGuestId
    )
    if (preCheck) return preCheck
    const leaseBudgetMs = Math.ceil(actionDeadline - performance.now())
    if (!previewOnly && leaseBudgetMs <= 0) {
      throw new Error('Timed out waiting for embedded browser evaluation')
    }
    const lease = previewOnly
      ? null
      : await this.acquireMutationLease(label, request.action, leaseBudgetMs, signal)
    if (lease && !lease.ok) return lease.response
    try {
      if (lease) {
        const postCheck = await this.checkMutationDispatchState(
          baseLabel,
          label,
          request.action,
          signal,
          fullControlGrant,
          Math.ceil(actionDeadline - performance.now()),
          undefined,
          request.expectedGuestId
        )
        if (postCheck) return postCheck
      }
      const remainingTimeoutMs = Math.ceil(actionDeadline - performance.now())
      if (remainingTimeoutMs <= 0) {
        throw new Error('Timed out waiting for embedded browser evaluation')
      }
      if (approvedTarget && !this.approvalPageMatches(label, approvedTarget.page)) {
        return approvalTargetChangedResult(
          request.action,
          'The approved browser document changed before execution.'
        )
      }
      if (request.accessValid && !request.accessValid()) return siteDenied()
      const captureDomApproval = request.options?.riskApproved !== true
      const input = {
        action: request.action === 'typeText' ? 'type' : request.action,
        selector: request.selector ?? null,
        role: request.role ?? null,
        name: request.name ?? null,
        exact: request.exact === true,
        text: request.text ?? null,
        key: request.key ?? null,
        x: request.x ?? null,
        y: request.y ?? null,
        inspectId: request.inspectId ?? null,
        index: request.index ?? null,
        ref: request.ref ?? null,
        options: request.options ?? null,
        previewOnly,
        captureDomApproval,
        ...(!previewOnly ? { deadlineEpochMs: Date.now() + remainingTimeoutMs } : {}),
      }
      const execute = (budgetMs = remainingTimeoutMs, onDispatched?: () => void) => {
        const actionBudget = Math.min(budgetMs, Math.ceil(actionDeadline - performance.now()))
        if (actionBudget <= 0) throw new Error('Timed out waiting for embedded browser evaluation')
        if (!previewOnly) input.deadlineEpochMs = Date.now() + actionBudget
        const script = scriptTemplate.replace('__WEWORK_ACTION_INPUT__', () =>
          JSON.stringify(input)
        )
        if (!previewOnly && ['click', 'press', 'select', 'setChecked'].includes(request.action))
          this.browser.markInteraction?.(label)
        onDispatched?.()
        return this.evaluate(
          label,
          script,
          // This script returns synchronously. A Promise callback can be destroyed by
          // the navigation that the action itself dispatched.
          {
            awaitPromise: false,
            captureDomApproval,
            approvedDomTarget: approvedTarget?.target,
            ...(approvedTarget
              ? {
                  beforeApprovedReplay: () => {
                    this.assertApprovedDispatch(baseLabel, label, signal, request.expectedGuestId)
                    if (!this.approvalPageMatches(label, approvedTarget.page)) {
                      throw Object.assign(
                        new Error('The approved browser document changed before execution.'),
                        { code: 'approval_target_changed' }
                      )
                    }
                  },
                }
              : {}),
          },
          actionBudget,
          signal,
          undefined,
          lease?.attach
        )
      }
      const result =
        lease && request.action === 'click' && request.options?.expect
          ? await lease.attach(
              browserTrigger(this.browser, label, request.options, execute, signal, () => {
                if (request.accessValid && !request.accessValid())
                  throw Object.assign(new Error('Website access changed.'), {
                    code: 'approval_target_changed',
                  })
                this.assertApprovedDispatch(baseLabel, label, signal, request.expectedGuestId)
              })
            )
          : await execute()
      if (!previewOnly && request.action !== 'click') {
        const point = actionCursorPoint(request, result)
        if (point) {
          this.browser.showAgentCursor(label, point.x, point.y)
        }
      }
      return result
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'user_control') {
        return agentControlPausedResult(request.action)
      }
      if ((error as { code?: unknown })?.code === 'approval_target_changed') {
        return approvalTargetChangedResult(request.action, errorMessage(error))
      }
      console.warn('[embedded-browser-action]', {
        label,
        action: request.action,
        previewOnly,
        error: errorMessage(error),
      })
      throw error
    } finally {
      lease?.release()
    }
  }

  private async waitForBatchSettle(
    label: string,
    timeoutMs: number,
    quietMs: number,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.browser.has(label) || timeoutMs <= 0 || signal.aborted) return
    const deadline = performance.now() + timeoutMs
    if (this.browser.state(label).isLoading) {
      const navBudget = Math.max(1, Math.ceil(deadline - performance.now()))
      try {
        await withTimeout(
          this.browser.waitForNavigation(label, navBudget, signal),
          navBudget,
          'Timed out waiting for embedded browser navigation settle',
          signal
        )
      } catch (error) {
        if (signal.aborted) throw error
      }
    }
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0 || signal.aborted) return
    await this.waitForConditionLoop(
      label,
      {
        action: 'waitFor',
        timeoutMs: remaining,
        options: {
          waitUntil: 'pageStable',
          quietMs,
          pollMs: 40,
          sinceLastAction: true,
        },
      },
      signal
    )
  }

  private async waitForCondition(
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal
  ): Promise<unknown> {
    return this.withBrowserSession(label, () => this.waitForConditionLoop(label, request, signal))
  }

  private async waitForConditionLoop(
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal
  ): Promise<unknown> {
    const timeoutMs = request.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS
    const pollMs = clampNumber(request.options?.pollMs, 25, 1000, 50)
    const rawCondition = request.options?.condition
    const condition =
      rawCondition && typeof rawCondition === 'object' && !Array.isArray(rawCondition)
        ? { ...(rawCondition as Record<string, unknown>) }
        : {}
    const expression = condition.expression || request.expression
    if (expression && typeof expression !== 'string') return readOnlyExpressionRejectedResult()
    delete condition.expression
    delete condition.expressionMatched
    const options = { ...request.options, condition }
    const startedAt = performance.now()
    const deadline = startedAt + timeoutMs
    const waitId = `electron-wait-${randomBytes(8).toString('hex')}`
    const script = await loadBrowserRuntimeScript('embedded_browser_wait.js')
    const input = {
      waitId,
      selector: request.selector ?? null,
      text: request.text ?? null,
      url: request.url ?? null,
      timeoutMs,
      options,
    }
    let waitState: Record<string, unknown> | undefined
    const remaining = () => Math.max(0, deadline - performance.now())
    const pause = () =>
      delay(Math.min(pollMs, remaining()), undefined, { signal }).catch(error => {
        if (signal.aborted) throw new Error('Browser operation cancelled')
        throw error
      })
    const probe = async (serializedInput: string, readOnly = false) => {
      if (signal.aborted) throw new Error('Browser operation cancelled')
      const budget = remaining()
      if (!budget) throw new Error(WAIT_DEADLINE_MESSAGE)
      try {
        const result = await this.evaluate(
          label,
          script.replace('__WEWORK_WAIT_INPUT__', () => serializedInput),
          readOnly ? { readOnly: true } : undefined,
          budget,
          signal,
          WAIT_DEADLINE_MESSAGE
        )
        if (signal.aborted) throw new Error('Browser operation cancelled')
        if (!remaining()) throw new Error(WAIT_DEADLINE_MESSAGE)
        return result
      } catch (error) {
        if (signal.aborted) throw error
        if (!remaining()) throw new Error(WAIT_DEADLINE_MESSAGE, { cause: error })
        throw error
      }
    }
    let lastResult: Record<string, unknown> = {
      ok: false,
      kind: 'browser.wait',
      backend: 'electron-webcontentsview-js',
      reason: 'not_started',
    }
    while (remaining()) {
      if (signal.aborted) throw new Error('Browser operation cancelled')
      if (!this.browser.has(label)) {
        waitState = undefined
        await pause()
        continue
      }
      if (request.canRead && !request.canRead()) return siteDenied()
      let result: unknown
      let readOnly = false
      try {
        if (typeof expression === 'string' && expression) {
          if (!waitState) {
            const prepared = await probe(JSON.stringify({ ...input, probeMode: 'prepare' }))
            if (!prepared || typeof prepared !== 'object' || Array.isArray(prepared)) {
              throw new Error('Embedded browser wait preparation failed')
            }
            waitState = prepared as Record<string, unknown>
          }
          // Keep the expression and structured checks in one synchronous Chromium
          // evaluation. Initialization is trusted code and never receives the expression.
          readOnly = true
          const guardedInput = JSON.stringify({ ...input, probeMode: 'guarded', waitState })
          result = await probe(
            `${guardedInput.slice(0, -1)},"evaluateExpression":() => (${expression})}`,
            true
          )
        } else {
          result = await probe(JSON.stringify(input))
        }
      } catch (error) {
        if (signal.aborted) throw error
        if (errorMessage(error) === WAIT_DEADLINE_MESSAGE) break
        if (isRetryableWaitError(error, label)) {
          waitState = undefined
        } else if (readOnly && error instanceof BrowserExpressionError) {
          if (error.kind === 'read_only_rejected') return readOnlyExpressionRejectedResult()
          lastResult = { ...lastResult, ok: false, reason: 'expression_not_met' }
        } else throw error
        await pause()
        continue
      }
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        lastResult = result as Record<string, unknown>
      }
      if (lastResult.ok === true) return lastResult
      if (lastResult.reason === 'observation_unavailable') waitState = undefined
      await pause()
    }
    return {
      ...lastResult,
      ok: false,
      reason: 'timeout',
      elapsedMs: performance.now() - startedAt,
      error: {
        code: 'wait_timeout',
        message: 'Timed out waiting for embedded browser condition.',
        recoverable: true,
        suggestedNextAction: 'inspect',
      },
    }
  }

  private async uploadFile(
    baseLabel: BrowserRoute,
    label: string,
    request: BrowserBridgeRequest,
    signal: AbortSignal,
    riskApproved: boolean,
    approvedUploadTarget?: ApprovedUploadTarget | null,
    fullControlGrant = false
  ): Promise<Record<string, unknown>> {
    const paths = request.paths ?? [requiredString(request.path, 'path')]
    if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string'))
      throw new Error('Provide at least one local file.')
    const files: ApprovedUploadFile[] = []
    for (const path of paths) {
      if (!isAbsolute(path)) {
        throw new Error(`Embedded browser upload requires an absolute local file path: ${path}`)
      }
      const resolvedPath = await realpath(path).catch(() => null)
      const fileStat = resolvedPath
        ? await stat(resolvedPath, { bigint: true }).catch(() => null)
        : null
      if (!resolvedPath || !fileStat?.isFile()) {
        throw new Error(`Embedded browser upload file does not exist or is not a file: ${path}`)
      }
      files.push({
        realPath: resolvedPath,
        fileIdentity: uploadFileIdentity(fileStat),
        size: fileStat.size,
      })
    }
    if (request.ref || request.inspectId !== undefined || request.index !== undefined) {
      throw new Error(
        'Embedded browser upload targets file inputs by CSS selector only; omit the target to use the first file input on the page.'
      )
    }
    const selector = request.selector?.trim() || null
    if (!this.browser.has(label)) throw new Error(`Embedded browser is unavailable: ${label}`)
    if (!riskApproved) {
      const domTarget = await this.browser.inspectUploadTarget(label, selector)
      const url = domTarget.url
      if (!domTarget.multiple && files.length > 1)
        return {
          ok: false,
          error: {
            code: 'multiple_files_not_supported',
            message: 'Choose one file for this input.',
          },
        }
      const resolvedPath = files.map(file => file.realPath).join(', ')
      const pending = browserApprovalRequired(
        request.action,
        `Allow this page to access the local file ${resolvedPath}?`,
        { path: resolvedPath, selector: domTarget.selector, url: url || null }
      )
      attachPendingApprovalTarget(pending, {
        kind: 'uploadFile',
        target: {
          files,
          domTarget,
        },
      })
      return pending
    }
    if (signal.aborted) throw new Error('Browser operation cancelled')
    if (this.browser.isAgentControlPaused(label)) return agentControlPausedResult(request.action)
    if (!fullControlGrant && !approvedUploadTarget) {
      return approvalTargetChangedResult(
        request.action,
        'The approved upload target could not be verified.'
      )
    }
    if (approvedUploadTarget) {
      if (
        files.length !== approvedUploadTarget.files.length ||
        files.some(
          (file, i) =>
            file.realPath !== approvedUploadTarget.files[i].realPath ||
            file.fileIdentity !== approvedUploadTarget.files[i].fileIdentity
        )
      ) {
        return approvalTargetChangedResult(
          request.action,
          'Browser upload target or local file changed before approval completed.'
        )
      }
    }
    const snapshots: ApprovedUploadSnapshot[] = []
    let dispatched = false
    try {
      const result = approvedUploadTarget
        ? await this.browser.uploadFiles(
            label,
            selector,
            approvedUploadTarget.files.map(file => file.realPath),
            approvedUploadTarget.domTarget,
            async () => {
              this.assertApprovedDispatch(baseLabel, label, signal)
              for (const file of approvedUploadTarget.files) {
                snapshots.push(await this.browser.stageApprovedUpload(file, signal))
                this.assertApprovedDispatch(baseLabel, label, signal, request.expectedGuestId)
              }
              return snapshots.map(snapshot => snapshot.path)
            },
            () => {
              this.assertApprovedDispatch(baseLabel, label, signal)
              if (request.accessValid && !request.accessValid())
                throw Object.assign(new Error('Upload permission changed.'), {
                  code: 'approval_target_changed',
                })
              // The command may reach Chromium even if its response is lost.
              // Keep the private file until the browser manager stops once dispatched.
              dispatched = true
            }
          )
        : await this.browser.uploadFiles(label, selector, paths, undefined, async () => {
            if (
              fullControlGrant &&
              !request.siteUploadAllowed &&
              !(await this.readFullControlEnabled(signal, request.timeoutMs))
            ) {
              throw Object.assign(new Error('Browser control settings changed before upload.'), {
                code: 'approval_target_changed',
              })
            }
            if (request.accessValid && !request.accessValid())
              throw Object.assign(new Error('Upload permission changed.'), {
                code: 'approval_target_changed',
              })
            this.assertApprovedDispatch(baseLabel, label, signal, request.expectedGuestId)
          })
      return {
        ok: true,
        kind: 'browser.action',
        action: 'uploadFile',
        backend: 'electron-cdp-setFileInputFiles',
        selector: result.selector,
        fileCount: files.length,
      }
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'user_control') {
        return agentControlPausedResult(request.action)
      }
      if ((error as { code?: unknown })?.code === 'approval_target_changed') {
        return approvalTargetChangedResult(request.action, errorMessage(error))
      }
      if ((error as { code?: unknown })?.code === 'upload_snapshot_unavailable') {
        return {
          ok: false,
          kind: 'browser.action',
          action: request.action,
          error: {
            code: 'upload_snapshot_unavailable',
            message: errorMessage(error),
            recoverable: true,
          },
        }
      }
      throw error
    } finally {
      if (!dispatched)
        for (const snapshot of snapshots) {
          await snapshot
            .discard()
            .catch(() =>
              console.warn(
                '[embedded-browser-upload] Failed to remove an unused approved upload snapshot.'
              )
            )
        }
    }
  }

  private assertApprovedDispatch(
    baseLabel: BrowserRoute,
    label: string,
    signal: AbortSignal,
    expectedGuestId?: number
  ): void {
    if (signal.aborted) throw new Error('Browser operation cancelled')
    if (this.browser.isAgentControlPaused(label)) {
      throw Object.assign(new Error('User is controlling the embedded browser.'), {
        code: 'user_control',
      })
    }
    if (routeLabel(this.browser, baseLabel) !== label) {
      throw Object.assign(new Error('Active browser tab changed before execution.'), {
        code: 'approval_target_changed',
      })
    }
    if (
      expectedGuestId != null &&
      typeof this.browser.guestIdentity === 'function' &&
      this.browser.guestIdentity(label) !== expectedGuestId
    ) {
      throw Object.assign(new Error('Active browser tab changed before execution.'), {
        code: 'approval_target_changed',
      })
    }
  }

  private async clearData(
    label: string,
    request: BrowserBridgeRequest,
    riskApproved: boolean
  ): Promise<Record<string, unknown>> {
    const rawKinds = request.kinds === undefined ? request.options?.kinds : request.kinds
    if (
      rawKinds !== undefined &&
      (!Array.isArray(rawKinds) ||
        !rawKinds.length ||
        rawKinds.some(kind => typeof kind !== 'string'))
    ) {
      throw new Error('Choose one or more browser data categories.')
    }
    const kinds = rawKinds
      ?.map(kind => String(kind).trim().toLowerCase())
      .filter(kind => EMBEDDED_BROWSER_DATA_KINDS.includes(kind as EmbeddedBrowserDataKind))
    if (rawKinds && kinds?.length !== rawKinds.length) {
      throw new Error(
        `Embedded browser clearData kinds must be a subset of: ${EMBEDDED_BROWSER_DATA_KINDS.join(', ')}`
      )
    }
    const requestedKinds = kinds ?? [...DEFAULT_CLEAR_DATA_KINDS]
    const range = request.options?.range === undefined ? 'all' : request.options.range
    validateDataRange(range, requestedKinds)
    if (!riskApproved) {
      if (!this.browser.has(label)) throw new Error(`Embedded browser is unavailable: ${label}`)
      return browserApprovalRequired(
        request.action,
        `Clear browser data: ${requestedKinds.join(', ')}?`,
        { kinds: requestedKinds, range }
      )
    }
    if (range === 'all') await this.browser.clearData(requestedKinds)
    else await this.browser.clearData(requestedKinds, range)
    return {
      ok: true,
      kind: 'browser.action',
      action: 'clearData',
      cleared: requestedKinds,
      ...(range !== 'all' && { range }),
    }
  }

  private async screenshot(
    label: string,
    options: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const screenshotId = `electron-screenshot-${randomBytes(8).toString('hex')}`
    if (options.clip && options.fullPage) throw new Error('Choose either fullPage or clip.')
    const initialPage = this.browser.approvalPage(label)
    const capture =
      options.fullPage || options.clip
        ? await captureDocument(
            this.browser.webContents(label),
            options.clip as CaptureRect | undefined
          )
        : null
    const dataUrl = capture?.dataUrl ?? (await this.browser.capture(label))
    if (initialPage && !this.approvalPageMatches(label, initialPage)) return staleTab()
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
    const path = join(tmpdir(), 'wework-embedded-browser', `${screenshotId}.png`)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx' })
    const dimensions = pngDimensions(bytes)
    const page = await this.evaluate(
      label,
      `({
        url: location.href,
        title: document.title || '',
        readyState: document.readyState,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1,
          scrollX: window.scrollX,
          scrollY: window.scrollY
        }
      })`
    )
    return {
      ok: true,
      kind: 'browser.screenshot',
      schemaVersion: 1,
      screenshotId,
      backend: capture ? 'chromium' : 'electron-capture-page',
      format: 'png',
      scope: options.fullPage ? 'fullPage' : options.clip ? 'clip' : 'viewport',
      path,
      width: dimensions.width,
      height: dimensions.height,
      scale: 1,
      region: capture?.region ?? null,
      page,
      capturedAtUnixMs: Date.now(),
      warnings: [],
    }
  }
}

function isRetryableWaitError(error: unknown, label: string): boolean {
  const message = errorMessage(error)
  return (
    message === `Embedded browser is unavailable: ${label}` ||
    // A document navigation replaces the inspected target while the wait
    // condition is evaluated; the next poll evaluates against the new document.
    message.includes('Inspected target navigated or closed')
  )
}

async function writeRuntimeRecord(path: string, record: RuntimeRecord): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const temporary = join(directory, `.${RUNTIME_FILE}.${process.pid}.tmp`)
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, path)
}

async function readJsonBody(
  request: import('node:http').IncomingMessage
): Promise<BrowserBridgeRequest> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY_BYTES) throw new Error('Embedded browser bridge request is too large')
    chunks.push(bytes)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as BrowserBridgeRequest
  // The MCP executor serializes omitted timeouts as null, which would arm a 1 ms timer.
  if (body.timeoutMs === null) delete body.timeoutMs
  return body
}

function writeResponse(
  response: import('node:http').ServerResponse,
  statusCode: number,
  body: BrowserBridgeResponse
): void {
  response.statusCode = statusCode
  response.end(JSON.stringify(body))
}

function requiredString(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`Embedded browser ${name} is required`)
  return value
}

function readOnlyExpressionRejectedResult(): Record<string, unknown> {
  return {
    ok: false,
    error: {
      code: 'read_only_expression_rejected',
      message: 'The browser expression could not be evaluated safely in read-only mode.',
      recoverable: true,
    },
  }
}

function browserCapabilities(): Record<string, unknown> {
  const screenshotAvailable = embeddedBrowserScreenshotAvailable()
  return {
    kind: 'browser.capabilities',
    backend: 'electron-webcontentsview',
    compatibilityBackend: 'wkwebview',
    schemaVersion: 2,
    tabs: { scoped: true, documentGuard: true, background: true, handoff: true },
    probes: { presentation: 'panel', accessibility: 'chromium', nativeInput: 'availability' },
    console: { maxEntries: 200, maxReturned: 100 },
    triggerEvents: ['download', 'chooser', 'navigation', 'dialog'],
    exports: { openPdf: true, workspace: workspaceExportFormats, subtitles: ['vtt', 'srt', 'txt'] },
    inspect: {
      structuredDom: true,
      locator: [
        'selector',
        'testId',
        'has',
        'hasText',
        'hasNotText',
        'role',
        'name',
        'nth',
        'frame',
        'visible',
      ],
      indexRef: true,
      frame: 'same-origin',
      shadowDom: 'open-shadow-dom',
    },
    actions: {
      syntheticDom: [
        'click',
        'type',
        'fill',
        'hover',
        'focus',
        'press',
        'select',
        'setChecked',
        'scroll',
        'scrollIntoView',
      ],
      trustedNativeInput: ['move', 'click', 'doubleClick', 'drag'],
      appKitNativeInputProbe: false,
      fileUpload: {
        backend: 'electron-cdp-setFileInputFiles',
        multiple: true,
        dynamicChooser: true,
      },
      dataClearing: {
        kinds: [...EMBEDDED_BROWSER_DATA_KINDS],
        defaultKinds: [...DEFAULT_CLEAR_DATA_KINDS],
        ranges: ['all', ...Object.keys(RANGE_DAYS)],
        timedKinds: ['history', 'downloads'],
      },
    },
    wait: {
      structured: true,
      conditions: [
        'selectorAttached',
        'selectorVisible',
        'textVisible',
        'urlIncludes',
        'urlMatches',
        'titleIncludes',
        'revisionChanged',
        'domStable',
        'pageStable',
        'inputValueChanged',
        'elementGone',
        'expression',
      ],
    },
    screenshot: {
      viewport: screenshotAvailable,
      fullPage: true,
      clip: 'document-css-pixels',
      primaryBackend: screenshotAvailable ? 'electron-capture-page' : null,
      fallbackBackend: null,
    },
  }
}

export function embeddedBrowserScreenshotAvailable(platform = process.platform): boolean {
  return platform === 'darwin'
}

function isObservableAction(action: string): boolean {
  return [
    'assets',
    'webTools',
    'history',
    'console',
    'locate',
    'axProbe',
    'saveAssets',
    'export',
    'exportDocument',
    'exportSubtitles',
    'clipboard',
    'callWebTool',
    'open',
    'newTab',
    'close',
    'closeTab',
    'back',
    'forward',
    'navigate',
    'reload',
    'resize',
    'inspect',
    'click',
    'nativeClick',
    'pointer',
    'typeText',
    'fill',
    'hover',
    'focus',
    'select',
    'setChecked',
    'scroll',
    'scrollIntoView',
    'press',
    'waitFor',
    'batch',
    'screenshot',
    'uploadFile',
    'clearData',
  ].includes(action)
}

function isMutatingAction(action: string): boolean {
  return [
    'saveAssets',
    'export',
    'exportDocument',
    'exportSubtitles',
    'clipboard',
    'callWebTool',
    'open',
    'newTab',
    'close',
    'closeTab',
    'back',
    'forward',
    'navigate',
    'reload',
    'resize',
    'click',
    'nativeClick',
    'pointer',
    'typeText',
    'fill',
    'hover',
    'focus',
    'select',
    'setChecked',
    'scroll',
    'scrollIntoView',
    'press',
    'uploadFile',
    'clearData',
  ].includes(action)
}

function viewportResizeSize(options: Record<string, unknown>): BrowserViewportSize | null {
  const { width, height, reset } = options
  if (reset === true && width === undefined && height === undefined) return null
  if (
    (reset !== undefined && reset !== false) ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < BROWSER_DEVICE_MIN_WIDTH ||
    height < BROWSER_DEVICE_MIN_HEIGHT ||
    width > BROWSER_DEVICE_MAX_DIMENSION ||
    height > BROWSER_DEVICE_MAX_DIMENSION
  ) {
    throw new Error(
      `Specify integer viewport width (${BROWSER_DEVICE_MIN_WIDTH}–${BROWSER_DEVICE_MAX_DIMENSION}) and height (${BROWSER_DEVICE_MIN_HEIGHT}–${BROWSER_DEVICE_MAX_DIMENSION}), or reset=true without dimensions.`
    )
  }
  return { width, height }
}

function actionTarget(request: BrowserBridgeRequest): string | null {
  if (request.ref) return request.ref
  if (request.index !== undefined) return `index ${request.index}`
  if (request.selector) return request.selector
  if (request.role || request.name) {
    return [request.role, request.name].filter(Boolean).join(' ')
  }
  return request.url ?? null
}

function requiredCoordinate(value: unknown, name: string): number {
  const coordinate = Number(value)
  if (!Number.isFinite(coordinate) || coordinate < 0) {
    throw new Error(`Embedded browser ${name} coordinate is invalid`)
  }
  return coordinate
}

function actionCursorPoint(
  request: BrowserBridgeRequest,
  preview: unknown
): { x: number; y: number } | null {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return null
  const result = preview as Record<string, unknown>
  if (result.ok !== true) return null
  if (Number.isFinite(request.x) && Number.isFinite(request.y)) {
    return { x: request.x as number, y: request.y as number }
  }
  const target = result.target
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null
  const targetRecord = target as Record<string, unknown>
  const rect = targetRecord.viewportRect ?? targetRecord.rect
  if (!rect || typeof rect !== 'object' || Array.isArray(rect)) return null
  const values = rect as Record<string, unknown>
  const x = Number(values.x)
  const y = Number(values.y)
  const width = Number(values.width)
  const height = Number(values.height)
  if (![x, y, width, height].every(Number.isFinite)) return null
  return {
    x: x + width / 2,
    y: y + height / 2,
  }
}

interface ApprovedUploadTarget {
  files: ApprovedUploadFile[]
  domTarget: BrowserUploadTargetSnapshot
}

type ApprovedBrowserTarget =
  | { kind: 'page'; page: BrowserTargetPage }
  | { kind: 'pointer'; targets: BrowserNativeClickTargetSnapshot[] }
  | { kind: 'uploadFile'; target: ApprovedUploadTarget }
  | { kind: 'nativeClick'; target: BrowserNativeClickTargetSnapshot }
  | ApprovedDomAction

interface ApprovedDomAction {
  kind: 'dom'
  target: BrowserDomApprovalTarget
  page: BrowserTargetPage
}

const PENDING_APPROVAL_TARGET = Symbol('pendingApprovalTarget')

function attachPendingApprovalTarget(
  result: Record<string, unknown>,
  target: ApprovedBrowserTarget
): void {
  Object.defineProperty(result, PENDING_APPROVAL_TARGET, {
    value: target,
    enumerable: false,
    configurable: true,
  })
}

function takePendingApprovalTarget(result: Record<string, unknown>): ApprovedBrowserTarget | null {
  const value = (result as Record<symbol, ApprovedBrowserTarget | undefined>)[
    PENDING_APPROVAL_TARGET
  ]
  if (value) delete (result as Record<symbol, unknown>)[PENDING_APPROVAL_TARGET]
  return value ?? null
}

function approvalTargetChangedResult(action: string, message: string): Record<string, unknown> {
  return {
    ok: false,
    kind: 'browser.action',
    action,
    error: {
      code: 'approval_target_changed',
      message,
      recoverable: true,
      suggestedNextAction: 'inspect',
    },
  }
}

function browserApprovalRequired(
  action: string,
  reason: string,
  target: Record<string, unknown>
): Record<string, unknown> {
  return {
    ok: false,
    kind: 'browser.action',
    action,
    approval: { risk: 'high', actionKind: action, reason, target },
    error: {
      code: 'approval_required',
      message: 'Browser action requires user approval.',
      recoverable: true,
      suggestedNextAction: 'ask_user_to_confirm',
    },
  }
}

function agentControlPausedResult(action: string): Record<string, unknown> {
  return {
    ok: false,
    kind: 'browser.action',
    action,
    error: {
      code: 'user_control',
      message: 'User is controlling the embedded browser. Ask before continuing.',
      recoverable: true,
      category: 'control',
      suggestedNextAction: 'ask_user_to_resume_agent_control',
    },
  }
}

function nativeInputProbe(request: BrowserBridgeRequest): Record<string, unknown> {
  return {
    ok: false,
    kind: 'browser.nativeInputProbe',
    backend: 'electron-send-input-event',
    performed: false,
    supportedPointerTool: 'browser_pointer',
    probeKind: typeof request.options?.kind === 'string' ? request.options.kind : 'unknown',
    permissionRequired: false,
    eventTrusted: null,
    effect: {
      urlChanged: false,
      domChanged: false,
      focusChanged: false,
      valueChanged: false,
    },
    warnings: [
      {
        code: 'native_input_probe_not_executed',
        message:
          'This read-only probe never sends input. Use browser_pointer for a trusted pointer gesture.',
      },
    ],
    error: {
      code: 'requires_trusted_input',
      message:
        'AppKit event injection is unavailable. The embedded web view supports approved pointer events.',
      recoverable: true,
      category: 'capability',
      suggestedNextAction: 'ask_user_to_take_control',
    },
  }
}

function clampNumber(value: unknown, minimum: number, maximum: number, fallback: number): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(maximum, Math.max(minimum, numeric))
}

function pngDimensions(bytes: Buffer): { width: number; height: number } {
  if (
    bytes.length < 24 ||
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    throw new Error('Embedded browser screenshot is not a PNG file')
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (signal?.aborted) throw new Error('Browser operation cancelled')
    if (predicate()) return
    await delay(20, undefined, { signal }).catch(() => {
      throw new Error('Browser operation cancelled')
    })
  }
  throw new Error('Timed out waiting for embedded browser')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
