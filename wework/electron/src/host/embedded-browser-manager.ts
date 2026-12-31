import {
  copyDshBrowserAuthentication,
  dshBrowserRequestHeaders,
} from '../runtime/dsh-browser-auth.js'
import {
  BrowserWindow,
  WebContentsView,
  session,
  shell,
  type Session,
  type WebContents,
} from 'electron'
import { randomUUID } from 'node:crypto'
import {
  BrowserViewportResizeSupersededError,
  type BrowserViewportResizeRequest,
  type BrowserViewportSize,
} from '../shared/browser-viewport.js'
import {
  type BrowserFindAction,
  keybindingFromKeyboardEvent,
  normalizeKeybinding,
  rightWorkspaceBrowserToggleKey,
} from '../shared/workbench-shortcut-keys.js'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DirtyHistoryIndex } from './browser-dirty-history.js'
import {
  BrowserHistoryStore,
  type BrowserHistoryEntry,
  type BrowserHistorySearch,
} from './browser-history-store.js'
import { withTimeout } from './browser-operation-timeout.js'
import { consumePress, dispatchPress } from './browser-pointer.js'
import { BrowserTabLifecycle } from './browser-tab-lifecycle.js'
import { BrowserOpenTargets } from './browser-open-targets.js'
import {
  RANGE_DAYS,
  validateDataRange,
  type BrowserBookmark,
  type BrowserDisplayOptions,
  type BrowserDataRange,
  type BrowserHistoryActor,
  type BrowserRule,
  type SitePermission,
  siteAccessOrigin,
  siteOrigin,
} from '../shared/browser-profile.js'
import { BrowserExtensions } from './browser-extensions.js'
import { BrowserProfileStore } from './browser-profile-store.js'
import {
  BrowserTabDirectory,
  MAX_BROWSER_LABEL_LENGTH,
  tabDocumentId,
  type BrowserTab,
} from './browser-tab-directory.js'
import { currentChooser } from './browser-trigger-events.js'
import { TabConsole } from './browser-diagnostics.js'
import { BrowserDownloads } from './browser-downloads.js'
import { downloadAttribution, observeDownloadRequests } from './browser-download-attribution.js'
import {
  BrowserAgentApprovals,
  type BrowserAgentApprovalPageContext,
  type BrowserApprovalDecision,
} from './browser-agent-approvals.js'
import type { DownloadTargetPolicy } from './download-target-policy.js'
import { prepareDraftImage, takeDraftImage } from './browser-draft-image.js'
import { openBrowserWindow, standaloneBrowserWindowContents } from './browser-window.js'
import {
  isViewSourceWebUrl,
  printWebContents,
  savePageWithDialog,
  viewSourceInnerUrl,
} from './browser-page-actions.js'
import { createNativeContextMenuActions, installContextMenu } from './image-context-actions.js'
import { isGeneratedLocalFilePreview, prepareLocalFileNavigation } from './local-file-preview.js'
import { withDebuggerSession } from './debugger-session.js'
import {
  BrowserScriptEvaluator,
  type BrowserScriptEvaluationOptions,
} from './browser-script-evaluator.js'
import {
  BrowserDeviceMetricsController,
  type BrowserDeviceMetrics,
} from './browser-device-metrics.js'
import {
  approvalTargetChanged,
  nativeClickPoint,
  resolveFileInputTarget,
  resolveNativeClickTarget,
  sameClickTransform,
  sameNativeClickTarget,
  sameTargetPage,
  type BrowserClickTransform,
  type BrowserNativeClickTargetSnapshot,
  type BrowserTargetPage,
  type BrowserUploadTargetSnapshot,
} from './browser-approved-targets.js'
import {
  BrowserApprovedUploads,
  type ApprovedUploadFile,
  type ApprovedUploadSnapshot,
} from './browser-approved-uploads.js'
import {
  captureWebContentsDataUrl,
  type WebContentsCaptureOptions,
} from './web-contents-capture.js'

export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserPageState {
  activity?: 'temporary' | 'handoff' | 'deliverable' | 'suspended'
  media?: { audible: boolean; muted: boolean; microphone: boolean; camera: boolean }
  documentId: string
  label: string
  nativeLabel: string
  title: string | null
  url: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  visible: boolean
  navigationError: {
    code: number
    message: string
    url: string | null
  } | null
}

interface BrowserEntry extends BrowserTab {
  annotating?: boolean
  dirty?: boolean
  dirtyHistory?: DirtyHistoryIndex
  dirtyHistoryOffset?: number
  pendingRestoredHistory?: { index: number; url: string; frame: WebContents['mainFrame'] }
  lastHistoryIndex?: number
  agentAttributed?: boolean
  suspended?: boolean
  label: string
  nativeLabel: string
  contents: WebContents
  bounds: BrowserBounds
  visible: boolean
  rightWorkspacePanel: boolean
  pageFindEnabled: boolean
  findOpen: boolean
  requestedUrl: string | null
  requestedUrlOwner?: symbol
  previewDisplayUrl: string | null
  previewSourceUrl: string | null
  deviceMetrics: BrowserDeviceMetricsController
  navigationError: BrowserPageState['navigationError']
  historyVisit: { id: string | null } | null
  historyGeneration: number
  visitActor?: BrowserHistoryActor
  nextActor?: BrowserHistoryActor
  nextActorUntil?: number
  media?: BrowserPageState['media']
  mediaFrames?: Map<number, { camera: boolean; microphone: boolean }>
  navigationRevision: number
  activeNavigationToken: number
  managedNavigationOwner: { token: number; sawStart: boolean } | null
  initialNavigation: boolean
  navigationCompletion: Promise<void>
  pendingLocalNavigation?: symbol
  console: TabConsole
  scripts: BrowserScriptEvaluator
}

export type BrowserOpenSource = 'user' | 'agent' | 'popup' | 'restore'

interface BrowserOpenInput {
  ownerLabel?: string
  label: string
  url: string
  bounds: BrowserBounds
  visible: boolean
  navigateExisting: boolean
  rightWorkspacePanel?: boolean
  pageFindEnabled?: boolean
  viewportObserver?: { id: string; windowLabel: string }
  source?: BrowserOpenSource
  agentAttributed?: boolean
}

export type EmbeddedBrowserShortcutAction =
  | 'focus-address'
  | 'new-tab'
  | 'reopen-tab'
  | 'bookmark'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'select-tab-1'
  | 'select-tab-2'
  | 'select-tab-3'
  | 'select-tab-4'
  | 'select-tab-5'
  | 'select-tab-6'
  | 'select-tab-7'
  | 'select-tab-8'
  | 'select-tab-last'

export interface BrowserHostEvent {
  sequence: number
  type:
    | 'agent-cursor'
    | 'agent-state'
    | 'close-request'
    | 'download'
    | 'local-file-preview'
    | 'open-request'
    | 'panel-request'
    | 'resize-request'
    | 'page-state'
    | 'popup'
    | 'draft-image'
    | 'extensions-changed'
    | 'bookmarks-changed'
    | 'display-changed'
    | 'site-rules-cleared'
    | 'annotation-request'
    | 'find-request'
    | 'toggle-panel-request'
    | 'close-panel-tab-request'
    | 'browser-shortcut-request'
  payload: Record<string, unknown>
}

interface BrowserAgentCursorState {
  x: number
  y: number
  moveSequence: number
}

interface BrowserAgentCursorArrivalWaiter {
  moveSequence: number
  resolve: (arrived: boolean) => void
  timeout: NodeJS.Timeout
}

interface PendingViewportResize {
  request: BrowserViewportResizeRequest
  finish: (result: BrowserViewportSize | Error) => void
}

export interface BrowserRequestHeaderRule {
  id: string
  origins: string[]
  pathPrefixes: string[]
  headers: Record<string, string>
  expiresAt?: number | null
  allowInsecure?: boolean
}

export interface BrowserBackgroundPageState {
  id: string
  title: string | null
  url: string | null
  userAgent: string
  isLoading: boolean
  httpResponseCode: number | null
  httpStatusText: string | null
  navigationError: {
    code: number
    message: string
    url: string | null
  } | null
}

const AGENT_CURSOR_IDLE_HIDE_MS = 4_000
const DETACHED_INSPECTOR_OPEN_TIMEOUT_MS = 15_000
// Chromium's ERR_ABORTED: the load was superseded by a newer navigation, which
// is a normal race, not a user-facing failure.
const NAVIGATION_ABORTED_ERROR_CODE = -3
export const EMBEDDED_BROWSER_PARTITION = 'persist:wework-browser'
export const EMBEDDED_BROWSER_ROUTE_PARTITION_PREFIX = 'persist:wework-browser-app-route:'
export const EMBEDDED_BROWSER_ROUTE_HOST_SEPARATOR = ':host:'

export class EmbeddedBrowserManager {
  passwordGuard?: import('./browser-passwords.js').BrowserPasswords

  passwordTarget(label: string, guest: WebContents) {
    const entry = this.entries.get(label)
    return entry?.contents === guest && entry.visible && !guest.isDestroyed()
  }

  resumeAgent(label: string) {
    const entry = this.required(label)
    const resume = () => this.setAgentControlPaused(label, false)
    if (entry.handoff && this.passwordGuard)
      return this.passwordGuard.resume(label, entry.contents, resume)
    resume()
  }

  private readonly entries = new Map<string, BrowserEntry>()
  private readonly attachedContents = new Map<string, WebContents>()
  private readonly attachmentWaiters = new Map<
    string,
    Set<{
      resolve: (contents: WebContents) => void
      reject: (error: Error) => void
      timeout: NodeJS.Timeout
    }>
  >()
  private readonly viewportResizes = new Map<string, PendingViewportResize>()
  private readonly viewportObservers = new Map<string, Map<string, string>>()
  readonly extensions: BrowserExtensions
  readonly profile: BrowserProfileStore
  readonly tabs = new BrowserTabDirectory()
  readonly openTargets = new BrowserOpenTargets()
  private readonly lifecycle = new BrowserTabLifecycle(
    tab =>
      this.entries.get(tab.label) === tab &&
      !this.tabProtected(tab.label) &&
      !tab.contents.isDevToolsOpened() &&
      !tab.contents.isLoading(),
    undefined,
    undefined,
    tab => this.publishTabState(tab.label)
  )
  readonly downloads: BrowserDownloads
  private readonly agentControlPaused = new Set<string>()
  private readonly agentActive = new Set<string>()
  private readonly capturing = new Set<BrowserEntry>()
  private readonly standaloneCaptures = new Map<
    WebContents,
    Map<number, { camera: boolean; microphone: boolean }>
  >()
  private readonly observedStandaloneContents = new WeakSet<WebContents>()
  private readonly grantedDevices = new Map<WebContents, Set<'camera' | 'microphone'>>()
  private readonly observedGrantedContents = new WeakSet<WebContents>()
  private readonly expiredAgentOperations = new Map<
    string,
    { action: string; target: string | null; message: string | null; createdAtUnixMs: number }
  >()
  private readonly agentApprovals = new BrowserAgentApprovals(label =>
    this.emitAgentState(label, 'idle')
  )
  private readonly agentCursorStates = new Map<string, BrowserAgentCursorState>()
  private readonly agentCursorArrivals = new Map<string, number>()
  private readonly agentCursorArrivalWaiters = new Map<
    string,
    Set<BrowserAgentCursorArrivalWaiter>
  >()
  private readonly agentCursorHideTimers = new Map<string, NodeJS.Timeout>()
  private readonly backgroundPages = new Map<
    string,
    {
      view: WebContentsView
      httpResponseCode: number | null
      httpStatusText: string | null
      navigationError: BrowserBackgroundPageState['navigationError']
    }
  >()
  private readonly requestHeaderRules = new Map<string, BrowserRequestHeaderRule>()
  private readonly history: BrowserHistoryStore
  private readonly approvedUploads = new BrowserApprovedUploads()
  private agentCursorSequence = 0
  private eventSequence = 0
  private readonly rightPanelShortcuts = new Map<string, string>()

  constructor(
    dataDirectory: string,
    private readonly onEvent: (event: BrowserHostEvent) => void = () => {},
    private readonly openWeworkScheme: (url: string) => void = url => {
      void shell.openExternal(url)
    },
    private readonly downloadPolicy?: Pick<
      DownloadTargetPolicy,
      'apply' | 'downloadUrlAs' | 'downloadsFolder'
    >,
    private readonly windowLabelForContentsId: (id: number) => string | null = () => null,
    private readonly annotationActive: (label: string) => boolean = () => false,
    private readonly onLabelChanged?: (label: string, next?: string) => void
  ) {
    this.downloads = new BrowserDownloads(dataDirectory, event =>
      this.emit('download', { ...event })
    )
    // Every pending download grant is bound to the profile revision at dispatch.
    this.profile = new BrowserProfileStore(dataDirectory, () => this.downloads.revokeWatches())
    this.history = new BrowserHistoryStore(join(dataDirectory, 'browser-history.json'))
    const browserSession = session.fromPartition(EMBEDDED_BROWSER_PARTITION)
    this.extensions = new BrowserExtensions(
      dataDirectory,
      browserSession,
      this.profile,
      reviewRequired => this.emit('extensions-changed', { reviewRequired })
    )
    this.installRequestPolicies(browserSession)
  }

