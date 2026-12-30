type ElectronWebviewElement = HTMLElement

// A transient overlay can block clicks without taking keyboard focus from the guest.
export type WebviewInputMode = 'interactive' | 'pointer-blocked' | 'inert'

interface HostedElectronWebviewClaim {
  active: boolean
  contentHidden: boolean
  bounds: ElectronEmbeddedBrowserBounds | null
  viewportBounds: ElectronEmbeddedBrowserBounds | null
  inputMode: WebviewInputMode
  owner: symbol
}

export interface ElectronEmbeddedBrowserBounds {
  height: number
  left: number
  top: number
  width: number
}

export interface HostedElectronWebview {
  claims: HostedElectronWebviewClaim[]
  clipping: boolean
  viewport: HTMLDivElement
  motion: HTMLDivElement
  container: HTMLDivElement
  cursorHost: HTMLDivElement
  destroyed: boolean
  label: string
  owner: symbol | null
  retained: boolean
  retentionTimeout: number | null
  webview: ElectronWebviewElement
}

const WEBVIEW_HOST_ROOT_ATTRIBUTE = 'data-wework-browser-webview-host-root'
const ROUTE_PARTITION_PREFIX = 'persist:wework-browser-app-route:'
const ROUTE_HOST_SEPARATOR = ':host:'
const WEBVIEW_TRANSFER_RETENTION_MS = 6_000
const DEFAULT_HIDDEN_WEBVIEW_WIDTH_PX = 1280
const DEFAULT_HIDDEN_WEBVIEW_HEIGHT_PX = 800
const rendererInstanceId = getRendererInstanceId()
const hostedWebviews = new Map<string, HostedElectronWebview>()
let nextHostGeneration = 0
const hostListeners = new WeakMap<HostedElectronWebview, Set<() => void>>()

