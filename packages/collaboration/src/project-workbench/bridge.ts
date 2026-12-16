import { invokeConnector, type ConfirmConnector } from './connector'
import { negotiateCapabilities, permitsOperation } from './protocol'
import { mutationEvent, subscribeToIssueChanges } from './events'
import type { WorkbenchRuntime, WorkbenchSession, Installation } from './client'

export interface WorkbenchLocation {
  installationId?: string
  native?: boolean
  loc?: string
}

export interface FrameBindings {
  confirmConnector?: ConfirmConnector
  activity?: import('@wegent/chat-core').ProjectChatClient
  active?: boolean
  unsupportedCapabilities?: readonly string[]
  theme: string
  locale: string
  location: WorkbenchLocation
  onNavigate(location: WorkbenchLocation, replace?: boolean): void
  onHostAction(method: string, params: Record<string, unknown>): Promise<unknown>
  setDirty(value: boolean): void
}

export function frameUrl(entry: string, nonce: string, hostOrigin: string) {
  const url = new URL(entry)
  const local =
    url.hostname.endsWith('.localhost') ||
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1'
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.origin === hostOrigin
  )
    throw new Error('UNSAFE_ORIGIN')
  url.hash = new URLSearchParams({ wegentNonce: nonce }).toString()
  return url
}

export function validLocation(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value)
}

export function acceptsHandshake(
  event: MessageEvent,
  source: Window | null,
  origin: string,
  nonce: string,
) {
  return Boolean(
    source &&
    event.source === source &&
    event.origin === origin &&
    event.data?.type === 'wegent.workbench.ready' &&
    event.data.protocolMajor === 1 &&
    event.data.nonce === nonce,
  )
}

const localMethods = new Set(['ui.openIssue', 'ui.selectMember', 'ui.openAssistant'])
const requestLimit = 16

export class WorkbenchBridge {
  private requests = new AbortController()
  private port?: MessagePort
  private session?: WorkbenchSession
  private nonce = ''
  private origin = ''
  private loaded = false
  private timeout?: number
  private lease?: number
  private expiry?: number
  private deadline = 0
  private revision = 0
  private sequence = 0
  private pending = 0
  private bindings?: FrameBindings

  private readonly client: WorkbenchRuntime
  private readonly installation: Installation
  private capabilities = new Set<string>()
  private readonly onStatus: (status: 'loading' | 'active' | 'failed') => void
  private readonly subscriptions = new Set<string>()
  private unsubscribe?: () => void
  private lastEvent?: Record<string, unknown>
  constructor(
    client: WorkbenchRuntime,
    installation: Installation,
    onStatus: (status: 'loading' | 'active' | 'failed') => void,
  ) {
    this.client = client
    this.installation = installation
    this.onStatus = onStatus
  }

  private publish = (event: Record<string, unknown>) => {
    if (
      !this.port ||
      !this.subscriptions.has(String(event.type)) ||
      !this.visible() ||
      Date.now() >= this.deadline
    )
      return
    const last = this.lastEvent
    if (
      last &&
      event.revision != null &&
      event.issueId &&
      event.type === last.type &&
      event.issueId === last.issueId &&
      event.revision === last.revision
    )
      return
    this.lastEvent = event
    this.notify('events.notify', event)
  }

  private changeSubscription(
    method: string,
    params: Record<string, unknown>,
    session: WorkbenchSession,
  ) {
    const type = String(params.type)
    const capability =
      type === 'data.changed'
        ? 'data.read'
        : type === 'comment.created'
          ? 'comments.read'
          : 'issues.read'
    if (
      !session.context.capabilities.includes(capability) ||
      !['issue.updated', 'issue.created', 'comment.created', 'data.changed'].includes(type)
    )
      throw new Error('FORBIDDEN')
    if (method === 'events.subscribe') this.subscriptions.add(type)
    else this.subscriptions.delete(type)
    return { type }
  }

  private visible() {
    return this.bindings?.active !== false && !document.hidden
  }

  updateVisibility() {
    if (this.session && Date.now() >= this.deadline) return this.fail()
    this.notify('context.changed', { visible: this.visible() })
  }

  sync(next: FrameBindings) {
    const previous = this.bindings
    this.bindings = next
    if (previous?.active !== next.active) this.updateVisibility()
    if (previous?.location.loc !== next.location.loc) {
      this.notify('navigation.changed', {
        loc: next.location.loc,
        sequence: ++this.sequence,
      })
      void this.openResource(next.location.loc)
    }
    if (previous?.locale !== next.locale || previous?.theme !== next.theme) {
      this.notify('context.changed', {
        locale: next.locale,
        theme: next.theme,
      })
    }
  }

  notify(method: string, params: Record<string, unknown>) {
    this.port?.postMessage({ jsonrpc: '2.0', method, params })
  }