  installRequestPolicies(browserSession: Session) {
    const permitsDownload = (origin: string, approved: boolean) => {
      const browse = this.profile.rule(origin, 'browse')
      const download = this.profile.rule(origin, 'download')
      if (browse === 'block' || download === 'block') return false
      return approved || (browse !== 'ask' && download !== 'ask')
    }
    observeDownloadRequests(
      browserSession.webRequest,
      id => {
        const entry = this.tabs.byGuest(id)?.tab as BrowserEntry | undefined
        if (!entry || entry.contents.isDestroyed()) return undefined
        if (!this.agentOwnsInteraction(entry)) return 'user'
        const url = entry.contents.getURL()
        const empty = !url || url === 'about:blank' || /^data:/i.test(url)
        return {
          origin: empty ? '' : siteAccessOrigin(url),
          watchId: this.downloads.watchId(entry.nativeLabel),
        }
      },
      origin => permitsDownload(origin, false)
    )
    browserSession.on('will-download', (event, item, webContents) => {
      const request = downloadAttribution(item)
      const sender = webContents && !webContents.isDestroyed() ? webContents : undefined
      // Chromium can detach the initiating frame before a delayed response arrives.
      // Retain the original guest for manual Save As and download history.
      const guestId = request?.guestId ?? sender?.id
      const entry =
        guestId === undefined
          ? undefined
          : (this.tabs.byGuest(guestId)?.tab as BrowserEntry | undefined)
      if (guestId === undefined || (request && (!entry || (sender && sender.id !== guestId)))) {
        event.preventDefault()
        return
      }
      const agentActiveAtResponse = Boolean(entry && this.agentOwnsInteraction(entry))
      const agent = request?.agent ?? agentActiveAtResponse
      const watchId = entry && this.downloads.matchWatch(entry.nativeLabel, item, request, agent)
      if (
        (request?.watchId && request.watchId !== watchId) ||
        !this.downloads.acceptResponse(entry?.nativeLabel, item, watchId)
      ) {
        event.preventDefault()
        return
      }
      const denyDownload = () => {
        event.preventDefault()
        if (entry && watchId) this.downloads.rejectExpected(entry.nativeLabel, watchId)
        if (process.env.VITE_WEWORK_E2E === 'true' && entry && !agentActiveAtResponse) {
          console.info('[browser-download] denied agent response after user input')
        }
      }
      if (agent) {
        if (!entry || !sender || request?.blocked) return denyDownload()
        try {
          const pageUrl = entry.contents.getURL()
          const pageOrigin =
            pageUrl && pageUrl !== 'about:blank' && !/^data:/i.test(pageUrl)
              ? siteAccessOrigin(pageUrl)
              : null
          const candidates = [pageUrl, ...item.getURLChain(), item.getURL()]
          const origins = new Set<string>()
          for (const candidate of candidates) {
            if (!candidate || candidate === 'about:blank' || /^data:/i.test(candidate)) continue
            const origin = siteAccessOrigin(candidate)
            if (!origin) {
              denyDownload()
              return
            }
            origins.add(origin)
          }
          if (!origins.size) origins.add('*')
          for (const origin of origins) {
            const approved = Boolean(watchId) && origin === (pageOrigin ?? '*')
            if (!permitsDownload(origin, approved)) return denyDownload()
          }
        } catch {
          denyDownload()
          return
        }
      }
      // Only a user download may consume a pending Save As for this guest and URL.
      this.downloadPolicy?.apply(item, agent ? undefined : (sender ?? entry?.contents))
      if (event.defaultPrevented) {
        if (entry && watchId) this.downloads.rejectExpected(entry.nativeLabel, watchId)
        return
      }
      if (entry) this.downloads.track(entry, item, watchId)
    })
    browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({ requestHeaders: this.requestHeaders(details.url, details.requestHeaders) })
    })
  }

  private agentOwnsInteraction(entry: BrowserEntry) {
    // An operation can still be awaiting a receipt after the user took over.
    return entry.agentAttributed ?? this.agentActive.has(entry.label)
  }

  private interceptWeworkNavigation(contents: WebContents): void {
    const handleNavigation = (event: Electron.Event, url: string) => {
      if (!url.startsWith('wework://')) return
      event.preventDefault()
      this.openWeworkScheme(url)
    }
    contents.on('will-navigate', handleNavigation)
    contents.on('will-redirect', handleNavigation)
  }

  private interceptLocalFileNavigation(entry: BrowserEntry): void {
    const handleNavigation = (
      event: Electron.Event,
      url: string,
      _isInPlace?: boolean,
      isMainFrame?: boolean
    ) => {
      // Directory previews are generated local HTML pages; only their file links need re-routing.
      // Remote pages must never turn a redirect into a host-driven local file load.
      const currentUrl = entry.contents.getURL()
      if (isMainFrame === false || !url.startsWith('file:') || !currentUrl.startsWith('file:')) {
        return
      }
      if (url === entry.previewDisplayUrl || isGeneratedLocalFilePreview(url)) {
        return
      }
      event.preventDefault()
      console.info('[embedded-browser-local-navigation]', {
        contentsId: entry.contents.id,
        stage: 'intercepted',
      })
      const navigation = entry.navigationCompletion
      const request = Symbol('local-navigation')
      entry.pendingLocalNavigation = request
      void entry.scripts
        .afterActions(async () => {
          if (
            this.entries.get(entry.label) !== entry ||
            entry.navigationCompletion !== navigation ||
            entry.pendingLocalNavigation !== request
          )
            return
          delete entry.pendingLocalNavigation
          await this.navigate(entry.label, url)
        })
        .catch(error => {
          this.recordNavigationFailure(
            entry,
            -2,
            error instanceof Error ? error.message : String(error),
            url
          )
        })
    }
    entry.contents.on('will-navigate', handleNavigation)
    entry.contents.on('will-redirect', handleNavigation)
  }

  setRequestHeaderRule(rule: BrowserRequestHeaderRule): void {
    validateRequestHeaderRule(rule)
    this.requestHeaderRules.set(rule.id, structuredClone(rule))
  }

  removeRequestHeaderRule(id: string): void {
    this.requestHeaderRules.delete(id)
  }

  createBackgroundPage(id: string): BrowserBackgroundPageState {
    const normalizedId = requiredBackgroundPageId(id)
    if (this.backgroundPages.has(normalizedId)) {
      throw new Error('Browser background page already exists')
    }
    const view = new WebContentsView({
      webPreferences: {
        session: session.fromPartition(EMBEDDED_BROWSER_PARTITION),
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    })
    const entry = {
      view,
      httpResponseCode: null as number | null,
      httpStatusText: null as string | null,
      navigationError: null as BrowserBackgroundPageState['navigationError'],
    }
    this.backgroundPages.set(normalizedId, entry)
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('wework://')) this.openWeworkScheme(url)
      else if (isExternalWebUrl(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    this.interceptWeworkNavigation(view.webContents)
    view.webContents.on(
      'did-fail-load',
      (_event, code: number, message: string, url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return
        entry.navigationError = { code, message, url: url || null }
      }
    )
    view.webContents.on(
      'did-navigate',
      (_event, _url: string, httpResponseCode: number, httpStatusText: string) => {
        entry.httpResponseCode = httpResponseCode >= 0 ? httpResponseCode : null
        entry.httpStatusText = httpStatusText || null
      }
    )
    view.webContents.once('destroyed', () => {
      if (this.backgroundPages.get(normalizedId)?.view === view) {
        this.backgroundPages.delete(normalizedId)
      }
    })
    return this.backgroundPageState(normalizedId)
  }

  async navigateBackgroundPage(id: string, rawUrl: string): Promise<BrowserBackgroundPageState> {
    const entry = this.requiredBackgroundPage(id)
    entry.navigationError = null
    entry.httpResponseCode = null
    entry.httpStatusText = null
    await entry.view.webContents.loadURL(validRemoteBrowserUrl(rawUrl))
    return this.backgroundPageState(id)
  }

  setBackgroundPageUserAgent(id: string, userAgent: string): BrowserBackgroundPageState {
    const entry = this.requiredBackgroundPage(id)
    entry.view.webContents.setUserAgent(requiredUserAgent(userAgent))
    return this.backgroundPageState(id)
  }

  backgroundPageState(id: string): BrowserBackgroundPageState {
    const normalizedId = requiredBackgroundPageId(id)
    const entry = this.requiredBackgroundPage(normalizedId)
    const contents = entry.view.webContents
    return {
      id: normalizedId,
      title: contents.getTitle() || null,
      url: contents.getURL() || null,
      userAgent: contents.getUserAgent(),
      isLoading: contents.isLoading(),
      httpResponseCode: entry.httpResponseCode,
      httpStatusText: entry.httpStatusText,
      navigationError: entry.navigationError,
    }
  }

  closeBackgroundPage(id: string): void {
    const normalizedId = requiredBackgroundPageId(id)
    const entry = this.backgroundPages.get(normalizedId)
    if (!entry) return
    this.backgroundPages.delete(normalizedId)
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
  }

  private requestHeaders(rawUrl: string, headers: Record<string, string>): Record<string, string> {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return headers
    }
    const now = Date.now()
    let next = headers
    for (const [id, rule] of this.requestHeaderRules) {
      if (rule.expiresAt != null && rule.expiresAt <= now) {
        this.requestHeaderRules.delete(id)
        continue
      }
      if (
        rule.origins.includes(url.origin) &&
        rule.pathPrefixes.some(prefix => url.pathname.startsWith(prefix))
      ) {
        next = { ...next, ...rule.headers }
      }
    }
    return dshBrowserRequestHeaders(rawUrl, next)
  }

  private requiredBackgroundPage(id: string) {
    const normalizedId = requiredBackgroundPageId(id)
    const entry = this.backgroundPages.get(normalizedId)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error('Browser background page does not exist')
    }
    return entry
  }

  attach(label: string, contents: WebContents): void {
    const normalizedLabel = requiredLabel(label)
    const existing = this.entries.get(normalizedLabel)
    if (existing && existing.contents.id !== contents.id) {
      this.close(normalizedLabel, existing.nativeLabel)
    }
    const previous = this.attachedContents.get(normalizedLabel)
    if (previous && previous.id !== contents.id && !previous.isDestroyed()) previous.close()
    this.attachedContents.set(normalizedLabel, contents)
    contents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type !== 'mouseDown' || consumePress(contents, mouse)) return
      const entry = this.tabs.byGuest(contents.id)?.tab
      if (!entry) return
      const current = this.entries.get(entry.label)
      if (current) this.markInteraction(entry.label, 'user')
      if (!this.agentActive.has(entry.label)) return
      this.setAgentControlPaused(entry.label, true)
    })
    contents.once('destroyed', () => {
      const label = this.tabs.byGuest(contents.id)?.tab.label ?? normalizedLabel
      const entry = this.entries.get(label)
      if (entry?.contents === contents) {
        this.downloads.revokeWatch(entry.nativeLabel)
        entry.deviceMetrics.dispose()
        this.capturing.delete(entry)
        this.lifecycle.forget(entry)
        this.tabs.remove(entry)
        this.entries.delete(label)
      } else if (this.attachedContents.get(label) !== contents) return
      this.tabs.moveSelection(label)
      this.clearLabelScopedState(label)
    })
    this.resolveAttachmentWaiters(normalizedLabel, contents)
  }

  requestPopupTab(parentLabel: string, url: string): void {
    const entry = this.entries.get(parentLabel)
    if (!entry || !isBrowserUrl(url)) {
      if (url.startsWith('wework://')) this.openWeworkScheme(url)
      else if (isExternalWebUrl(url)) void shell.openExternal(url)
      return
    }
    this.emit('popup', {
      popupId: randomUUID(),
      parentLabel: entry.label,
      parentNativeLabel: entry.nativeLabel,
      url,
      origin: viewSourceInnerUrl(url)?.origin ?? new URL(url).origin,
      kind: 'context-menu',
      strategy: 'new-tab',
      status: 'pending',
      createdAtUnixMs: Date.now(),
      warning: null,
    })
  }

  async open(input: BrowserOpenInput): Promise<BrowserPageState> {
    const label = requiredLabel(input.label)
    if (input.viewportObserver) {
      this.setViewportObserver(
        label,
        input.viewportObserver.id,
        input.viewportObserver.windowLabel,
        true
      )
    }
    const existing = this.entries.get(label)
    if (existing) return this.openExisting(existing, input)
    const contents = await this.waitForAttachedContents(label)
    const migrated = this.entries.get(label)
    if (migrated) return this.openExisting(migrated, input)
    const agentAttributed = input.source === 'agent' || input.agentAttributed === true
    const entry: BrowserEntry = {
      label,
      nativeLabel: `electron-browser-${randomUUID()}`,
      contents,
      bounds: validBounds(input.bounds),
      visible: input.visible,
      rightWorkspacePanel: input.rightWorkspacePanel ?? false,
      pageFindEnabled: input.pageFindEnabled ?? false,
      findOpen: false,
      requestedUrl: validBrowserUrl(input.url),
      previewDisplayUrl: null,
      previewSourceUrl: null,
      deviceMetrics: new BrowserDeviceMetricsController(contents),
      navigationError: null,
      historyVisit: null,
      historyGeneration: this.history.generation,
      nextActor: input.url === 'about:blank' ? undefined : agentAttributed ? 'agent' : 'user',
      ...(agentAttributed ? { agentAttributed: true } : {}),
      navigationRevision: 0,
      activeNavigationToken: 0,
      managedNavigationOwner: null,
      initialNavigation: true,
      navigationCompletion: Promise.resolve(),
      console: new TabConsole(contents),
      scripts: new BrowserScriptEvaluator(contents),
    }
    contents.on('before-input-event', (event, input) => {
      // Agent key presses use DOM KeyboardEvents and never reach this native hook.
      if (input.type === 'keyDown') entry.agentAttributed = false
      if (input.type === 'keyDown' && input.key === 'Enter')
        this.markInteraction(entry.label, 'user')
      if (input.type !== 'keyDown' || input.isComposing) return
      // Keep ordinary typing and Option-only text input in the guest.
      const isMac = process.platform === 'darwin'
      const bareKey = !input.meta && !input.control && !input.alt && !input.shift
      const isF3 =
        !isMac &&
        !input.meta &&
        !input.control &&
        !input.alt &&
        (input.key === 'F3' || input.code === 'F3')
      const closeFind =
        entry.findOpen && bareKey && (input.key === 'Escape' || input.code === 'Escape')
      const panelKey = input.meta || input.control || isF3 || closeFind
      const navigationKey = !isMac && (input.key === 'F5' || input.alt)
      if ((panelKey || navigationKey) && contents.isFocused()) {
        const key = keybindingFromKeyboardEvent({
          key: input.key,
          code: input.code,
          metaKey: input.meta,
          ctrlKey: input.control,
          altKey: input.alt,
          shiftKey: input.shift,
        })
        if (entry.rightWorkspacePanel && panelKey) {
          const windowLabel = this.windowLabelForContentsId(contents.hostWebContents?.id ?? -1)
          const configuredShortcut = windowLabel
            ? this.rightPanelShortcuts.get(windowLabel)
            : undefined
          // Keyboard events inside a webview do not bubble to the workspace's key handler.
          const toggle = key === rightWorkspaceBrowserToggleKey(isMac) || key === configuredShortcut
          const close =
            (isMac && key === 'Command+W') || (process.platform === 'win32' && key === 'Control+W')
          if (toggle || close) {
            event.preventDefault()
            if (!input.isAutoRepeat) {
              this.emit(toggle ? 'toggle-panel-request' : 'close-panel-tab-request', {
                label: entry.label,
                nativeLabel: entry.nativeLabel,
              })
              contents.hostWebContents?.focus()
            }
            return
          }
        }
        if (entry.pageFindEnabled && entry.visible) {
          const primary = isMac ? input.meta && !input.control : input.control && !input.meta
          let findAction: BrowserFindAction | null = null
          if (closeFind) {
            findAction = 'close'
          } else if (primary && !input.alt) {
            if (!input.shift && key === (isMac ? 'Command+F' : 'Control+F')) findAction = 'open'
            else if (entry.findOpen) {
              if (!input.shift && key === (isMac ? 'Command+G' : 'Control+G')) findAction = 'next'
              else if (input.shift && key === (isMac ? 'Shift+Command+G' : 'Control+Shift+G'))
                findAction = 'previous'
            }
          } else if (entry.findOpen && isF3 && (key === 'F3' || key === 'Shift+F3')) {
            findAction = key === 'Shift+F3' ? 'previous' : 'next'
          }
          // Annotation owns keyboard focus and handles Escape in the guest preload.
          if (findAction && !this.annotationActive(entry.label)) {
            event.preventDefault()
            if (!input.isAutoRepeat) {
              this.emit('find-request', {
                label: entry.label,
                nativeLabel: entry.nativeLabel,
                action: findAction,
              })
              if (findAction === 'open') contents.hostWebContents?.focus()
            }
            return
          }
        }
        const browserShortcut = resolveEmbeddedBrowserShortcut(
          key,
          process.platform,
          Boolean(entry.rightWorkspacePanel)
        )
        if (browserShortcut) {
          event.preventDefault()
          if (!input.isAutoRepeat) {
            this.handleEmbeddedBrowserShortcut(entry, browserShortcut)
          }
        }
      }
      const isBareF12 =
        (input.key === 'F12' || input.code === 'F12') && !input.isAutoRepeat && bareKey
      if (!isBareF12) return
      event.preventDefault()
      if (contents.isDevToolsOpened()) contents.closeDevTools()
      else contents.openDevTools({ mode: 'detach', activate: true })
    })
    installContextMenu(
      contents,
      'browser',
      createNativeContextMenuActions(contents, url => this.requestPopupTab(entry.label, url), {
        prepareDraftImage: url =>
          prepareDraftImage(entry, url, id =>
            this.emit('draft-image', {
              label: entry.label,
              nativeLabel: entry.nativeLabel,
              documentId: tabDocumentId(entry),
              id,
            })
          ),
        openLinkInNewWindow: url => {
          void openBrowserWindow(contents, url).catch(() =>
            console.warn('[browser] Cannot open the requested window')
          )
        },
        canReload: () => Boolean(this.currentVisibleUrl(entry) || entry.requestedUrl),
        getPageUrl: () => this.currentVisibleUrl(entry) ?? entry.requestedUrl ?? '',
        savePageAs: async () => {
          await savePageWithDialog(contents, this.downloadPolicy?.downloadsFolder())
        },
        printPage: () => printWebContents(contents),
        requestAnnotation: (mode, x, y) => {
          this.emit('annotation-request', {
            label: entry.label,
            nativeLabel: entry.nativeLabel,
            mode,
            x,
            y,
          })
        },
        saveUrlAs: url => this.saveUrlAs(entry.label, url),
      })
    )
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('wework://')) {
        this.openWeworkScheme(url)
      } else if (isStandardBrowserUrl(url)) {
        this.emit('popup', {
          popupId: randomUUID(),
          parentLabel: entry.label,
          parentNativeLabel: entry.nativeLabel,
          url,
          origin: new URL(url).origin,
          kind: 'window-open',
          strategy: 'new-tab',
          status: 'pending',
          createdAtUnixMs: Date.now(),
          warning: null,
          agentAttributed: this.agentOwnsInteraction(entry),
        })
      } else if (!/^view-source:/i.test(url)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })
    this.interceptWeworkNavigation(contents)
    this.interceptLocalFileNavigation(entry)
    const emitPageState = () => this.emitPageState(entry)
    contents.on('audio-state-changed', event => {
      entry.media = {
        camera: false,
        microphone: false,
        muted: contents.isAudioMuted(),
        ...entry.media,
        audible: event.audible,
      }
      emitPageState()
    })
    contents.on('did-start-loading', emitPageState)
    contents.on('did-stop-loading', emitPageState)
    contents.on('page-title-updated', emitPageState)
    contents.on('page-title-updated', (_event, title) => {
      if (entry.historyVisit?.id) void this.history.backfillTitle(entry.historyVisit.id, title)
    })
    const syncDirtyHistory = (url: string, inPage: boolean) => {
      const history = contents.navigationHistory
      const activeIndex = history.getActiveIndex()
      const previousIndex = entry.lastHistoryIndex
      const evicted = entry.dirtyHistory?.observe(history, activeIndex)
      if (evicted) {
        entry.dirtyHistoryOffset = (entry.dirtyHistoryOffset ?? 0) + evicted
        entry.dirtyHistory?.pruneBelow(entry.dirtyHistoryOffset)
      }
      const logicalIndex = activeIndex >= 0 ? (entry.dirtyHistoryOffset ?? 0) + activeIndex : -1
      entry.lastHistoryIndex = activeIndex
      const pending = entry.pendingRestoredHistory
      entry.pendingRestoredHistory = undefined
      if (entry.dirtyHistory && !history.canGoForward() && logicalIndex >= 0) {
        entry.dirtyHistory.pruneAbove(logicalIndex)
      }
      if (inPage) {
        if (entry.dirty && logicalIndex >= 0 && url) {
          ;(entry.dirtyHistory ??= new DirtyHistoryIndex()).set(logicalIndex, url)
        } else if (!entry.dirty && logicalIndex >= 0) {
          entry.dirtyHistory?.delete(logicalIndex)
        }
      } else {
        if (
          activeIndex === previousIndex ||
          (pending?.index === logicalIndex && pending.frame !== contents.mainFrame)
        ) {
          entry.dirty = false
          if (logicalIndex >= 0) entry.dirtyHistory?.delete(logicalIndex)
        } else if (
          pending &&
          pending.index === logicalIndex &&
          pending.url === url &&
          logicalIndex >= 0 &&
          entry.dirtyHistory?.get(logicalIndex) === url
        ) {
          entry.dirty = true
        } else {
          entry.dirty = false
          if (logicalIndex >= 0 && entry.dirtyHistory?.get(logicalIndex) !== url) {
            entry.dirtyHistory?.delete(logicalIndex)
          }
        }
      }
      if (entry.dirtyHistory?.empty) entry.dirtyHistory = undefined
    }
    const commitNavigation = (url: string, inPage = false) => {
      // The host's bootstrap commit can arrive after the requested navigation
      // starts. It must not replace that destination while it is still loading.
      if (entry.initialNavigation && url === 'about:blank' && entry.requestedUrl !== url) {
        emitPageState()
        return
      }
      if (entry.initialNavigation && url !== 'about:blank') {
        entry.initialNavigation = false
        const history = contents.navigationHistory
        // The host's bootstrap page must not become a user-visible Back destination.
        if (history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === 'about:blank') {
          history.removeEntryAtIndex(0)
        }
      }
      // A reload replaces the document even at the same URL. A navigation
      // converted to an attachment starts but never commits a document.
      if (inPage) this.downloads.noteInPageNavigation(entry.nativeLabel, url)
      else this.downloads.revokeWatch(entry.nativeLabel)
      syncDirtyHistory(url, inPage)
      // A committed main-frame navigation means a page is on screen again, so
      // any failure recorded by a superseded load is now stale.
      entry.navigationError = null
      if (url !== entry.previewDisplayUrl) {
        entry.requestedUrl = url
        entry.requestedUrlOwner = undefined
        entry.previewDisplayUrl = null
        entry.previewSourceUrl = null
      }
      emitPageState()
    }
    contents.on('did-navigate', (_event, url) => {
      this.capturing.delete(entry)
      entry.mediaFrames?.clear()
      entry.mediaFrames = undefined
      if (entry.media)
        entry.media = { ...entry.media, microphone: false, camera: false, audible: false }
      commitNavigation(url, false)
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) commitNavigation(url, true)
    })
    contents.on('render-process-gone', (_event, details) => {
      if (
        contents.isDestroyed() ||
        details.reason === 'clean-exit' ||
        this.entries.get(entry.label) !== entry
      )
        return
      entry.navigationRevision++
      this.downloads.revokeWatch(entry.nativeLabel)
      entry.dirty = false
      entry.dirtyHistory?.clear()
      entry.dirtyHistory = undefined
      entry.dirtyHistoryOffset = undefined
      entry.pendingRestoredHistory = undefined
      entry.lastHistoryIndex = undefined
      this.agentApprovals.cancelLabel(entry.label)
      this.capturing.delete(entry)
      entry.mediaFrames?.clear()
      entry.media = undefined
      this.recordNavigationFailure(
        entry,
        -10000,
        'Renderer process exited',
        this.currentVisibleUrl(entry) || entry.requestedUrl
      )
    })
    contents.on('did-fail-load', (_event, code, message, validatedURL, isMainFrame) => {
      if (!isMainFrame || code === NAVIGATION_ABORTED_ERROR_CODE) return
      this.recordNavigationFailure(entry, code, message, validatedURL || entry.requestedUrl)
    })
    contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame) {
        entry.navigationRevision += 1
        if (
          entry.handoff?.status === 'waiting' &&
          siteAccessOrigin(_url) !== entry.handoff.origin
        ) {
          entry.handoff.status = 'site_changed'
          this.emitAgentState(entry.label, 'paused')
        }
        entry.visitActor =
          entry.nextActor && (!entry.nextActorUntil || entry.nextActorUntil >= performance.now())
            ? entry.nextActor
            : 'unknown'
        entry.nextActor = undefined
        entry.nextActorUntil = undefined
        this.agentApprovals.cancelLabel(entry.label)
        entry.navigationError = null
        entry.historyVisit = null
        entry.historyGeneration = this.history.generation
        if (!isInPlace) {
          if (entry.managedNavigationOwner && !entry.managedNavigationOwner.sawStart) {
            entry.managedNavigationOwner.sawStart = true
          } else {
            entry.managedNavigationOwner = null
            entry.activeNavigationToken += 1
          }
        }
      }
    })
    contents.on('did-finish-load', () => {
      void this.recordHistoryVisit(entry)
      this.updateVisibility(entry, entry.visible)
    })
    this.tabs.add(entry, requiredLabel(input.ownerLabel ?? label))
    this.entries.set(label, entry)
    // Register the host before loading so renderer attachment can complete independently.
    // Agent open requests must await waitForNavigation before inspecting this document.
    await this.load(entry, entry.requestedUrl as string)
    return this.state(label)
  }

  setRightPanelShortcut(windowLabel: string, key: string | null): void {
    if (key) this.rightPanelShortcuts.set(windowLabel, normalizeKeybinding(key))
    else this.rightPanelShortcuts.delete(windowLabel)
  }

  clearRightPanelShortcutForWindow(windowLabel: string): void {
    this.rightPanelShortcuts.delete(windowLabel)
  }

  private async openExisting(
    entry: BrowserEntry,
    input: BrowserOpenInput
  ): Promise<BrowserPageState> {
    entry.bounds = validBounds(input.bounds)
    this.updateVisibility(entry, input.visible)
    entry.rightWorkspacePanel = input.rightWorkspacePanel ?? entry.rightWorkspacePanel
    entry.pageFindEnabled = input.pageFindEnabled ?? entry.pageFindEnabled
    if (input.navigateExisting && entry.contents.getURL() !== input.url) {
      if (!this.agentActive.has(entry.label)) {
        entry.agentAttributed = input.source === 'agent' || input.agentAttributed === true
        entry.nextActor = entry.agentAttributed ? 'agent' : 'user'
        entry.nextActorUntil = undefined
      }
      const url = validBrowserUrl(input.url)
      entry.requestedUrl = url
      entry.requestedUrlOwner = undefined
      await this.load(entry, url)
    }
    return this.state(entry.label)
  }

  setBounds(label: string, bounds: BrowserBounds, visible: boolean): void {
    const entry = this.required(label)
    entry.bounds = validBounds(bounds)
    if (entry.visible !== visible) this.updateVisibility(entry, visible)
  }

  private updateVisibility(entry: BrowserEntry, visible: boolean) {
    entry.visible = visible
    this.tabs.setVisible(entry, visible)
    let limit = 0
    try {
      limit = this.profile.display().memoryLimit
    } catch {
      /* Keep tabs awake when preferences are unavailable. */
    }
    this.lifecycle.changed(entry, this.entries.size, limit)
  }

  wakeTab(label: string) {
    const entry = this.entries.get(label)
    if (entry) return this.lifecycle.wake(entry)
  }

  async setDisplay(patch: Partial<BrowserDisplayOptions>) {
    const next = await this.profile.setDisplay(patch)
    if (!next.memoryLimit) this.lifecycle.disable()
    this.emit('display-changed', {})
    return next
  }

  async saveBookmark(bookmark: Partial<BrowserBookmark>) {
    const saved = await this.profile.saveBookmark(bookmark)
    this.emit('bookmarks-changed', {})
    return saved
  }

  async removeBookmark(id: string) {
    const removed = await this.profile.removeBookmark(id)
    if (removed) this.emit('bookmarks-changed', {})
    return removed
  }

  setAnnotationActivity(label: string, active: boolean) {
    const entry = this.entries.get(label)
    if (entry) entry.annotating = active
  }

  markFormEdited(contentsId: number) {
    const label = this.labelForContentsId(contentsId)
    const entry = label ? this.entries.get(label) : undefined
    if (!entry || entry.contents.id !== contentsId || entry.contents.isDestroyed()) return
    entry.dirty = true
    const history = entry.contents.navigationHistory
    const activeIndex = history.getActiveIndex()
    const url = entry.contents.getURL()
    const hadDirtyHistory = entry.dirtyHistory !== undefined && !entry.dirtyHistory.empty
    if (activeIndex >= 0 && url) {
      const logicalIndex = (entry.dirtyHistoryOffset ?? 0) + activeIndex
      ;(entry.dirtyHistory ??= new DirtyHistoryIndex()).set(logicalIndex, url)
      if (activeIndex !== entry.lastHistoryIndex) {
        entry.pendingRestoredHistory = { index: logicalIndex, url, frame: entry.contents.mainFrame }
      }
    }
    if (!hadDirtyHistory) entry.dirtyHistory?.observe(history, activeIndex)
  }

  noteNavigationCommitted(contentsId: number, backForward: boolean) {
    const label = this.labelForContentsId(contentsId)
    const entry = label ? this.entries.get(label) : undefined
    if (!entry || entry.contents.id !== contentsId || entry.contents.isDestroyed()) return
    const activeIndex = entry.contents.navigationHistory.getActiveIndex()
    const url = entry.contents.getURL()
    if (activeIndex < 0 || !url) return
    const logicalIndex = (entry.dirtyHistoryOffset ?? 0) + activeIndex
    if (backForward) {
      if (entry.dirtyHistory?.get(logicalIndex) === url) {
        entry.dirty = true
        if (activeIndex !== entry.lastHistoryIndex) {
          entry.pendingRestoredHistory = {
            index: logicalIndex,
            url,
            frame: entry.contents.mainFrame,
          }
        }
      }
      return
    }
    if (entry.pendingRestoredHistory?.index === logicalIndex) {
      entry.pendingRestoredHistory = undefined
    }
    if (!entry.dirty || activeIndex !== entry.lastHistoryIndex) {
      entry.dirtyHistory?.delete(logicalIndex)
      if (entry.dirtyHistory?.empty) entry.dirtyHistory = undefined
    }
  }

  setFindOpen(label: string, open: boolean, enabled: boolean): void {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry) return
    entry.pageFindEnabled = enabled
    entry.findOpen = enabled && open
  }

  guestIdentity(label: string): number | null {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return null
    return entry.contents.id
  }

  navigationToken(label: string): number | null {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return null
    return entry.activeNavigationToken
  }

  async navigate(
    label: string,
    url: string,
    options?: { signal?: AbortSignal; deadlineEpochMs?: number; actor?: BrowserHistoryActor }
  ): Promise<void> {
    const entry = this.required(label)
    const normalizedUrl = validBrowserUrl(url)
    if (options?.signal?.aborted) throw new Error('Browser operation cancelled')
    if (options?.deadlineEpochMs !== undefined && performance.now() >= options.deadlineEpochMs) {
      throw new Error('Timed out waiting for embedded browser navigation')
    }
    const callOwner = Symbol('navigate-requested-url')
    entry.requestedUrl = normalizedUrl
    entry.nextActor = options?.actor ?? 'user'
    entry.nextActorUntil = undefined
    entry.agentAttributed = entry.nextActor === 'agent'
    entry.requestedUrlOwner = callOwner
    try {
      await this.load(entry, normalizedUrl, options)
    } catch (error) {
      if (entry.requestedUrlOwner === callOwner) {
        entry.requestedUrl = this.currentVisibleUrl(entry)
        entry.requestedUrlOwner = undefined
      }
      throw error
    }
    // Browser lifecycle events are not guaranteed to reach the renderer when
    // a preserved panel is hidden and shown again. Publish the authoritative
    // post-navigation state so bridge-driven navigation always updates its UI.
    this.emitPageState(entry)
  }

  async waitForNavigation(label: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    const entry = this.required(label)
    const deadline = performance.now() + timeoutMs
    const message = 'Timed out waiting for the requested browser document'
    const remaining = () => {
      if (signal?.aborted) throw new Error('Browser operation cancelled')
      const left = Math.ceil(deadline - performance.now())
      if (left <= 0) throw new Error(message)
      return left
    }
    let completion: Promise<void>
    do {
      completion = entry.navigationCompletion
      await withTimeout(completion, remaining(), message, signal)
    } while (completion !== entry.navigationCompletion)
    await waitForState(
      () => {
        if (signal?.aborted) throw new Error('Browser operation cancelled')
        if (entry.contents.isDestroyed()) throw new Error('Browser closed during navigation')
        if (entry.navigationError) throw new Error(entry.navigationError.message)
        return (
          !entry.contents.isLoadingMainFrame() &&
          this.currentVisibleUrl(entry) === entry.requestedUrl
        )
      },
      remaining(),
      message
    )
  }

  backgroundThrottling(label: string): boolean {
    return this.required(label).contents.getBackgroundThrottling()
  }

  markInteraction(label: string, actor: BrowserHistoryActor = 'agent') {
    const entry = this.entries.get(label)
    if (!entry) return
    entry.nextActor = actor
    entry.nextActorUntil = performance.now() + 1500
    entry.agentAttributed = actor === 'agent'
  }

  reload(label: string, ignoreCache = false, actor: BrowserHistoryActor = 'user'): void {
    this.markInteraction(label, actor)
    const contents = this.required(label).contents
    if (ignoreCache && typeof contents.reloadIgnoringCache === 'function') {
      contents.reloadIgnoringCache()
      return
    }
    contents.reload()
  }

  private handleEmbeddedBrowserShortcut(
    entry: BrowserEntry,
    shortcut: ResolvedEmbeddedBrowserShortcut
  ): void {
    switch (shortcut.kind) {
      case 'reload':
        if (this.currentVisibleUrl(entry) || entry.requestedUrl) {
          this.reload(entry.label, shortcut.ignoreCache)
        }
        return
      case 'go-back':
        this.goBack(entry.label)
        return
      case 'go-forward':
        this.goForward(entry.label)
        return
      case 'print':
        if (this.currentVisibleUrl(entry)) {
          void printWebContents(entry.contents).catch(error =>
            console.warn('[browser-print] Print failed:', error)
          )
        }
        return
      case 'emit':
        this.emit('browser-shortcut-request', {
          label: entry.label,
          nativeLabel: entry.nativeLabel,
          action: shortcut.action,
        })
        if (shortcut.focusHost) entry.contents.hostWebContents?.focus()
        return
    }
  }

  async reloadAndWait(label: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    const entry = this.required(label)
    const contents = entry.contents
    if (signal?.aborted) throw new Error('Browser operation cancelled')
    if (contents.isDestroyed()) throw new Error('Browser closed during reload')
    const token = ++entry.activeNavigationToken
    entry.managedNavigationOwner = { token, sawStart: false }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        contents.removeListener('did-start-navigation', onDidStartNavigation)
        contents.removeListener('did-finish-load', onFinish)
        contents.removeListener('did-fail-load', onFail)
        contents.removeListener('did-fail-provisional-load', onFail)
        contents.removeListener('destroyed', onDestroyed)
        signal?.removeEventListener('abort', onAbort)
        if (entry.managedNavigationOwner?.token === token) {
          entry.managedNavigationOwner = null
        }
      }
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve()
      }
      const onDidStartNavigation = (
        _event: unknown,
        _url: string,
        isInPlace: boolean,
        isMainFrame: boolean
      ) => {
        if (!isMainFrame || isInPlace) return
        if (entry.activeNavigationToken !== token) {
          finish(new Error('Embedded browser reload was superseded by another navigation'))
        }
      }
      const onFinish = () => {
        if (entry.activeNavigationToken !== token) {
          finish(new Error('Embedded browser reload was superseded by another navigation'))
          return
        }
        finish()
      }
      const onFail = (
        _event: unknown,
        code: number,
        message: string,
        _url: string,
        isMainFrame: boolean
      ) => {
        if (!isMainFrame) return
        if (code === NAVIGATION_ABORTED_ERROR_CODE) {
          finish(new Error('Embedded browser reload was superseded or aborted'))
          return
        }
        finish(new Error(message || `Reload failed with error code ${code}`))
      }
      const onDestroyed = () => finish(new Error('Browser closed during reload'))
      const onAbort = () => {
        if (entry.activeNavigationToken === token && !contents.isDestroyed()) {
          contents.stop()
        }
        finish(new Error('Browser operation cancelled'))
      }
      const timer = setTimeout(() => {
        if (entry.activeNavigationToken === token && !contents.isDestroyed()) {
          contents.stop()
        }
        finish(new Error('Timed out waiting for embedded browser reload'))
      }, timeoutMs)

      contents.on('did-start-navigation', onDidStartNavigation)
      contents.on('did-finish-load', onFinish)
      contents.on('did-fail-load', onFail)
      contents.on('did-fail-provisional-load', onFail)
      contents.on('destroyed', onDestroyed)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.markInteraction(label)
      contents.reload()
    })
  }

  stopFromToolbar(label: string) {
    const entry = this.required(label)
    if (this.agentActive.has(entry.label)) this.setAgentControlPaused(entry.label, true)
    entry.activeNavigationToken++
    entry.managedNavigationOwner = null
    entry.requestedUrlOwner = undefined
    entry.requestedUrl = this.currentVisibleUrl(entry)
    entry.nextActor = undefined
    entry.contents.stop()
    this.emitPageState(entry)
  }

  stopNavigation(label: string, expectedToken?: number, expectedGuestId?: number): void {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return
    if (expectedGuestId !== undefined && entry.contents.id !== expectedGuestId) return
    if (expectedToken !== undefined && entry.activeNavigationToken !== expectedToken) return
    entry.contents.stop()
  }

  historyTargetUrl(label: string, direction: 'back' | 'forward'): string | null {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return null
    const history = entry.contents.navigationHistory
    const canMove = direction === 'back' ? history.canGoBack() : history.canGoForward()
    if (!canMove) return null
    const activeIndex = history.getActiveIndex()
    const targetIndex = activeIndex + (direction === 'back' ? -1 : 1)
    if (targetIndex < 0) return null
    const target = history.getEntryAtIndex(targetIndex)
    return typeof target?.url === 'string' && target.url ? target.url : null
  }

  async navigateHistoryAndWait(
    label: string,
    direction: 'back' | 'forward',
    timeoutMs = 10_000,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) throw new Error('Browser operation cancelled')
    const entry = this.required(label)
    const contents = entry.contents
    if (contents.isDestroyed()) throw new Error('Browser closed during history navigation')
    const history = contents.navigationHistory
    const canMove = direction === 'back' ? history.canGoBack() : history.canGoForward()
    if (!canMove) throw new Error('No history entry in that direction.')
    const targetUrl = this.historyTargetUrl(label, direction)
    const token = ++entry.activeNavigationToken
    entry.managedNavigationOwner = { token, sawStart: false }
    const callOwner = Symbol('history-navigate-requested-url')
    if (targetUrl) {
      entry.requestedUrl = targetUrl
      entry.requestedUrlOwner = callOwner
    } else {
      entry.requestedUrlOwner = undefined
    }

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        let sawStart = false
        let sawCommit = false
        const cleanup = () => {
          clearTimeout(timer)
          if (entry.managedNavigationOwner?.token === token) {
            entry.managedNavigationOwner = null
          }
          contents.removeListener('did-start-navigation', onStart)
          contents.removeListener('did-navigate', onCommit)
          contents.removeListener('did-navigate-in-page', onInPageCommit)
          contents.removeListener('did-finish-load', onFinish)
          contents.removeListener('did-stop-loading', onStopLoading)
          contents.removeListener('did-fail-load', onFail)
          contents.removeListener('did-fail-provisional-load', onFail)
          contents.removeListener('destroyed', onDestroyed)
          signal?.removeEventListener('abort', onAbort)
        }
        const finish = (error?: Error) => {
          if (settled) return
          settled = true
          cleanup()
          if (error) reject(error)
          else resolve()
        }
        const onStart = (
          _event: unknown,
          _url: string,
          isInPlace: boolean,
          isMainFrame: boolean
        ) => {
          if (!isMainFrame || isInPlace) return
          if (entry.activeNavigationToken !== token) {
            finish(new Error('Embedded browser history navigation was superseded'))
            return
          }
          sawStart = true
        }
        const onCommit = () => {
          if (entry.activeNavigationToken !== token) {
            finish(new Error('Embedded browser history navigation was superseded'))
            return
          }
          sawCommit = true
          // BFCache restores commit without a subsequent did-finish-load when main frame is already idle.
          if (!contents.isLoadingMainFrame()) finish()
        }
        const onInPageCommit = (_event: unknown, _url: string, isMainFrame: boolean) => {
          if (!isMainFrame) return
          if (entry.activeNavigationToken !== token) {
            finish(new Error('Embedded browser history navigation was superseded'))
            return
          }
          finish()
        }
        const onFinish = () => {
          if (!sawCommit && !sawStart) return
          if (entry.activeNavigationToken !== token) {
            finish(new Error('Embedded browser history navigation was superseded'))
            return
          }
          finish()
        }
        const onStopLoading = () => {
          if (!sawCommit) return
          if (entry.activeNavigationToken !== token) {
            finish(new Error('Embedded browser history navigation was superseded'))
            return
          }
          finish()
        }
        const onFail = (
          _event: unknown,
          code: number,
          message: string,
          failedUrl: string,
          isMainFrame: boolean
        ) => {
          if (!isMainFrame) return
          if (code === NAVIGATION_ABORTED_ERROR_CODE) {
            // Starting goBack()/goForward() while a previous page is still loading aborts the prior load
            // with ERR_ABORTED before our history navigation starts or for the old URL.
            if (!sawStart || (targetUrl && failedUrl && failedUrl !== targetUrl)) return
            finish(new Error('Embedded browser history navigation was superseded or aborted'))
            return
          }
          if (!sawStart && targetUrl && failedUrl && failedUrl !== targetUrl) return
          finish(new Error(message || `History navigation failed with error code ${code}`))
        }
        const onDestroyed = () => finish(new Error('Browser closed during history navigation'))
        const onAbort = () => {
          if (entry.activeNavigationToken === token && !contents.isDestroyed()) {
            contents.stop()
          }
          finish(new Error('Browser operation cancelled'))
        }
        const timer = setTimeout(() => {
          if (entry.activeNavigationToken === token && !contents.isDestroyed()) {
            contents.stop()
          }
          finish(new Error('Timed out waiting for embedded browser history navigation'))
        }, timeoutMs)

        contents.on('did-start-navigation', onStart)
        contents.on('did-navigate', onCommit)
        contents.on('did-navigate-in-page', onInPageCommit)
        contents.on('did-finish-load', onFinish)
        contents.on('did-stop-loading', onStopLoading)
        contents.on('did-fail-load', onFail)
        contents.on('did-fail-provisional-load', onFail)
        contents.on('destroyed', onDestroyed)
        signal?.addEventListener('abort', onAbort, { once: true })
        this.markInteraction(label, 'agent')
        if (direction === 'back') history.goBack()
        else history.goForward()
      })
    } catch (error) {
      if (entry.requestedUrlOwner === callOwner) {
        entry.requestedUrl = this.currentVisibleUrl(entry)
        entry.requestedUrlOwner = undefined
      }
      throw error
    }
    if (entry.requestedUrlOwner === callOwner) {
      entry.requestedUrlOwner = undefined
    }
  }

  goBack(label: string, actor: BrowserHistoryActor = 'user'): void {
    this.markInteraction(label, actor)
    const contents = this.required(label).contents
    if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack()
  }

  goForward(label: string, actor: BrowserHistoryActor = 'user'): void {
    this.markInteraction(label, actor)
    const contents = this.required(label).contents
    if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward()
  }

  setZoom(label: string, scaleFactor: number): void {
    if (!Number.isFinite(scaleFactor) || scaleFactor < 0.25 || scaleFactor > 5) {
      throw new Error('Browser zoom factor is invalid')
    }
    this.required(label).contents.setZoomFactor(scaleFactor)
  }

  async setDeviceMetrics(label: string, metrics: BrowserDeviceMetrics | null): Promise<void> {
    await this.required(label).deviceMetrics.set(metrics)
  }

  setViewportObserver(
    label: string,
    observerId: string,
    windowLabel: string,
    observed: boolean
  ): void {
    const key = requiredLabel(label)
    const observers = this.viewportObservers.get(key)
    if (observed) {
      const active = observers ?? new Map<string, string>()
      active.set(observerId, windowLabel)
      this.viewportObservers.set(key, active)
    } else if (
      observers?.get(observerId) === windowLabel &&
      observers.delete(observerId) &&
      observers.size === 0
    ) {
      this.viewportObservers.delete(key)
      this.viewportResizes
        .get(key)
        ?.finish(new Error('Browser viewport controls detached during resize'))
    }
  }

  clearViewportObserversForWindow(windowLabel: string): void {
    for (const [label, observers] of this.viewportObservers) {
      for (const [observerId, ownerWindow] of observers) {
        if (ownerWindow === windowLabel)
          this.setViewportObserver(label, observerId, windowLabel, false)
      }
    }
  }

  async requestViewportResize(
    label: string,
    size: BrowserViewportSize | null,
    signal: AbortSignal
  ): Promise<BrowserViewportSize> {
    const entry = this.required(label)
    const key = entry.label
    if (!this.viewportObservers.get(key)?.size) {
      throw new Error(
        'Browser viewport controls are detached. Open the browser tab before resizing.'
      )
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    deadline.throwIfAborted()
    this.viewportResizes.get(key)?.finish(new BrowserViewportResizeSupersededError())
    const request = { id: randomUUID(), label: key, nativeLabel: entry.nativeLabel, size }
    return new Promise((resolve, reject) => {
      const cancel = () => finish(new Error('Browser viewport resize was cancelled or timed out'))
      const finish = (result: BrowserViewportSize | Error) => {
        if (this.viewportResizes.get(key)?.request !== request) return
        this.viewportResizes.delete(key)
        deadline.removeEventListener('abort', cancel)
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      this.viewportResizes.set(key, { request, finish })
      deadline.addEventListener('abort', cancel, { once: true })
      this.emit('resize-request', { ...request })
    })
  }

  async completeViewportResize(label: string, id: string, error?: string): Promise<void> {
    const key = requiredLabel(label)
    const pending = this.viewportResizes.get(key)
    if (!pending || pending.request.id !== id) return
    if (error) {
      pending.finish(new Error(error))
      return
    }
    try {
      const entry = this.required(key)
      const { size, nativeLabel } = pending.request
      let viewport: BrowserViewportSize | null = null
      await waitForState(
        async () => {
          if (this.viewportResizes.get(key) !== pending) return true
          const measured = (await this.evaluate(
            key,
            '({ width: window.innerWidth, height: window.innerHeight })',
            { readOnly: true }
          )) as BrowserViewportSize | null
          if (this.viewportResizes.get(key) !== pending) return true
          if (this.entries.get(key) !== entry || entry.nativeLabel !== nativeLabel) {
            throw new Error('Browser viewport changed before resize completed')
          }
          if (
            !measured ||
            !Number.isInteger(measured.width) ||
            !Number.isInteger(measured.height)
          ) {
            throw new Error('Could not read the actual browser viewport dimensions')
          }
          if (size && (measured.width !== size.width || measured.height !== size.height)) {
            throw new Error(
              `Browser viewport is ${measured.width}×${measured.height}, expected ${size.width}×${size.height}`
            )
          }
          viewport = measured
          if (size) return true
          const transform = entry.deviceMetrics.inputTransform()
          if (!transform) return false
          if (transform.emulated) throw new Error('Browser device settings changed during reset')
          if (!entry.visible) return true
          const zoom = entry.contents.getZoomFactor()
          return (
            Math.abs(measured.width - entry.bounds.width / zoom) <= 1 &&
            Math.abs(measured.height - entry.bounds.height / zoom) <= 1
          )
        },
        10_000,
        'Browser viewport did not return to the panel dimensions'
      )
      if (viewport) pending.finish(viewport)
    } catch (error) {
      pending.finish(error instanceof Error ? error : new Error(String(error)))
    }
  }

  async evaluate(
    label: string,
    expression: string,
    options: BrowserScriptEvaluationOptions = {}
  ): Promise<unknown> {
    // Hidden guests can execute Electron's script while leaving its isolated-world
    // reply Promise pending. Return the main-world result through Chromium instead.
    return this.required(label).scripts.evaluate(expression, options)
  }

  async withDebuggerSession<T>(label: string, operation: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return operation()
    return withDebuggerSession(entry.contents, () => operation())
  }

  async inspectUploadTarget(
    label: string,
    selector: string | null
  ): Promise<BrowserUploadTargetSnapshot> {
    const entry = this.required(label)
    const { contents } = entry
    const page = targetPage(entry)
    return withDebuggerSession(contents, async target => {
      const resolved = await resolveFileInputTarget(
        target,
        selector,
        currentChooser(contents, selector, tabDocumentId(entry))?.backendNodeId
      )
      if (this.required(label) !== entry || !sameTargetPage(page, targetPage(entry))) {
        throw approvalTargetChanged('The file input page changed during inspection.')
      }
      return {
        ...page,
        selector: resolved.selector,
        ...(resolved.multiple && { multiple: true }),
        backendNodeId: resolved.backendNodeId,
      }
    })
  }

  async uploadFiles(
    label: string,
    selector: string | null,
    files: string[],
    expectedTarget?: BrowserUploadTargetSnapshot,
    beforeCommit?: () => Promise<void | string[]>,
    beforeDispatch?: () => void
  ): Promise<{ selector: string }> {
    const entry = this.required(label)
    const { contents } = entry
    return withDebuggerSession(contents, async target => {
      const resolve = async () => {
        try {
          const resolved = await resolveFileInputTarget(
            target,
            selector,
            currentChooser(contents, selector, tabDocumentId(entry))?.backendNodeId
          )
          if (
            expectedTarget &&
            (this.required(label) !== entry ||
              !sameTargetPage(expectedTarget, targetPage(entry)) ||
              resolved.selector !== expectedTarget.selector ||
              resolved.backendNodeId !== expectedTarget.backendNodeId)
          ) {
            throw approvalTargetChanged('The approved file input or page changed.')
          }
          return resolved
        } catch (error) {
          if (!expectedTarget) throw error
          throw approvalTargetChanged(
            'The approved file input is no longer available or has changed.'
          )
        }
      }
      let resolved = await resolve()
      if (files.length > 1 && !resolved.multiple)
        throw new Error('The selected file input accepts a single file.')
      const committedFiles = (await beforeCommit?.()) ?? files
      if (expectedTarget) resolved = await resolve()
      if (committedFiles.length > 1 && !resolved.multiple)
        throw approvalTargetChanged('The file input no longer accepts multiple files.')
      beforeDispatch?.()
      await target.sendCommand('DOM.setFileInputFiles', {
        files: committedFiles,
        nodeId: resolved.nodeId,
      })
      return { selector: resolved.selector }
    })
  }

  stageApprovedUpload(
    file: ApprovedUploadFile,
    signal: AbortSignal
  ): Promise<ApprovedUploadSnapshot> {
    return this.approvedUploads.create(file, signal)
  }

  async inspectPointerTarget(label: string, point: { x: number; y: number }) {
    const entry = this.required(label)
    const { scale } = targetTransform(entry)
    return withDebuggerSession(entry.contents, target =>
      this.nativeClickTarget(entry, target, { x: point.x * scale, y: point.y * scale })
    )
  }

  async inspectNativeClickTarget(
    label: string,
    x: number,
    y: number
  ): Promise<BrowserNativeClickTargetSnapshot> {
    const entry = this.required(label)
    return withDebuggerSession(entry.contents, target =>
      this.nativeClickTarget(entry, target, nativeClickPoint(x, y))
    )
  }

  async clickAt(
    label: string,
    x: number,
    y: number,
    expectedTarget?: BrowserNativeClickTargetSnapshot,
    beforeDispatch?: () => void
  ): Promise<void> {
    const entry = this.required(label)
    const { contents } = entry
    const point = nativeClickPoint(x, y)
    const move = () => {
      contents.focus()
      contents.sendInputEvent({ type: 'mouseMove', ...point })
    }
    if (expectedTarget) {
      await withDebuggerSession(contents, async target => {
        const verify = async () => {
          try {
            const actual = await this.nativeClickTarget(entry, target, point)
            if (this.required(label) !== entry || !sameNativeClickTarget(actual, expectedTarget)) {
              throw approvalTargetChanged('The approved click target changed.')
            }
          } catch {
            throw approvalTargetChanged(
              'The approved click target is no longer available or has changed.'
            )
          }
        }
        await verify()
        beforeDispatch?.()
        this.assertNativeClickContext(label, entry, expectedTarget)
        move()
        // Hover or focus can change the hit target before the button events.
        await verify()
        beforeDispatch?.()
        this.assertNativeClickContext(label, entry, expectedTarget)
        this.markInteraction(label)
        await sendNativeClick(contents, point)
      })
      return
    }
    beforeDispatch?.()
    move()
    this.markInteraction(label)
    await sendNativeClick(contents, point)
  }

  private async nativeClickTarget(
    entry: BrowserEntry,
    target: { sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> },
    point: { x: number; y: number }
  ): Promise<BrowserNativeClickTargetSnapshot> {
    const page = targetPage(entry)
    const transform = targetTransform(entry)
    const resolved = await resolveNativeClickTarget(target, point, transform.scale)
    const snapshot = { ...page, ...transform, ...resolved }
    this.assertNativeClickContext(entry.label, entry, snapshot)
    return snapshot
  }

  private assertNativeClickContext(
    label: string,
    entry: BrowserEntry,
    expected: BrowserNativeClickTargetSnapshot
  ): void {
    if (
      this.required(label) !== entry ||
      !sameTargetPage(expected, targetPage(entry)) ||
      !sameClickTransform(expected, targetTransform(entry))
    ) {
      throw approvalTargetChanged('The approved click target or coordinate transform changed.')
    }
  }

  state(label: string): BrowserPageState {
    const entry = this.required(label)
    const contents = entry.contents
    const currentUrl = contents.getURL()
    const visibleCurrentUrl =
      currentUrl === entry.previewDisplayUrl && entry.previewSourceUrl
        ? entry.previewSourceUrl
        : currentUrl
    const pendingUrl =
      entry.requestedUrl && entry.requestedUrl !== visibleCurrentUrl && !entry.navigationError
        ? entry.requestedUrl
        : null
    const purpose = this.tabs.byGuest(contents.id)?.purpose
    return {
      label: entry.label,
      ...(entry.suspended
        ? { activity: 'suspended' as const }
        : purpose && purpose !== 'user'
          ? { activity: purpose }
          : {}),
      documentId: tabDocumentId(entry),
      ...(entry.media && { media: entry.media }),
      nativeLabel: entry.nativeLabel,
      title: contents.getTitle() || null,
      url: pendingUrl || visibleCurrentUrl || entry.requestedUrl,
      isLoading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      visible: entry.visible,
      navigationError: entry.navigationError,
    }
  }

  async importBrowserData(kind: string, rows: unknown) {
    if (!Array.isArray(rows) || rows.length > 5000) throw new Error('Invalid import batch')
    const items = rows.filter(
      item =>
        item &&
        typeof item.url === 'string' &&
        item.url.length <= 8192 &&
        (item.title == null || (typeof item.title === 'string' && item.title.length <= 512)) &&
        (item.folder == null || (typeof item.folder === 'string' && item.folder.length <= 256))
    )
    if (kind === 'bookmarks') {
      const saved = await this.profile.importBookmarks(items)
      if (saved) this.emit('bookmarks-changed', {})
      return saved
    }
    if (kind === 'history') return this.history.importVisits(items)
    throw new Error('Unknown import category')
  }

  allowSiteSuggestions(label: string) {
    const page = this.approvalPage(label)
    const origin = page && siteAccessOrigin(page.url)
    try {
      return !!origin && this.profile.rule(origin, 'annotations') === 'allow'
    } catch {
      return false
    }
  }

  attachAnnotationImage(label: string, dataUrl: string) {
    const entry = this.required(label)
    prepareDraftImage(entry, dataUrl, id =>
      this.emit('draft-image', {
        label: entry.label,
        nativeLabel: entry.nativeLabel,
        documentId: tabDocumentId(entry),
        id,
      })
    )()
  }

  takeDraftImage(label: string, id: string) {
    return takeDraftImage(this.required(label), id)
  }

  setMuted(label: string, muted: boolean) {
    const entry = this.required(label)
    entry.contents.setAudioMuted(muted)
    entry.media = {
      camera: false,
      microphone: false,
      audible: entry.contents.isCurrentlyAudible(),
      ...entry.media,
      muted,
    }
    this.emitPageState(entry)
  }

  recordDeviceGrant(contents: WebContents, keys: readonly SitePermission[]) {
    if (contents.isDestroyed()) return
    const mediaKeys = keys.filter(
      (key): key is 'camera' | 'microphone' => key === 'camera' || key === 'microphone'
    )
    if (!mediaKeys.length) return
    let granted = this.grantedDevices.get(contents)
    if (!granted) {
      granted = new Set()
      this.grantedDevices.set(contents, granted)
      if (!this.observedGrantedContents.has(contents)) {
        this.observedGrantedContents.add(contents)
        contents.once('destroyed', () => this.grantedDevices.delete(contents))
        // Clear authoritative grants only on committed navigation or crash, not non-committing did-start-navigation.
        contents.on('did-navigate', () => {
          this.grantedDevices.delete(contents)
        })
        contents.on('render-process-gone', () => {
          this.grantedDevices.delete(contents)
        })
      }
    }
    for (const key of mediaKeys) granted.add(key)
  }

  setMediaActivity(id: number, camera: boolean, microphone: boolean, frameId = 0) {
    const label = this.labelForContentsId(id)
    if (!label) {
      const standalone = standaloneBrowserWindowContents(id)
      if (!standalone || standalone.isDestroyed()) return
      let frames = this.standaloneCaptures.get(standalone)
      if (!frames) {
        if (!camera && !microphone) return
        frames = new Map()
        this.standaloneCaptures.set(standalone, frames)
        if (!this.observedStandaloneContents.has(standalone)) {
          this.observedStandaloneContents.add(standalone)
          standalone.once('destroyed', () => this.standaloneCaptures.delete(standalone))
          standalone.on('did-navigate', () => {
            this.standaloneCaptures.delete(standalone)
          })
          standalone.on('render-process-gone', () => {
            this.standaloneCaptures.delete(standalone)
          })
        }
      }
      if (camera || microphone) frames.set(frameId, { camera, microphone })
      else frames.delete(frameId)
      if (!frames.size) this.standaloneCaptures.delete(standalone)
      return
    }
    const entry = this.required(label)
    if (!camera && !microphone && !entry.mediaFrames?.has(frameId)) return
    const frames = (entry.mediaFrames ??= new Map())
    if (camera || microphone) frames.set(frameId, { camera, microphone })
    else {
      frames.delete(frameId)
      if (!frames.size) entry.mediaFrames = undefined
    }
    let activeCamera = false
    let activeMicrophone = false
    for (const state of frames.values()) {
      if (state.camera) activeCamera = true
      if (state.microphone) activeMicrophone = true
    }
    if (
      Boolean(entry.media?.camera) === activeCamera &&
      Boolean(entry.media?.microphone) === activeMicrophone
    )
      return
    if (activeCamera || activeMicrophone) this.capturing.add(entry)
    else this.capturing.delete(entry)
    entry.media = {
      audible: entry.contents.isCurrentlyAudible(),
      muted: entry.contents.isAudioMuted(),
      camera: activeCamera,
      microphone: activeMicrophone,
    }
    this.emitPageState(entry)
  }

  private revokeDeviceInContents(contents: WebContents, permission: 'camera' | 'microphone') {
    if (contents.isDestroyed()) return
    const frames = contents.mainFrame?.framesInSubtree
    if (frames?.length) {
      for (const frame of frames) {
        if (!frame.isDestroyed()) frame.send('wework:browser-revoke-device', permission)
      }
      return
    }
    contents.send('wework:browser-revoke-device', permission)
  }

  async setSiteRule(rule: BrowserRule) {
    const rules = await this.profile.setRule(rule)
    const permission = rule.permission
    if ((permission === 'camera' || permission === 'microphone') && rule.decision !== 'allow') {
      const scope = rule.origin === '*' ? '*' : siteOrigin(rule.origin)
      for (const grant of this.activeCaptures()) {
        if (
          permission === grant.permission &&
          (scope === '*' || scope === grant.origin) &&
          this.profile.rule(grant.origin, permission) !== 'allow'
        )
          grant.revoke()
      }
    }
    return rules
  }

  private *activeCaptures() {
    const emitted = new Map<WebContents, Set<'camera' | 'microphone'>>()
    const mark = (contents: WebContents, permission: 'camera' | 'microphone') => {
      let seen = emitted.get(contents)
      if (!seen) {
        seen = new Set()
        emitted.set(contents, seen)
      }
      if (seen.has(permission)) return false
      seen.add(permission)
      return true
    }
    for (const entry of this.capturing) {
      if (entry.contents.isDestroyed()) continue
      const origin = siteOrigin(entry.contents.getURL())
      if (!origin) continue
      for (const permission of ['camera', 'microphone'] as const) {
        if (entry.media?.[permission] && mark(entry.contents, permission))
          yield {
            origin,
            permission,
            revoke: () => this.revokeDeviceInContents(entry.contents, permission),
          }
      }
    }
    for (const [standalone, frames] of this.standaloneCaptures) {
      if (standalone.isDestroyed()) {
        this.standaloneCaptures.delete(standalone)
        continue
      }
      const origin = siteOrigin(standalone.getURL())
      if (!origin) continue
      let camera = false
      let microphone = false
      for (const state of frames.values()) {
        if (state.camera) camera = true
        if (state.microphone) microphone = true
      }
      for (const permission of ['camera', 'microphone'] as const) {
        if (
          ((permission === 'camera' && camera) || (permission === 'microphone' && microphone)) &&
          mark(standalone, permission)
        ) {
          yield {
            origin,
            permission,
            revoke: () => this.revokeDeviceInContents(standalone, permission),
          }
        }
      }
    }
    // Authoritative main-process device grants ensure a page cannot evade revocation by spoofing media-state IPC.
    for (const [contents, permissions] of this.grantedDevices) {
      if (contents.isDestroyed()) {
        this.grantedDevices.delete(contents)
        continue
      }
      const origin = siteOrigin(contents.getURL())
      if (!origin) continue
      for (const permission of permissions) {
        if (mark(contents, permission)) {
          yield {
            origin,
            permission,
            revoke: () => this.revokeDeviceInContents(contents, permission),
          }
        }
      }
    }
  }

  webContents(label: string) {
    return this.required(label).contents
  }

  consoleEntries(label: string, options: Record<string, unknown>) {
    return this.required(label).console.read(options)
  }

  relabel(fromLabel: string, toLabel: string, ownerLabel?: string): void {
    const entry = this.required(fromLabel)
    const target = requiredLabel(toLabel)
    if (this.entries.has(target)) throw new Error(`Browser label already exists: ${target}`)
    const attached = this.attachedContents.get(entry.label)
    const targetAttached = this.attachedContents.get(target)
    if (
      attached &&
      targetAttached &&
      attached.id !== targetAttached.id &&
      !targetAttached.isDestroyed()
    ) {
      targetAttached.close()
    }
    this.attachedContents.delete(entry.label)
    if (attached && !attached.isDestroyed()) this.attachedContents.set(target, attached)
    this.tabs.moveSelection(entry.label, target)
    if (this.agentControlPaused.delete(entry.label)) this.agentControlPaused.add(target)
    this.viewportResizes.get(entry.label)?.finish(new Error('Browser tab moved during resize'))
    this.agentApprovals.cancelLabel(entry.label)
    this.downloads.relabel(entry.label, target)
    this.entries.delete(entry.label)
    entry.label = target
    this.tabs.move(entry, ownerLabel ?? target)
    this.entries.set(target, entry)
    this.onLabelChanged?.(fromLabel, target)
    this.expiredAgentOperations.delete(fromLabel)
    this.emitAgentApprovalClosed(fromLabel)
    const cursorState = this.agentCursorStates.get(fromLabel)
    if (cursorState) {
      this.agentCursorStates.delete(fromLabel)
      this.agentCursorStates.set(target, cursorState)
    }
    const arrivedSequence = this.agentCursorArrivals.get(fromLabel)
    if (arrivedSequence !== undefined) {
      this.agentCursorArrivals.delete(fromLabel)
      this.agentCursorArrivals.set(target, arrivedSequence)
    }
    this.cancelAgentCursorArrivalWaiters(fromLabel)
    this.clearAgentCursorHide(fromLabel)
    if (cursorState && !this.agentActive.has(fromLabel)) this.scheduleAgentCursorHide(target)
    if (this.agentActive.delete(fromLabel)) this.agentActive.add(target)
    if (this.agentControlPaused.has(target)) this.emitAgentState(target, 'paused')
    if (attached && !attached.isDestroyed()) this.resolveAttachmentWaiters(target, attached)
  }

  setActiveTab(baseLabel: string, activeLabel: string | null, foreground = false): void {
    const normalizedBaseLabel = requiredLabel(baseLabel)
    if (foreground) this.tabs.foregroundOwner = normalizedBaseLabel
    if (activeLabel === null) return
    const normalizedActiveLabel = requiredLabel(activeLabel)
    const previous = this.entries.get(this.activeLabel(normalizedBaseLabel))
    this.tabs.select(normalizedBaseLabel, normalizedActiveLabel)
    const next = this.entries.get(normalizedActiveLabel)
    // A retained task can change its selection while its entire pane is hidden.
    if (foreground && next) this.updateVisibility(next, true)
    if (previous && previous !== next) this.updateVisibility(previous, false)
  }

  activeLabel(baseLabel: string): string {
    const normalizedBaseLabel = requiredLabel(baseLabel)
    return this.tabs.selected(
      normalizedBaseLabel === 'workspace-browser'
        ? (this.tabs.foregroundOwner ?? normalizedBaseLabel)
        : normalizedBaseLabel
    )
  }

  has(label: string): boolean {
    return this.entries.has(requiredLabel(label))
  }

  isAgentControlPaused(label: string): boolean {
    return this.agentControlPaused.has(requiredLabel(label))
  }

  handoff(label: string) {
    return this.entries.get(label)?.handoff?.status
  }

  privacyRevision(label: string) {
    return this.entries.get(label)?.privacyRevision
  }

  startHandoff(label: string) {
    const entry = this.required(label)
    this.downloads.revokeWatch(entry.nativeLabel)
    entry.agentAttributed = false
    const record = this.tabs.byGuest(entry.contents.id)
    entry.handoff = {
      origin: siteAccessOrigin(entry.contents.getURL()),
      status: 'waiting',
      previous: record?.purpose ?? 'user',
    }
    if (record) this.tabs.setPurpose(record, 'handoff')
    this.emitPageState(entry)
    entry.privacyRevision = (entry.privacyRevision ?? 0) + 1
    entry.historyVisit = null
    entry.console.setPrivate(true)
    this.setAgentControlPaused(label, true)
    this.agentApprovals.cancelLabel(label)
  }

  setAgentControlPaused(label: string, paused: boolean, cancelHandoff = false): void {
    const normalizedLabel = requiredLabel(label)
    const entry = this.entries.get(normalizedLabel)
    if (entry?.handoff) {
      if (!paused) {
        const record = this.tabs.byGuest(entry.contents.id)
        if (record)
          this.tabs.setPurpose(record, entry.handoff.previous === 'user' ? 'user' : 'deliverable')
        entry.handoff = undefined
        entry.console.setPrivate(false)
        entry.navigationRevision++
        this.emitPageState(entry)
        entry.privacyRevision = (entry.privacyRevision ?? 0) + 1
      } else if (cancelHandoff) {
        this.passwordGuard?.release(entry.contents)
        entry.handoff.status = 'cancelled'
      }
    }
    if (paused) this.agentControlPaused.add(normalizedLabel)
    else this.agentControlPaused.delete(normalizedLabel)
    this.emitAgentState(normalizedLabel, paused ? 'paused' : 'idle')
  }

  approvalPage(label: string): (BrowserTargetPage & { title: string | null }) | null {
    const entry = this.entries.get(requiredLabel(label))
    if (!entry || entry.contents.isDestroyed()) return null
    return { ...targetPage(entry), title: entry.contents.getTitle() || null }
  }

  registerAgentApproval(
    label: string,
    action: string,
    result: Record<string, unknown>,
    pageContext?: BrowserAgentApprovalPageContext,
    operationDeadline?: number
  ) {
    const normalizedLabel = requiredLabel(label)
    const page = pageContext ? null : this.approvalPage(normalizedLabel)
    return this.agentApprovals.register(
      normalizedLabel,
      action,
      result,
      pageContext ?? {
        pageUrl: page?.url,
        pageTitle: page?.title,
      },
      operationDeadline
    )
  }

  waitForAgentApproval(
    label: string,
    approvalId: string,
    signal: AbortSignal
  ): Promise<BrowserApprovalDecision> {
    return this.agentApprovals.wait(requiredLabel(label), approvalId, signal)
  }

  resolveAgentApproval(label: string, approvalId: string, approved: boolean): void {
    this.agentApprovals.resolve(requiredLabel(label), approvalId, approved)
  }

  agentApprovalStates() {
    const approvals = this.agentApprovals.activeByLabel()
    const labels = new Set([
      ...approvals.keys(),
      ...this.agentControlPaused,
      ...this.expiredAgentOperations.keys(),
    ])
    return [...labels].map(label => {
      const paused = this.agentControlPaused.has(label)
      const pending = paused ? undefined : approvals.get(label)
      const approval = pending?.approval ?? null
      const expired = !paused && !approval ? this.expiredAgentOperations.get(label) : undefined
      if (expired) {
        return {
          label,
          status: 'needs_user' as const,
          action: expired.action,
          target: expired.target,
          message: expired.message,
          errorCode: 'approval_expired',
          approval: null,
          createdAtUnixMs: expired.createdAtUnixMs,
        }
      }
      return {
        label,
        status: paused ? ('paused' as const) : ('needs_user' as const),
        ...(this.handoff(label) ? { handoff: this.handoff(label) } : {}),
        action: approval?.actionKind ?? null,
        target: null,
        message: approval?.reason ?? null,
        errorCode: approval ? 'approval_required' : null,
        approval,
        createdAtUnixMs: pending?.createdAtUnixMs ?? Date.now(),
      }
    })
  }

  emitAgentStepStarted(label: string, operation: { action: string; target: string | null }): void {
    const expired = this.expiredAgentOperations.get(label)
    if (expired?.action !== operation.action || expired.target !== operation.target) return
    // Only an actual retry needs another notification during a batch.
    this.emitAgentState(label, this.agentActive.has(label) ? 'running' : 'idle', {
      ...operation,
      startedOperation: operation,
    })
  }

  emitAgentState(
    label: string,
    status: 'idle' | 'running' | 'paused' | 'needs_user' | 'error',
    detail: {
      action?: string | null
      target?: string | null
      message?: string | null
      errorCode?: string | null
      startedOperation?: { action: string; target: string | null }
    } = {}
  ): void {
    const normalizedLabel = requiredLabel(label)
    if (this.agentControlPaused.has(normalizedLabel)) status = 'paused'
    const expired = this.expiredAgentOperations.get(normalizedLabel)
    if (
      status === 'paused' ||
      (expired &&
        detail.startedOperation?.action === expired.action &&
        detail.startedOperation.target === expired.target)
    ) {
      this.expiredAgentOperations.delete(normalizedLabel)
    }
    const createdAtUnixMs = Date.now()
    if (status === 'needs_user' && detail.errorCode === 'approval_expired' && detail.action) {
      this.expiredAgentOperations.set(normalizedLabel, {
        action: detail.action,
        target: detail.target ?? null,
        message: detail.message ?? null,
        createdAtUnixMs,
      })
    }
    const approval = status === 'paused' ? null : this.agentApprovals.latest(normalizedLabel)
    const awaitingApproval =
      approval &&
      (status === 'idle' || status === 'running' || detail.errorCode === 'approval_required')
    const agentEntry = this.entries.get(normalizedLabel)
    if (status === 'running') {
      this.agentActive.add(normalizedLabel)
      if (agentEntry) agentEntry.agentAttributed = true
      this.clearAgentCursorHide(normalizedLabel)
    } else {
      this.agentActive.delete(normalizedLabel)
      if (status === 'idle') this.scheduleAgentCursorHide(normalizedLabel)
      else this.hideAgentCursor(normalizedLabel)
    }
    this.emit('agent-state', {
      label: normalizedLabel,
      status: awaitingApproval ? 'needs_user' : status,
      ...(this.handoff(normalizedLabel) ? { handoff: this.handoff(normalizedLabel) } : {}),
      action: awaitingApproval ? approval.actionKind : (detail.action ?? null),
      target: awaitingApproval ? null : (detail.target ?? null),
      message: awaitingApproval ? approval.reason : (detail.message ?? null),
      errorCode: awaitingApproval ? 'approval_required' : (detail.errorCode ?? null),
      approval: approval ?? null,
      createdAtUnixMs,
      ...(detail.startedOperation ? { startedOperation: detail.startedOperation } : {}),
    })
  }

  private emitAgentApprovalClosed(labels: string | string[]): void {
    this.emit('agent-state', {
      ...(typeof labels === 'string' ? { label: labels } : { labels }),
      status: 'closed',
      action: null,
      target: null,
      message: null,
      errorCode: null,
      approval: null,
      createdAtUnixMs: Date.now(),
    })
  }

  showAgentCursor(label: string, x: number, y: number): number {
    const normalizedLabel = requiredLabel(label)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('Browser agent cursor coordinates are invalid')
    }
    this.clearAgentCursorHide(normalizedLabel)
    const moveSequence = ++this.agentCursorSequence
    if (process.env.VITE_WEWORK_E2E === 'true')
      console.info(
        '[browser-cursor] ' +
          JSON.stringify({
            stage: 'emitted',
            label: normalizedLabel,
            moveSequence,
            timestamp: Date.now(),
          })
      )
    this.agentCursorStates.set(normalizedLabel, { x, y, moveSequence })
    this.emit('agent-cursor', {
      label: normalizedLabel,
      visible: true,
      x,
      y,
      animateMovement: true,
      moveSequence,
      createdAtUnixMs: Date.now(),
    })
    return moveSequence
  }

  hideAgentCursor(label: string): void {
    const normalizedLabel = requiredLabel(label)
    this.clearAgentCursorHide(normalizedLabel)
    const state = this.agentCursorStates.get(normalizedLabel)
    if (!state) return
    this.emit('agent-cursor', {
      label: normalizedLabel,
      visible: false,
      x: state.x,
      y: state.y,
      animateMovement: false,
      moveSequence: state.moveSequence,
      createdAtUnixMs: Date.now(),
    })
  }

  notifyAgentCursorArrived(label: string, moveSequence: number): void {
    const normalizedLabel = requiredLabel(label)
    if (process.env.VITE_WEWORK_E2E === 'true')
      console.info(
        '[browser-cursor] ' +
          JSON.stringify({
            stage: 'acknowledged',
            label: normalizedLabel,
            moveSequence,
            timestamp: Date.now(),
          })
      )
    if (!Number.isInteger(moveSequence) || moveSequence < 1) {
      throw new Error('Browser agent cursor sequence is invalid')
    }
    const latest = Math.max(this.agentCursorArrivals.get(normalizedLabel) ?? 0, moveSequence)
    this.agentCursorArrivals.set(normalizedLabel, latest)
    const waiters = this.agentCursorArrivalWaiters.get(normalizedLabel)
    if (!waiters) return
    for (const waiter of waiters) {
      if (waiter.moveSequence > latest) continue
      clearTimeout(waiter.timeout)
      waiters.delete(waiter)
      waiter.resolve(true)
    }
    if (waiters.size === 0) this.agentCursorArrivalWaiters.delete(normalizedLabel)
  }

  waitForAgentCursorArrival(
    label: string,
    moveSequence: number,
    timeoutMs = 1_500
  ): Promise<boolean> {
    const normalizedLabel = requiredLabel(label)
    const entry = this.entries.get(normalizedLabel)
    if (entry && !entry.visible) return Promise.resolve(true)
    if ((this.agentCursorArrivals.get(normalizedLabel) ?? 0) >= moveSequence) {
      return Promise.resolve(true)
    }
    return new Promise(resolve => {
      const timeout = setTimeout(() => {
        if (process.env.VITE_WEWORK_E2E === 'true')
          console.info(
            '[browser-cursor] ' +
              JSON.stringify({
                stage: 'timed-out',
                label: normalizedLabel,
                moveSequence,
                latestArrival: this.agentCursorArrivals.get(normalizedLabel) ?? null,
                timestamp: Date.now(),
              })
          )
        const waiters = this.agentCursorArrivalWaiters.get(normalizedLabel)
        if (waiters) {
          for (const waiter of waiters) {
            if (waiter.moveSequence === moveSequence) waiters.delete(waiter)
          }
          if (waiters.size === 0) this.agentCursorArrivalWaiters.delete(normalizedLabel)
        }
        resolve(false)
      }, timeoutMs)
      const waiters = this.agentCursorArrivalWaiters.get(normalizedLabel) ?? new Set()
      waiters.add({ moveSequence, resolve, timeout })
      this.agentCursorArrivalWaiters.set(normalizedLabel, waiters)
    })
  }

  requestOpen(payload: Record<string, unknown> & { baseLabel: string }): () => boolean {
    const target = this.openTargets.resolve(payload.baseLabel)
    if (!target) throw new Error('No workbench pane is available for the browser request')
    this.emit('open-request', { ...payload, surfaceId: target.surfaceId })
    return target.surface.isClosed
  }

  requestPanel(label: string, visible: boolean): void {
    const { nativeLabel } = this.required(label)
    this.emit('panel-request', { label, nativeLabel, visible })
  }

  publishTabState(label: string) {
    const entry = this.entries.get(label)
    if (entry && !entry.contents.isDestroyed()) this.emitPageState(entry)
  }

  tabProtected(label: string) {
    const entry = this.required(label)
    if (entry.dirty) return 'unsaved_input'
    if (entry.annotating) return 'annotations'
    if (this.agentApprovals.latest(label)) return 'awaiting_approval'
    if (this.agentActive.has(label)) return 'busy'
    if (this.isAgentControlPaused(label)) return 'user_control'
    if (entry.media?.microphone || entry.media?.camera || entry.contents.isCurrentlyAudible())
      return 'media'
    if (this.downloads.isActive(entry.nativeLabel)) return 'downloading'
    if (entry.visible && entry.contents.isFocused()) return 'focused'
    const currentUrl = entry.contents.getURL()
    if (currentUrl && currentUrl !== 'about:blank') {
      try {
        if (!this.profile.readable([currentUrl], value => value, true).length) {
          return 'site_restricted'
        }
      } catch {
        return 'site_restricted'
      }
    }
    return null
  }

  async requestClose(label: string, removeTab = false): Promise<void> {
    const normalizedLabel = requiredLabel(label)
    const entry = this.entries.get(normalizedLabel)
    if (!entry) return
    this.close(normalizedLabel)
    this.emit('close-request', {
      ...(removeTab && { removeTab }),
      label: normalizedLabel,
      nativeLabel: entry.nativeLabel,
    })
  }

  close(label: string, expectedNativeLabel?: string | null): void {
    this.closeTab(label, expectedNativeLabel)
  }

  private closeTab(label: string, expectedNativeLabel?: string | null, closed?: string[]): void {
    const entry = this.entries.get(label)
    if (!entry) return
    if (expectedNativeLabel && entry.nativeLabel !== expectedNativeLabel) return
    this.downloads.revokeWatch(entry.nativeLabel)
    entry.deviceMetrics.dispose()
    this.capturing.delete(entry)
    this.lifecycle.forget(entry)
    this.tabs.remove(entry)
    this.entries.delete(label)
    this.tabs.moveSelection(label)
    this.clearLabelScopedState(label, closed)
    if (!entry.contents.isDestroyed()) entry.contents.close()
  }

  private clearLabelScopedState(label: string, closed?: string[]): void {
    this.onLabelChanged?.(label)
    this.viewportResizes.get(label)?.finish(new Error('Browser tab closed during resize'))
    this.agentControlPaused.delete(label)
    this.agentActive.delete(label)
    this.clearAgentCursorHide(label)
    this.agentCursorStates.delete(label)
    this.agentCursorArrivals.delete(label)
    this.cancelAgentCursorArrivalWaiters(label)
    this.agentApprovals.cancelLabel(label, { closing: true })
    this.expiredAgentOperations.delete(label)
    if (closed) closed.push(label)
    else this.emitAgentApprovalClosed(label)
    this.attachedContents.delete(label)
    this.rejectAttachmentWaiters(
      label,
      new Error(`Embedded browser webview was closed before attachment: ${label}`)
    )
  }

  closeMany(targets: Iterable<{ label: string; nativeLabel: string }>): void {
    const errors: unknown[] = []
    const closed: string[] = []
    for (const { label, nativeLabel } of targets) {
      try {
        this.closeTab(label, nativeLabel, closed)
      } catch (error) {
        errors.push(error)
      }
    }
    // Publish one event so a large close cannot overflow the desktop event history.
    if (closed.length) this.emitAgentApprovalClosed(closed)
    if (errors.length) throw new AggregateError(errors, 'Failed to close some browser tabs')
  }

  private scheduleAgentCursorHide(label: string): void {
    const normalizedLabel = requiredLabel(label)
    this.clearAgentCursorHide(normalizedLabel)
    if (!this.agentCursorStates.has(normalizedLabel)) return
    const timer = setTimeout(() => {
      this.agentCursorHideTimers.delete(normalizedLabel)
      this.hideAgentCursor(normalizedLabel)
    }, AGENT_CURSOR_IDLE_HIDE_MS)
    this.agentCursorHideTimers.set(normalizedLabel, timer)
  }

  private clearAgentCursorHide(label: string): void {
    const timer = this.agentCursorHideTimers.get(label)
    if (!timer) return
    clearTimeout(timer)
    this.agentCursorHideTimers.delete(label)
  }

  private cancelAgentCursorArrivalWaiters(label: string): void {
    const waiters = this.agentCursorArrivalWaiters.get(label)
    if (!waiters) return
    this.agentCursorArrivalWaiters.delete(label)
    for (const waiter of waiters) {
      clearTimeout(waiter.timeout)
      waiter.resolve(false)
    }
  }

  async clearData(kinds: string[] | null, range: BrowserDataRange = 'all'): Promise<number> {
    const clearAll = !kinds || kinds.length === 0
    validateDataRange(range, kinds)
    const since = range === 'all' ? 0 : Date.now() - RANGE_DAYS[range] * 86400000
    // Enqueue the selected stores before yielding, keeping later edits after the clear.
    const downloads =
      clearAll || kinds.includes('downloads') ? this.downloads.clearHistory(since) : undefined
    const permissions = kinds?.includes('permissions')
      ? this.profile.clearRules(since, this.activeCaptures(), downloads).then(changed => {
          if (changed) this.emit('site-rules-cleared', {})
        })
      : undefined
    const clearHistory = clearAll || kinds.includes('history')
    await Promise.all([
      downloads,
      permissions,
      clearHistory && this.history.clear(since, downloads),
    ])
    const storages = kinds?.flatMap(kind => {
      if (kind === 'cookies') return ['cookies'] as const
      if (kind === 'cache') return ['serviceworkers', 'cachestorage', 'shadercache'] as const
      if (kind === 'storage') {
        return ['localstorage', 'indexdb', 'filesystem'] as const
      }
      return []
    })
    const browserSession = session.fromPartition(EMBEDDED_BROWSER_PARTITION)
    if (clearAll || storages?.length) {
      await browserSession.clearStorageData({
        ...(storages?.length ? { storages: [...new Set(storages)] } : {}),
      })
    }
    if (clearAll || kinds.includes('cache')) await browserSession.clearCache()
    return this.entries.size
  }

  searchHistory(input: BrowserHistorySearch): Promise<BrowserHistoryEntry[]> {
    return this.history.search(input)
  }

  removeHistory(ids: string[]): Promise<number> {
    return this.history.remove(ids)
  }

  smartAppCaptureLabel(
    owner: string,
    runtimeUrl: string,
    windows: ReadonlySet<number>
  ): string | null {
    const tab = this.tabs.visibleSmartApp(owner)
    if (!tab?.visible || tab.contents.isDestroyed() || this.entries.get(tab.label) !== tab)
      return null
    if (tab.label !== owner && !tab.label.startsWith('smart-app-view:')) return null
    const host = tab.contents.hostWebContents
    if (!host || host.isDestroyed() || !windows.has(host.id)) return null
    const page = URL.parse(tab.contents.getURL())
    const runtime = URL.parse(runtimeUrl)
    if (!runtime || runtime.origin === 'null' || page?.origin !== runtime.origin) return null
    return tab.label
  }

  async capture(
    label: string,
    rect?: BrowserBounds,
    options: Omit<WebContentsCaptureOptions, 'rect'> = {}
  ): Promise<string> {
    const entry = this.required(label)
    return captureWebContentsDataUrl(entry.contents, { ...options, rect })
  }

  labelForContentsId(contentsId: number): string | null {
    return this.tabs.byGuest(contentsId)?.tab.label ?? null
  }

  send(label: string, channel: string, payload: unknown): void {
    this.required(label).contents.send(channel, payload)
  }

  pageRectToScreen(
    label: string,
    rect: BrowserBounds
  ): { x: number; y: number; width: number; height: number } {
    const entry = this.required(label)
    const hostContents = entry.contents.hostWebContents
    const owner = hostContents ? BrowserWindow.fromWebContents(hostContents) : null
    const contentBounds = owner?.getContentBounds() ?? { x: 0, y: 0, width: 0, height: 0 }
    return {
      x: contentBounds.x + entry.bounds.x + rect.x,
      y: contentBounds.y + entry.bounds.y + rect.y,
      width: rect.width,
      height: rect.height,
    }
  }

  async verifyDetachedInspector(label: string): Promise<{
    beforeFrame: number[]
    afterFrame: number[]
    visible: boolean
    beforeWindowCount: number
    afterWindowCount: number
    closedVisible: boolean
  }> {
    const entry = this.required(this.activeLabel(label))
    const contents = entry.contents
    const startedAt = Date.now()
    const logStage = (stage: string) =>
      console.info('[embedded-browser-inspector]', {
        stage,
        label: entry.label,
        contentsId: contents.id,
        elapsedMs: Date.now() - startedAt,
      })
    logStage('layout-started')
    const beforeFrame = await waitForSettledFrame(entry, 5_000)
    logStage('layout-settled')
    const beforeWindowCount = this.nativeWindowCount()
    logStage('open-requested')
    contents.openDevTools({ mode: 'detach', activate: true })
    logStage('open-request-returned')
    await waitForState(
      () => contents.isDevToolsOpened() && contents.devToolsWebContents !== null,
      DETACHED_INSPECTOR_OPEN_TIMEOUT_MS,
      'Timed out waiting for detached embedded browser Inspector'
    )
    logStage('opened')
    await waitForStableFrame(entry, beforeFrame, 5_000)
    logStage('frame-verified')
    const afterFrame = browserFrame(entry.bounds)
    const afterWindowCount = this.nativeWindowCount()
    logStage('close-requested')
    contents.closeDevTools()
    logStage('close-request-returned')
    await waitForState(
      () => !contents.isDevToolsOpened(),
      5_000,
      'Timed out closing detached embedded browser Inspector'
    )
    logStage('closed')
    return {
      beforeFrame,
      afterFrame,
      visible: true,
      beforeWindowCount,
      afterWindowCount,
      closedVisible: contents.isDevToolsOpened(),
    }
  }

  private nativeWindowCount(): number {
    const detachedInspectors = [...this.entries.values()].filter(entry => {
      const contents = entry.contents
      return contents.isDevToolsOpened() && contents.devToolsWebContents !== null
    }).length
    return BrowserWindow.getAllWindows().length + detachedInspectors
  }

  async openDownloadsFolder(): Promise<void> {
    if (!this.downloadPolicy) throw new Error('Download folder is unavailable')
    const path = this.downloadPolicy.downloadsFolder()
    const info = await stat(path)
    if (!info.isDirectory()) throw new Error('Download folder is unavailable')
    const error = await shell.openPath(path)
    if (error) throw new Error(error)
  }

  saveUrlAs(label: string, url: string): void {
    const entry = this.required(label)
    this.markInteraction(label, 'user')
    if (this.downloadPolicy) {
      this.downloadPolicy.downloadUrlAs(entry.contents, url)
      return
    }
    entry.contents.downloadURL(url)
  }

  layoutAll(): void {
    // Renderer-owned <webview> elements follow their DOM layout automatically.
  }

  stop(): Promise<void> {
    const downloads = this.downloads.stop()
    this.extensions.stop()
    this.passwordGuard?.reset()
    const profile = this.profile.close()
    for (const id of [...this.backgroundPages.keys()]) this.closeBackgroundPage(id)
    this.requestHeaderRules.clear()
    this.closeMany([...this.entries.values()])
    this.viewportObservers.clear()
    this.rightPanelShortcuts.clear()
    for (const [label, waiters] of this.attachmentWaiters) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timeout)
        waiter.reject(new Error(`Embedded browser stopped before webview attached: ${label}`))
      }
    }
    this.attachmentWaiters.clear()
    return Promise.all([this.approvedUploads.stop(), downloads, profile]).then(() => undefined)
  }

  private required(label: string): BrowserEntry {
    const normalized = requiredLabel(label)
    const entry = this.entries.get(normalized)
    if (!entry) throw new Error(`Embedded browser is unavailable: ${normalized}`)
    return entry
  }

  private emitPageState(entry: BrowserEntry): void {
    if (this.entries.get(entry.label) !== entry) return
    this.emit('page-state', this.state(entry.label) as unknown as Record<string, unknown>)
  }

  private load(
    entry: BrowserEntry,
    url: string,
    options?: { signal?: AbortSignal; deadlineEpochMs?: number }
  ): Promise<void> {
    const token = ++entry.activeNavigationToken
    const completion = this.loadPage(entry, url, token, options)
    // Keep entry.navigationCompletion non-rejecting for waitForNavigation callers
    // while still propagating cancellation/timeout errors to navigate() callers.
    entry.navigationCompletion = completion.catch(() => undefined)
    return completion
  }

  private async loadPage(
    entry: BrowserEntry,
    url: string,
    token: number,
    options?: { signal?: AbortSignal; deadlineEpochMs?: number }
  ): Promise<void> {
    const assertBeforeLoad = () => {
      if (options?.signal?.aborted) throw new Error('Browser operation cancelled')
      if (options?.deadlineEpochMs !== undefined && performance.now() >= options.deadlineEpochMs) {
        throw new Error('Timed out waiting for embedded browser navigation')
      }
    }
    const superseded = () => entry.activeNavigationToken !== token || entry.contents.isDestroyed()
    const localFile = url.startsWith('file:')
    if (localFile) {
      console.info('[embedded-browser-local-navigation]', {
        contentsId: entry.contents.id,
        stage: 'preparing',
      })
    }
    let onAbort: (() => void) | null = null
    try {
      assertBeforeLoad()
      const navigation = await prepareLocalFileNavigation(url)
      assertBeforeLoad()
      if (superseded()) {
        if (options) throw new Error('Embedded browser navigation was superseded')
        return
      }
      if (navigation.kind === 'blocked') {
        entry.requestedUrl = this.currentVisibleUrl(entry)
        entry.requestedUrlOwner = undefined
        this.emit('local-file-preview', {
          label: entry.label,
          nativeLabel: entry.nativeLabel,
          url: navigation.sourceUrl,
        })
        return
      }
      if (entry.contents.session === session.fromPartition(EMBEDDED_BROWSER_PARTITION)) {
        await copyDshBrowserAuthentication(
          session.defaultSession,
          entry.contents.session,
          navigation.displayUrl
        )
      }
      assertBeforeLoad()
      if (superseded()) {
        if (options) throw new Error('Embedded browser navigation was superseded')
        return
      }
      const previousPreviewDisplayUrl = entry.previewDisplayUrl
      const previousPreviewSourceUrl = entry.previewSourceUrl
      entry.previewDisplayUrl = navigation.kind === 'preview' ? navigation.displayUrl : null
      entry.previewSourceUrl = navigation.kind === 'preview' ? navigation.sourceUrl : null
      const restorePreviewMappingIfStillCurrent = () => {
        if (
          entry.activeNavigationToken === token &&
          previousPreviewDisplayUrl !== null &&
          entry.contents.getURL() === previousPreviewDisplayUrl
        ) {
          entry.previewDisplayUrl = previousPreviewDisplayUrl
          entry.previewSourceUrl = previousPreviewSourceUrl
        }
      }
      if (localFile) {
        console.info('[embedded-browser-local-navigation]', {
          contentsId: entry.contents.id,
          stage: 'loading',
          preview: navigation.kind === 'preview',
        })
      }
      entry.managedNavigationOwner = { token, sawStart: false }
      if (options?.signal) {
        onAbort = () => {
          if (entry.activeNavigationToken === token && !entry.contents.isDestroyed()) {
            entry.contents.stop()
          }
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        await entry.contents.loadURL(navigation.displayUrl)
      } catch (loadError) {
        restorePreviewMappingIfStillCurrent()
        throw loadError
      }
      if (localFile) {
        console.info('[embedded-browser-local-navigation]', {
          contentsId: entry.contents.id,
          stage: 'completed',
        })
      }
    } catch (error) {
      if (
        options &&
        error instanceof Error &&
        (error.message === 'Browser operation cancelled' ||
          error.message === 'Timed out waiting for embedded browser navigation' ||
          error.message === 'Embedded browser navigation was superseded')
      ) {
        throw error
      }
      if (!entry.navigationError) {
        const message = error instanceof Error ? error.message : String(error)
        const code = Number(message.match(/\((-?\d+)\)/)?.[1] ?? -2)
        // loadURL rejects with ERR_ABORTED when a newer navigation supersedes
        // this one or when this caller cancelled its own load. Propagate
        // caller-initiated cancellation so navigate() rolls back requestedUrl
        // without recording a sticky navigation failure.
        if (options?.signal?.aborted) {
          throw new Error('Browser operation cancelled', { cause: error })
        }
        if (
          options?.deadlineEpochMs !== undefined &&
          performance.now() >= options.deadlineEpochMs
        ) {
          throw new Error('Timed out waiting for embedded browser navigation', { cause: error })
        }
        if (entry.activeNavigationToken !== token) {
          if (options) {
            throw new Error('Embedded browser navigation was superseded', { cause: error })
          }
          return
        }
        if (code === NAVIGATION_ABORTED_ERROR_CODE) {
          return
        }
        this.recordNavigationFailure(entry, code, message, url)
      }
    } finally {
      if (onAbort && options?.signal) {
        options.signal.removeEventListener('abort', onAbort)
      }
      if (entry.managedNavigationOwner?.token === token) {
        entry.managedNavigationOwner = null
      }
    }
  }

  private currentVisibleUrl(entry: BrowserEntry): string | null {
    const currentUrl = entry.contents.getURL()
    if (currentUrl === entry.previewDisplayUrl && entry.previewSourceUrl) {
      return entry.previewSourceUrl
    }
    return currentUrl || null
  }

  private async recordHistoryVisit(entry: BrowserEntry): Promise<void> {
    const url = this.currentVisibleUrl(entry)
    if (!url || entry.handoff) return
    try {
      if (!this.profile.display().recordHistory) return
    } catch {
      return
    }
    // A completed write belongs to this visit even if another page has since loaded.
    const visit: { id: string | null } = { id: null }
    entry.historyVisit = visit
    visit.id = await this.history.recordVisit(
      url,
      Date.now(),
      entry.contents.getTitle(),
      entry.visitActor,
      entry.historyGeneration
    )
  }

  private recordNavigationFailure(
    entry: BrowserEntry,
    code: number,
    message: string,
    url: string | null
  ): void {
    entry.navigationError = { code, message, url }
    this.emitPageState(entry)
  }

  private emit(type: BrowserHostEvent['type'], payload: Record<string, unknown>): void {
    this.onEvent({
      sequence: ++this.eventSequence,
      type,
      payload,
    })
  }

  private waitForAttachedContents(label: string): Promise<WebContents> {
    const attached = this.attachedContents.get(label)
    if (attached && !attached.isDestroyed()) return Promise.resolve(attached)
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const waiters = this.attachmentWaiters.get(label)
        if (waiters) {
          for (const waiter of waiters) {
            if (waiter.resolve === resolve) waiters.delete(waiter)
          }
          if (waiters.size === 0) this.attachmentWaiters.delete(label)
        }
        reject(new Error(`Timed out waiting for embedded browser webview: ${label}`))
      }, 5_000)
      const waiters = this.attachmentWaiters.get(label) ?? new Set()
      waiters.add({ resolve, reject, timeout })
      this.attachmentWaiters.set(label, waiters)
    })
  }

  private resolveAttachmentWaiters(label: string, contents: WebContents): void {
    const waiters = this.attachmentWaiters.get(label)
    if (!waiters) return
    this.attachmentWaiters.delete(label)
    for (const waiter of waiters) {
      clearTimeout(waiter.timeout)
      waiter.resolve(contents)
    }
  }

  private rejectAttachmentWaiters(label: string, error: Error): void {
    const waiters = this.attachmentWaiters.get(label)
    if (!waiters) return
    this.attachmentWaiters.delete(label)
    for (const waiter of waiters) {
      clearTimeout(waiter.timeout)
      waiter.reject(error)
    }
  }
}