export function subscribeElectronEmbeddedBrowserView(
  host: HostedElectronWebview,
  listener: () => void
) {
  let listeners = hostListeners.get(host)
  if (!listeners) {
    listeners = new Set()
    hostListeners.set(host, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function publishHost(host: HostedElectronWebview) {
  for (const listener of hostListeners.get(host) ?? []) listener()
}

function getRendererInstanceId() {
  const storageKey = 'wework.browser.renderer-instance-id'
  const stored = window.sessionStorage.getItem(storageKey)
  if (stored) return stored
  const id =
    typeof window.crypto?.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  window.sessionStorage.setItem(storageKey, id)
  return id
}

function getWebviewHostRoot() {
  const existing = document.querySelector<HTMLElement>(`[${WEBVIEW_HOST_ROOT_ATTRIBUTE}]`)
  if (existing) return existing
  const root = document.createElement('div')
  root.setAttribute(WEBVIEW_HOST_ROOT_ATTRIBUTE, '')
  Object.assign(root.style, {
    inset: '0',
    overflow: 'visible',
    pointerEvents: 'none',
    position: 'fixed',
    zIndex: '10',
  })
  document.body.append(root)
  return root
}

function routePartition(label: string, hostGeneration: number) {
  const route = `${ROUTE_PARTITION_PREFIX}${encodeURIComponent(`wework\0${label}`)}`
  return `${route}${ROUTE_HOST_SEPARATOR}${rendererInstanceId}:${hostGeneration}`
}

function createElectronWebview(label: string): ElectronWebviewElement {
  const webview = document.createElement('webview') as ElectronWebviewElement
  const hostGeneration = ++nextHostGeneration
  webview.setAttribute('data-wework-browser-label', label)
  webview.setAttribute('data-browser-sidebar-conversation-id', 'wework')
  webview.setAttribute('data-browser-sidebar-browser-tab-id', label)
  webview.setAttribute('allowpopups', 'true')
  webview.setAttribute('partition', routePartition(label, hostGeneration))
  webview.setAttribute('src', 'about:blank')
  webview.setAttribute('webviewrole', 'tab')
  webview.setAttribute('aria-label', 'Wework built-in browser content')
  Object.assign(webview.style, {
    display: 'flex',
    height: '100%',
    width: '100%',
  })
  return webview
}

function createHostedWebview(label: string): HostedElectronWebview {
  const viewport = document.createElement('div')
  const motion = document.createElement('div')
  const container = document.createElement('div')
  const webview = createElectronWebview(label)
  const cursorHost = document.createElement('div')
  container.dataset.testid = 'workspace-browser-electron-webview'
  container.dataset.weworkBrowserWebview = label
  motion.dataset.weworkBrowserMotion = label
  motion.dataset.testid = 'workspace-browser-electron-motion'
  Object.assign(viewport.style, {
    left: '0px',
    top: '0px',
    width: '100%',
    height: '100%',
    overflow: 'visible',
    pointerEvents: 'none',
    position: 'fixed',
  })
  Object.assign(motion.style, {
    inset: '0',
    pointerEvents: 'none',
    position: 'absolute',
  })
  Object.assign(container.style, {
    height: `${DEFAULT_HIDDEN_WEBVIEW_HEIGHT_PX}px`,
    left: '0px',
    overflow: 'hidden',
    pointerEvents: 'none',
    position: 'fixed',
    top: '0px',
    opacity: '0',
    width: `${DEFAULT_HIDDEN_WEBVIEW_WIDTH_PX}px`,
  })
  container.inert = true
  container.setAttribute('aria-hidden', 'true')
  cursorHost.dataset.testid = 'workspace-browser-agent-cursor-overlay'
  Object.assign(cursorHost.style, {
    inset: '0',
    pointerEvents: 'none',
    position: 'absolute',
    zIndex: '1',
  })
  container.append(webview, cursorHost)
  motion.append(container)
  viewport.append(motion)
  getWebviewHostRoot().append(viewport)
  return {
    claims: [],
    clipping: false,
    viewport,
    motion,
    container,
    cursorHost,
    destroyed: false,
    label,
    owner: null,
    retained: false,
    retentionTimeout: null,
    webview,
  }
}

function clearRetentionTimeout(host: HostedElectronWebview) {
  if (host.retentionTimeout === null) return
  window.clearTimeout(host.retentionTimeout)
  host.retentionTimeout = null
}

function retainHostedWebview(host: HostedElectronWebview) {
  host.retained = true
  clearRetentionTimeout(host)
  host.retentionTimeout = window.setTimeout(() => {
    host.retentionTimeout = null
    host.retained = false
    if (host.owner === null) destroyHostedWebview(host)
  }, WEBVIEW_TRANSFER_RETENTION_MS)
}

function destroyElectronWebview(webview: ElectronWebviewElement): void {
  webview.remove()
}

function destroyHostedWebview(host: HostedElectronWebview) {
  if (host.destroyed) return
  host.destroyed = true
  clearRetentionTimeout(host)
  if (hostedWebviews.get(host.label) === host) hostedWebviews.delete(host.label)
  destroyElectronWebview(host.webview)
  host.viewport.remove()
  publishHost(host)
}

function connectedHostedWebview(label: string): HostedElectronWebview | null {
  const candidate = hostedWebviews.get(label)
  if (!candidate) return null
  if (!candidate.destroyed && candidate.container.isConnected) return candidate
  hostedWebviews.delete(label)
  return null
}

function assignHostedWebviewLabel(host: HostedElectronWebview, label: string): void {
  if (host.label === label) return
  const existing = connectedHostedWebview(label)
  if (existing && existing !== host) {
    if (existing.owner !== null || existing.claims.length > 0) {
      throw new Error(`Embedded browser label already has an active host: ${label}`)
    }
    destroyHostedWebview(existing)
  }
  if (hostedWebviews.get(host.label) === host) hostedWebviews.delete(host.label)
  host.label = label
  host.container.dataset.weworkBrowserWebview = label
  host.motion.dataset.weworkBrowserMotion = label
  host.webview.setAttribute('data-wework-browser-label', label)
  host.webview.setAttribute('data-browser-sidebar-browser-tab-id', label)
  hostedWebviews.set(label, host)
}

function currentClaim(host: HostedElectronWebview): HostedElectronWebviewClaim | null {
  return host.claims.at(-1) ?? null
}

function applyClaim(host: HostedElectronWebview, claim: HostedElectronWebviewClaim): void {
  if (claim.bounds) {
    const viewport = host.clipping ? claim.viewportBounds : null
    if (viewport) {
      Object.assign(host.viewport.style, {
        left: `${viewport.left}px`,
        top: `${viewport.top}px`,
        width: `${viewport.width}px`,
        height: `${viewport.height}px`,
        overflow: 'hidden',
      })
      Object.assign(host.container.style, {
        position: 'absolute',
        height: `${claim.bounds.height}px`,
        left: `${claim.bounds.left - viewport.left}px`,
        top: `${claim.bounds.top - viewport.top}px`,
        width: `${claim.bounds.width}px`,
      })
    } else {
      Object.assign(host.viewport.style, {
        left: '0px',
        top: '0px',
        width: '100%',
        height: '100%',
        overflow: 'visible',
      })
      Object.assign(host.container.style, {
        position: 'fixed',
        height: `${claim.bounds.height}px`,
        left: `${claim.bounds.left}px`,
        top: `${claim.bounds.top}px`,
        width: `${claim.bounds.width}px`,
      })
    }
  }
  const visible = claim.active && !claim.contentHidden && claim.bounds !== null
  setHostVisibility(host, visible, claim.inputMode)
}

function setHostVisibility(
  host: HostedElectronWebview,
  visible: boolean,
  inputMode: WebviewInputMode
): void {
  // Keep the guest's compositor timeline alive when the panel is concealed.
  // A visibility:hidden webview can stop receiving animation frames entirely.
  host.container.style.opacity = visible ? '1' : '0'
  host.container.style.pointerEvents = visible && inputMode === 'interactive' ? 'auto' : 'none'
  host.container.inert = !visible || inputMode === 'inert'
  if (!host.container.inert) host.container.removeAttribute('aria-hidden')
  else host.container.setAttribute('aria-hidden', 'true')
}

function resetHostMotion(host: HostedElectronWebview) {
  host.viewport.getAnimations?.().forEach(animation => animation.cancel())
  host.motion.getAnimations?.().forEach(animation => animation.cancel())
  host.clipping = false
  Object.assign(host.viewport.style, {
    left: '0px',
    top: '0px',
    width: '100%',
    height: '100%',
    overflow: 'visible',
  })
  host.container.style.position = 'fixed'
  host.motion.style.transform = 'none'
  host.motion.inert = false
}

function claimForOwner(
  host: HostedElectronWebview,
  owner: symbol
): HostedElectronWebviewClaim | null {
  return host.claims.find(claim => claim.owner === owner) ?? null
}

function assignOwner(host: HostedElectronWebview, owner: symbol): void {
  if (host.owner !== owner) resetHostMotion(host)
  const existingClaim = claimForOwner(host, owner)
  if (existingClaim) {
    host.claims = host.claims.filter(claim => claim !== existingClaim)
    host.claims.push(existingClaim)
  } else {
    host.claims.push({
      active: false,
      contentHidden: false,
      bounds: null,
      viewportBounds: null,
      inputMode: 'inert',
      owner,
    })
  }
  host.owner = owner
  publishHost(host)
}

export function claimElectronEmbeddedBrowserView(
  label: string,
  owner: symbol,
  transferFromLabel?: string
): HostedElectronWebview {
  const existing =
    connectedHostedWebview(label) ??
    (transferFromLabel ? connectedHostedWebview(transferFromLabel) : null)
  if (existing) {
    assignHostedWebviewLabel(existing, label)
    clearRetentionTimeout(existing)
    assignOwner(existing, owner)
    existing.retained = false
    return existing
  }

  const host = createHostedWebview(label)
  assignOwner(host, owner)
  hostedWebviews.set(label, host)
  return host
}

export function releaseElectronEmbeddedBrowserView(
  host: HostedElectronWebview,
  owner: symbol
): void {
  const claim = claimForOwner(host, owner)
  if (!claim) return
  const wasCurrentOwner = host.owner === owner
  host.claims = host.claims.filter(candidate => candidate !== claim)
  if (!wasCurrentOwner) return
  resetHostMotion(host)
  const nextClaim = currentClaim(host)
  host.owner = nextClaim?.owner ?? null
  if (nextClaim) {
    applyClaim(host, nextClaim)
    publishHost(host)
    return
  }
  setHostVisibility(host, false, 'inert')
  publishHost(host)
  if (host.retained) return
  queueMicrotask(() => {
    if (host.owner !== null || host.retained) return
    destroyHostedWebview(host)
  })
}

export function relabelElectronEmbeddedBrowserView(
  host: HostedElectronWebview,
  owner: symbol,
  label: string
): void {
  if (host.owner !== owner || host.label === label) return
  assignHostedWebviewLabel(host, label)
}

export function resetElectronEmbeddedBrowserView(label: string): void {
  const host = connectedHostedWebview(label)
  if (!host) return
  retainHostedWebview(host)
  const previousWebview = host.webview
  const nextWebview = createElectronWebview(host.label)
  host.webview = nextWebview
  destroyElectronWebview(previousWebview)
  host.container.insertBefore(nextWebview, host.cursorHost)
}

export function positionElectronEmbeddedBrowserView(
  host: HostedElectronWebview,
  owner: symbol,
  bounds: ElectronEmbeddedBrowserBounds,
  viewportBounds: ElectronEmbeddedBrowserBounds | null = null
): void {
  const claim = claimForOwner(host, owner)
  if (!claim || bounds.width <= 0 || bounds.height <= 0) return
  claim.bounds = bounds
  claim.viewportBounds = viewportBounds
  if (host.owner === owner) applyClaim(host, claim)
}

export function setElectronEmbeddedBrowserViewClipping(
  host: HostedElectronWebview,
  owner: symbol,
  clipping: boolean
): void {
  if (host.owner !== owner || host.clipping === clipping) return
  host.clipping = clipping
  const claim = claimForOwner(host, owner)
  if (claim) applyClaim(host, claim)
}

export function syncElectronEmbeddedBrowserView(
  host: HostedElectronWebview,
  owner: symbol,
  active: boolean,
  inputMode: WebviewInputMode,
  contentHidden = false
): void {
  const claim = claimForOwner(host, owner)
  if (!claim) return
  claim.active = active
  claim.contentHidden = contentHidden
  claim.inputMode = inputMode
  if (host.owner === owner) applyClaim(host, claim)
}

export function retainElectronEmbeddedBrowserView(label: string): void {
  const host = hostedWebviews.get(label)
  if (!host || host.destroyed || !host.container.isConnected) return
  retainHostedWebview(host)
}