  attach = (frame: HTMLIFrameElement | null) => {
    if (!frame) return
    if (this.requests.signal.aborted) this.requests = new AbortController()
    const revision = ++this.revision
    queueMicrotask(() => {
      if (revision !== this.revision) return
      this.timeout = window.setTimeout(this.fail, 30000)
      void this.launch(frame, revision).catch(() => {
        if (this.revision === revision) this.fail()
      })
    })
    return () => this.close()
  }

  private async launch(frame: HTMLIFrameElement, revision: number) {
    const session = await this.client.launch(this.installation.id, this.requests.signal)
    if (revision !== this.revision) {
      this.endSession(session)
      return
    }
    this.session = session
    if (
      session.context.installationId !== this.installation.id ||
      String(session.context.project.id) !== String(this.client.projectId)
    )
      throw new Error('SCOPE_MISMATCH')
    const capabilities = negotiateCapabilities(
      this.installation.release.manifest,
      this.installation.approved,
      this.bindings?.unsupportedCapabilities,
      session.context.capabilities,
    )
    if (!capabilities || session.context.version !== this.installation.release.version)
      throw new Error('UNSUPPORTED')
    session.context.capabilities = capabilities
    this.capabilities = new Set(capabilities)
    this.nonce = Array.from(crypto.getRandomValues(new Uint8Array(24)), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    const url = frameUrl(session.entryUrl, this.nonce, window.location.origin)
    this.origin = url.origin
    this.scheduleRenewal(session, session.expiresAt)
    frame.src = url.href
  }

  private scheduleRenewal(session: WorkbenchSession, expiresAt: string) {
    const expires = Date.parse(expiresAt)
    const remaining = expires - Date.now()
    if (!Number.isFinite(remaining) || remaining < 1000) throw new Error('SESSION_EXPIRED')
    window.clearTimeout(this.lease)
    this.deadline = expires
    window.clearTimeout(this.expiry)
    this.expiry = window.setTimeout(this.fail, remaining)
    this.lease = window.setTimeout(
      async () => {
        try {
          const renewed = (await this.client.call(
            session.sessionId,
            'session.renew',
            {},
            this.requests.signal,
          )) as { expiresAt: string }
          if (session === this.session) this.scheduleRenewal(session, renewed.expiresAt)
        } catch {
          if (session === this.session) this.fail()
        }
      },
      Math.min(remaining * 0.7, 2147483647),
    )
  }

  loadedDocument() {
    if (!this.session) return
    if (this.loaded) this.fail()
    else this.loaded = true
  }

  connect(event: MessageEvent, source: Window | null) {
    const current = this.bindings
    if (
      !source ||
      !current ||
      this.port ||
      !this.session ||
      !acceptsHandshake(event, source, this.origin, this.nonce)
    )
      return
    const channel = new MessageChannel()
    this.port = channel.port1
    this.unsubscribe = this.subscribe(current.activity, this.session)
    channel.port1.onmessage = ({ data }) => void this.receive(data)
    channel.port1.onmessageerror = this.fail
    const { theme, locale, location } = current
    source.postMessage(
      {
        type: 'wegent.workbench.connect',
        protocolMajor: 1,
        nonce: this.nonce,
        context: {
          ...this.session.context,
          theme,
          locale,
          loc: location.loc,
          visible: this.visible(),
        },
      },
      this.origin,
      [channel.port2],
    )
    window.clearTimeout(this.timeout)
    this.onStatus('active')
    void this.openResource(location.loc)
  }

  private async openResource(loc?: string) {
    const match = loc && /^wegent-resource:([A-Za-z0-9_-]{1,64}):([0-9a-f]{64})$/.exec(loc)
    const session = this.session
    if (!match || !this.port || !session?.context.capabilities.includes('resources.link')) return
    const [, issueId, linkId] = match
    const sequence = this.sequence
    try {
      const result = (await this.client.call(
        session.sessionId,
        'resources.listByIssue',
        { issueId, linkId },
        this.requests.signal,
      )) as { items: { resource: unknown }[] }
      if (this.session !== session || this.sequence !== sequence) return
      const resource = result.items[0]?.resource
      if (!resource) throw new Error('Unavailable')
      this.notify('resource.open', { issueId, resource })
    } catch {
      if (this.session === session && this.sequence === sequence)
        this.notify('resource.unavailable', { issueId })
    }
  }

  private subscribe(activity: FrameBindings['activity'], session: WorkbenchSession) {
    const local = subscribeToIssueChanges(this.client, this.publish)
    let stopped = false
    let release: (() => void) | undefined
    let checking = false
    let dirty = false
    const refresh = async () => {
      dirty = true
      if (checking) return
      checking = true
      try {
        while (dirty && !stopped) {
          dirty = false
          const result = (await this.client.call(
            session.sessionId,
            'session.renew',
            {},
            this.requests.signal,
          )) as { expiresAt: string }
          if (stopped) return
          this.scheduleRenewal(session, result.expiresAt)
          this.notify('events.resync', {})
        }
      } catch {
        if (!stopped) this.fail()
      } finally {
        checking = false
      }
    }
    const unwatch = activity?.watchWorkbench?.(session.sessionId, kind => {
      if (kind === 'data') this.publish({ type: 'data.changed', invalidate: true })
      else if (kind === 'ready') this.notify('events.resync', {})
      else void refresh()
    })
    if (session.context.capabilities.includes('issues.read'))
      void activity
        ?.subscribeLoopItemChanges?.(event => {
          if (!stopped && String(event.projectId) === this.client.projectId)
            this.publish({
              type: 'issue.updated',
              issueId: event.itemId,
              revision: event.version,
            })
        })
        .then(off => {
          if (stopped) off()
          else release = off
        })
        .catch(() => {
          if (!stopped) this.notify('events.resync', {})
        })
    return () => {
      stopped = true
      local()
      release?.()
      unwatch?.()
    }
  }

  private async receive(data: unknown) {
    const port = this.port
    if (!port || !this.session || typeof data !== 'object' || !data) return
    const { id, method, params = {}, jsonrpc } = data as Record<string, unknown>
    if (jsonrpc !== '2.0' || (typeof id !== 'string' && typeof id !== 'number')) return
    const reply = (payload: object) => {
      if (this.port === port) port.postMessage({ jsonrpc: '2.0', id, ...payload })
    }
    const reject = (code: string) =>
      reply({ error: { code: -32000, message: code, data: { code } } })
    if (
      typeof method !== 'string' ||
      method.length > 80 ||
      (typeof id === 'string' && id.length > 128) ||
      !params ||
      Array.isArray(params) ||
      Object.getPrototypeOf(params) !== Object.prototype
    )
      return reject('INVALID_REQUEST')
    if (!permitsOperation(method, this.capabilities, this.bindings?.unsupportedCapabilities))
      return reject('FORBIDDEN')
    if (this.pending >= requestLimit) return reject('RATE_LIMITED')
    if (Date.now() >= this.deadline) return this.fail()
    this.pending++
    try {
      const result = await this.dispatch(method, params as Record<string, unknown>, this.session)
      reply({ result: result ?? null })
    } catch (error) {
      const e = error as { status?: number; code?: string }
      if (e?.status === 401 || e?.code === 'SESSION_EXPIRED') return this.fail()
      reject(
        e?.status === 403
          ? 'FORBIDDEN'
          : e?.status === 409
            ? 'CONFLICT'
            : e?.status === 429
              ? 'RATE_LIMITED'
              : 'UNAVAILABLE',
      )
    } finally {
      this.pending--
    }
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    session: WorkbenchSession,
  ) {
    const host = this.bindings!
    if (method === 'navigation.setLocation') {
      if (params.loc === host.location.loc) return
      if (!validLocation(params.loc)) throw new Error('INVALID_LOCATION')
      host.onNavigate(
        { installationId: this.installation.id, loc: params.loc },
        params.replace === true,
      )
      return
    }
    if (method === 'ui.setDirty') return host.setDirty(params.dirty === true)
    if (localMethods.has(method)) {
      if (
        method === 'ui.openIssue' &&
        (typeof params.issueId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(params.issueId))
      )
        throw new Error('INVALID_ISSUE')
      const renewed = (await this.client.call(
        session.sessionId,
        'session.renew',
        {},
        this.requests.signal,
      )) as { expiresAt: string }
      if (session !== this.session || !this.visible()) throw new Error('SESSION_EXPIRED')
      this.scheduleRenewal(session, renewed.expiresAt)
      return host.onHostAction(method, params)
    }
    if (method === 'events.subscribe' || method === 'events.unsubscribe')
      return this.changeSubscription(method, params, session)
    const signal = this.requests.signal
    const call = (body: Record<string, unknown>) =>
      this.client.call(session.sessionId, method, body, signal)
    if (method === 'connectors.invoke') {
      return invokeConnector(
        params,
        call,
        host.confirmConnector,
        signal,
        () => session === this.session && this.visible() && Date.now() < this.deadline,
      )
    }
    const result = await call(params)
    if (this.session === session) {
      const event = mutationEvent(method, params, result)
      if (event) this.publish(event)
    }
    return result
  }

  private endSession(session: WorkbenchSession) {
    void this.client.call(session.sessionId, 'session.close', {}).catch(() => {})
  }

  private close() {
    this.requests.abort()
    this.revision++
    window.clearTimeout(this.timeout)
    window.clearTimeout(this.expiry)
    window.clearTimeout(this.lease)
    this.unsubscribe?.()
    this.capabilities.clear()
    this.subscriptions.clear()
    this.notify('session.closed', {})
    this.port?.close()
    this.port = undefined
    if (this.session) this.endSession(this.session)
    this.session = undefined
    this.loaded = false
  }

  private fail = () => {
    this.close()
    this.onStatus('failed')
  }
}