function validateRequestHeaderRule(rule: BrowserRequestHeaderRule): void {
  if (!/^[a-zA-Z0-9._:-]{1,160}$/.test(rule.id)) {
    throw new Error('Browser request header rule id is invalid')
  }
  if (rule.origins.length === 0 || rule.pathPrefixes.length === 0) {
    throw new Error('Browser request header rule must include origins and path prefixes')
  }
  for (const origin of rule.origins) {
    const parsed = new URL(origin)
    if (
      parsed.origin !== origin ||
      !['http:', 'https:'].includes(parsed.protocol) ||
      (parsed.protocol === 'http:' && rule.allowInsecure !== true)
    ) {
      throw new Error(
        'Browser request header rule origin must be HTTPS unless insecure HTTP is explicitly allowed'
      )
    }
  }
  if (rule.pathPrefixes.some(prefix => !prefix.startsWith('/'))) {
    throw new Error('Browser request header rule path prefix is invalid')
  }
  const forbidden = new Set([
    'connection',
    'content-length',
    'cookie',
    'host',
    'proxy-authorization',
  ])
  for (const [name, value] of Object.entries(rule.headers)) {
    if (
      !/^[a-zA-Z0-9-]+$/.test(name) ||
      forbidden.has(name.toLowerCase()) ||
      value.includes('\r') ||
      value.includes('\n')
    ) {
      throw new Error('Browser request header rule contains an invalid header')
    }
  }
}

function browserFrame(bounds: BrowserBounds): number[] {
  return [bounds.x, bounds.y, bounds.width, bounds.height]
}

async function waitForState(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

async function waitForStableFrame(
  entry: BrowserEntry,
  expectedFrame: number[],
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let stableSamples = 0
  while (Date.now() <= deadline) {
    const frame = browserFrame(entry.bounds)
    if (frame.every((value, index) => value === expectedFrame[index])) {
      stableSamples += 1
      if (stableSamples >= 10) return
    } else {
      stableSamples = 0
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(
    `Detached embedded browser Inspector changed the browser frame: expected=${expectedFrame.join(
      ','
    )} actual=${browserFrame(entry.bounds).join(',')}`
  )
}

async function waitForSettledFrame(entry: BrowserEntry, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  let frame = browserFrame(entry.bounds)
  let stableSamples = 0
  while (Date.now() <= deadline) {
    const currentFrame = browserFrame(entry.bounds)
    if (currentFrame.every((value, index) => value === frame[index])) {
      stableSamples += 1
      if (stableSamples >= 20) return currentFrame
    } else {
      frame = currentFrame
      stableSamples = 1
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(
    `Timed out waiting for embedded browser frame to settle: actual=${frame.join(',')}`
  )
}

function validBounds(bounds: BrowserBounds): BrowserBounds {
  if (
    !bounds ||
    ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
    bounds.width < 0 ||
    bounds.height < 0
  ) {
    throw new Error('Embedded browser bounds are invalid')
  }
  return { ...bounds }
}

function requiredLabel(label: string): string {
  const value = label?.trim()
  if (!value || value.length > MAX_BROWSER_LABEL_LENGTH)
    throw new Error('Embedded browser label is invalid')
  return value
}

function requiredBackgroundPageId(id: string): string {
  const value = id?.trim()
  if (!value || !/^[a-zA-Z0-9._:-]{1,160}$/.test(value)) {
    throw new Error('Browser background page id is invalid')
  }
  return value
}

function requiredUserAgent(userAgent: string): string {
  const value = userAgent?.trim()
  if (!value || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new Error('Browser user agent is invalid')
  }
  return value
}

function validBrowserUrl(value: string): string {
  const url = new URL(value)
  if (!isBrowserUrl(url.toString())) {
    throw new Error(`Embedded browser URL protocol is not allowed: ${url.protocol}`)
  }
  return url.toString()
}

function validRemoteBrowserUrl(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`Browser background page URL protocol is not allowed: ${url.protocol}`)
  }
  return url.toString()
}

function targetPage(entry: BrowserEntry): BrowserTargetPage {
  return {
    contentsId: entry.contents.id,
    url: entry.contents.getURL(),
    navigationRevision: entry.navigationRevision,
  }
}

function targetTransform(entry: BrowserEntry): BrowserClickTransform {
  const metrics = entry.deviceMetrics.inputTransform()
  if (!metrics)
    throw approvalTargetChanged(
      'Browser device metrics are changing; inspect the click target again.'
    )
  const scale = entry.contents.getZoomFactor() * metrics.scale
  if (!Number.isFinite(scale) || scale <= 0)
    throw approvalTargetChanged('The click coordinates could not be verified.')
  return { scale, metricsRevision: metrics.revision, emulated: metrics.emulated }
}

function sendNativeClick(contents: WebContents, point: { x: number; y: number }) {
  return dispatchPress(contents, { ...point, button: 'left', clickCount: 1 }, () => {
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  })
}

type ResolvedEmbeddedBrowserShortcut =
  | { kind: 'reload'; ignoreCache: boolean }
  | { kind: 'go-back' }
  | { kind: 'go-forward' }
  | { kind: 'print' }
  | { kind: 'emit'; action: EmbeddedBrowserShortcutAction; focusHost: boolean }

function resolveEmbeddedBrowserShortcut(
  key: string,
  platform: NodeJS.Platform,
  rightWorkspacePanel: boolean
): ResolvedEmbeddedBrowserShortcut | null {
  const isMac = platform === 'darwin'
  const primary = isMac ? 'Command' : 'Control'
  const shiftPrimary = isMac ? 'Shift+Command' : 'Control+Shift'
  if (key === `${primary}+R` || (!isMac && key === 'F5')) {
    return { kind: 'reload', ignoreCache: false }
  }
  if (key === `${shiftPrimary}+R` || (!isMac && key === 'Control+F5')) {
    return { kind: 'reload', ignoreCache: true }
  }
  if (key === `${primary}+[` || (!isMac && key === 'Alt+ArrowLeft')) {
    return { kind: 'go-back' }
  }
  if (key === `${primary}+]` || (!isMac && key === 'Alt+ArrowRight')) {
    return { kind: 'go-forward' }
  }
  if (key === `${primary}+P`) return { kind: 'print' }
  if (key === `${primary}+L`) return { kind: 'emit', action: 'focus-address', focusHost: true }
  if (key === `${primary}+D`) return { kind: 'emit', action: 'bookmark', focusHost: true }
  if (key === `${primary}+Plus`) return { kind: 'emit', action: 'zoom-in', focusHost: false }
  if (key === `${primary}+Minus`) return { kind: 'emit', action: 'zoom-out', focusHost: false }
  if (key === `${primary}+0`) return { kind: 'emit', action: 'zoom-reset', focusHost: false }
  if (!rightWorkspacePanel) return null
  if (key === `${primary}+T`) return { kind: 'emit', action: 'new-tab', focusHost: true }
  if (key === `${shiftPrimary}+T`) return { kind: 'emit', action: 'reopen-tab', focusHost: false }
  if (key === `${primary}+9`) return { kind: 'emit', action: 'select-tab-last', focusHost: false }
  const digitMatch = new RegExp(`^${primary}\\+([1-8])$`).exec(key)
  if (digitMatch) {
    return {
      kind: 'emit',
      action: `select-tab-${digitMatch[1]}` as EmbeddedBrowserShortcutAction,
      focusHost: false,
    }
  }
  return null
}

function isExternalWebUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

function isStandardBrowserUrl(value: string): boolean {
  try {
    return ['http:', 'https:', 'file:', 'about:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

function isBrowserUrl(value: string): boolean {
  return isViewSourceWebUrl(value) || isStandardBrowserUrl(value)
}
