import { randomUUID } from 'node:crypto'
import { clipboard, ipcMain, systemPreferences, type WebContents } from 'electron'
import {
  passwordOrigin,
  type AccountPage,
  type PasswordEvent,
  type PasswordPrompt,
  type PasswordReply,
  type PasswordRequest,
} from '../shared/browser-passwords.js'
import { BrowserPasswordStore, DuplicateAccount, StaleAccount } from './browser-password-store.js'
import { withPausedPasswordCheck } from './browser-password-handoff.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import { systemSecretProtection } from './secret-protection.js'

type GuestEvent = {
  kind: string
  documentKey: string
  selection: number
  anchor: PasswordPrompt['anchor']
  username: string
  password: string
}
type State = {
  guest: WebContents
  owner: WebContents
  prompt: PasswordPrompt
  documentKey: string
  selection: number
  expiry?: NodeJS.Timeout
  pending?: { username: string; encrypted: string; id?: string; revision?: string }
  success?: boolean
  submitting?: boolean
  filling?: string
  page?: Promise<AccountPage>
  attempt?: number
}
class AuthenticationError extends Error {}

export class BrowserPasswords {
  private store?: BrowserPasswordStore
  private opening?: Promise<BrowserPasswordStore>
  private generation = 0
  private states = new Map<WebContents, State>()
  private tokens = new Map<string, State>()
  private sites = new Map<string, Set<State>>()
  private searches = new WeakMap<WebContents, number>()
  private observed = new WeakSet<WebContents>()
  private resumeChecks = new Map<WebContents, AbortController>()

  constructor(
    private browser: EmbeddedBrowserManager,
    private directory: string,
    private scope: () => Promise<string>,
    private trusted: (owner: WebContents) => boolean,
    private notify: (event: PasswordEvent) => void,
    private reason: () => Promise<string>
  ) {
    ipcMain.on('browser-password:guest', (event, input: GuestEvent) => {
      const guest = event.sender
      if (
        event.senderFrame !== guest.mainFrame ||
        !guest.hostWebContents ||
        !this.trusted(guest.hostWebContents)
      )
        return
      const label = this.browser.labelForContentsId(guest.id)
      if (!label || !this.browser.passwordTarget(label, guest)) return
      void this.fromGuest(guest, label, input).catch(() => this.fail(guest))
    })
    ipcMain.handle(
      'browser-password:request',
      async (event, input: PasswordRequest): Promise<PasswordReply> => {
        const owner = event.sender
        if (event.senderFrame !== owner.mainFrame || !this.trusted(owner))
          return { error: 'failed' }
        if (input.action === 'cancel-search') {
          if (this.searches.get(owner) === input.requestId) this.searches.delete(owner)
          return {}
        }
        if (input.action === 'list') this.searches.set(owner, input.requestId)
        try {
          const store = await this.open()
          const result = await this.request(store, owner, input)
          if (store !== this.store || !this.trusted(owner)) throw new StaleAccount()
          return result
        } catch (error) {
          return {
            error:
              error instanceof AuthenticationError
                ? 'authentication'
                : error instanceof DuplicateAccount
                  ? 'duplicate'
                  : error instanceof StaleAccount
                    ? 'stale'
                    : 'failed',
          }
        }
      }
    )
    browser.passwordGuard = this
  }

  private open() {
    const generation = this.generation
    this.opening ??= this.scope()
      .then(profile => {
        if (generation !== this.generation) throw new StaleAccount()
        this.store = new BrowserPasswordStore(this.directory, profile)
        return this.store
      })
      .catch(error => {
        if (generation === this.generation) this.opening = undefined
        throw error
      })
    return this.opening
  }

  reset() {
    this.generation++
    // A private step can have subframes without a top-level password prompt.
    for (const check of this.resumeChecks.values()) check.abort()
    this.opening = undefined
    this.store?.close()
    this.store = undefined
    for (const guest of this.states.keys()) this.release(guest)
    this.notify({ reset: true })
  }

  private emit(state: State, event: PasswordEvent) {
    if (!state.owner.isDestroyed() && this.trusted(state.owner))
      state.owner.send('browser-password:event', event)
  }
  private drop(guest: WebContents) {
    const state = this.states.get(guest)
    if (!state) return
    clearTimeout(state.expiry)
    this.tokens.delete(state.prompt.token)
    const group = this.sites.get(state.prompt.origin)
    group?.delete(state)
    if (!group?.size) this.sites.delete(state.prompt.origin)
    this.states.delete(guest)
    this.emit(state, { closed: state.prompt.label })
  }
  release(guest: WebContents) {
    this.resumeChecks.get(guest)?.abort()
    this.drop(guest)
    if (!guest.isDestroyed()) guest.send('browser-password:command', { kind: 'reset' })
  }
  private valid(s: State) {
    return (
      this.states.get(s.guest) === s &&
      !s.guest.isDestroyed() &&
      s.guest.hostWebContents === s.owner &&
      this.trusted(s.owner) &&
      this.browser.passwordTarget(s.prompt.label, s.guest) &&
      this.browser.handoff(s.prompt.label) === 'waiting' &&
      new URL(s.guest.getURL()).origin === s.prompt.origin
    )
  }
  private fail(guest: WebContents) {
    const s = this.states.get(guest)
    if (s) {
      s.page = undefined
      s.filling = undefined
    }
    if (s && this.valid(s))
      this.emit(s, { ...s.prompt, accounts: undefined, candidate: undefined, error: true })
  }

  private observe(guest: WebContents) {
    if (this.observed.has(guest)) return
    this.observed.add(guest)
    guest.once('destroyed', () => this.drop(guest))
    const navigate = (url: string) => {
      const state = this.states.get(guest)
      if (!state) return
      if (new URL(url).origin !== state.prompt.origin || (!state.submitting && !state.pending))
        this.drop(guest)
      else if (state.prompt.accounts) {
        state.prompt.accounts = undefined
        this.emit(state, { closed: state.prompt.label })
      }
    }
    guest.on('did-navigate', (_, url, status) => {
      if (status >= 400) this.drop(guest)
      else navigate(url)
    })
    guest.on('did-navigate-in-page', (_, url, main) => {
      if (main) navigate(url)
    })
    guest.on('dom-ready', () => {
      const s = this.states.get(guest)
      if (s && this.valid(s) && (s.submitting || s.pending))
        guest.send('browser-password:command', { kind: 'observe', origin: s.prompt.origin })
    })
  }

  private async select(guest: WebContents, label: string, input: GuestEvent) {
    const origin = passwordOrigin(guest.getURL())
    this.observe(guest)
    const previous = this.states.get(guest)
    const existing =
      previous?.documentKey === input.documentKey && previous.prompt.origin === origin
        ? previous.page
        : undefined
    this.drop(guest)
    if (this.browser.handoff(label) !== 'waiting') this.browser.startHandoff(label)
    const prompt: PasswordPrompt = { label, origin, token: randomUUID(), anchor: input.anchor }
    const s: State = {
      guest,
      owner: guest.hostWebContents!,
      prompt,
      documentKey: input.documentKey,
      selection: input.selection,
    }
    s.page = existing
    this.states.set(guest, s)
    const group = this.sites.get(origin) ?? new Set<State>()
    group.add(s)
    this.sites.set(origin, group)
    this.tokens.set(prompt.token, s)
    const store = await this.open()
    if (!this.valid(s)) return
    guest.send('browser-password:command', {
      kind: 'enable',
      origin,
      documentKey: s.documentKey,
      selection: s.selection,
      save: store.canSave(origin),
    })
    if (!store.preferences().fill) return
    s.page ??= store.accounts(
      origin,
      undefined,
      '',
      () => this.states.get(guest)?.documentKey === input.documentKey && this.store === store
    )
    const { accounts, next } = await s.page
    if (!this.valid(s) || !accounts.length || s.submitting || !s.prompt.anchor) return
    prompt.accounts = accounts
    prompt.more = !!next
    this.emit(s, prompt)
  }

  private invalidate(origin: string) {
    for (const state of this.sites.get(origin) ?? []) {
      state.page = undefined
      if (state.prompt.accounts) this.release(state.guest)
    }
  }

  private async fromGuest(guest: WebContents, label: string, input: GuestEvent) {
    if (input.kind === 'select') return this.select(guest, label, input)
    const s = this.states.get(guest)
    if (!s || !this.valid(s)) return
    if (input.kind === 'failure' && (s.submitting || s.pending)) {
      this.release(guest)
      return
    }
    if (input.kind === 'success' && (s.submitting || s.pending)) {
      s.success = true
      if (s.prompt.candidate) {
        s.prompt.candidate.automatic = true
        this.emit(s, s.prompt)
      }
      return
    }
    if (input.documentKey !== s.documentKey) return
    if (input.kind === 'hide' || input.kind === 'filled') {
      if (input.kind === 'filled' && s.filling) {
        this.store?.used(s.filling)
        s.filling = undefined
      }
      if (s.pending || s.submitting) {
        s.attempt = (s.attempt ?? 0) + 1
        s.pending = undefined
        s.submitting = false
        s.prompt.candidate = undefined
      }
      s.prompt.accounts = undefined
      s.prompt.anchor = undefined
      this.emit(s, { closed: label })
    }
    if (input.kind === 'invalid') {
      s.filling = undefined
      this.fail(guest)
    }
    if (input.kind !== 'submit' || !this.store?.canSave(s.prompt.origin)) return
    const store = this.store
    const login = { username: input.username, password: input.password }
    const attempt = (s.attempt ?? 0) + 1
    s.attempt = attempt
    s.submitting = true
    s.success = false
    s.pending = undefined
    s.prompt.candidate = undefined
    s.prompt.accounts = undefined
    this.emit(s, { closed: label })
    clearTimeout(s.expiry)
    s.expiry = setTimeout(() => this.drop(guest), 60000)
    const match = await store.match(s.prompt.origin, login)
    if (!this.valid(s) || s.attempt !== attempt) return
    if (match?.same) {
      this.drop(guest)
      return
    }
    const encrypted = await systemSecretProtection.encrypt(login.password)
    if (!this.valid(s) || s.attempt !== attempt) return
    s.pending = { username: login.username, encrypted, id: match?.id, revision: match?.revision }
    s.submitting = false
    s.prompt.candidate = { username: login.username, update: !!match, automatic: !!s.success }
    this.emit(s, s.prompt)
  }

  private async promptAction(
    store: BrowserPasswordStore,
    owner: WebContents,
    input: Extract<PasswordRequest, { token: string }>
  ) {
    const state = this.tokens.get(input.token)
    if (!state || state.owner !== owner || !this.valid(state)) throw new StaleAccount()
    const { prompt, guest, pending } = state
    if (input.action === 'more') {
      const after = (await state.page)?.next
      if (!after || !prompt.accounts || !store.preferences().fill) throw new StaleAccount()
      state.page = store.accounts(prompt.origin, after, '', () => this.valid(state))
      const { accounts, next } = await state.page
      if (!this.valid(state) || !prompt.accounts) throw new StaleAccount()
      prompt.accounts = accounts
      prompt.more = !!next
      this.emit(state, prompt)
      return
    }
    if (input.action === 'fill') {
      const account = prompt.accounts?.find(item => item.id === input.id)
      if (
        !store.preferences().fill ||
        !account ||
        (prompt.origin.startsWith('http:') && input.confirmed !== true)
      )
        throw new StaleAccount()
      const login = await store.login(input.id, prompt.origin, account.revision)
      if (
        !this.valid(state) ||
        !prompt.accounts ||
        guest.isLoadingMainFrame() ||
        !store.preferences().fill
      )
        throw new StaleAccount()
      state.filling = input.id
      guest.mainFrame.send('browser-password:command', {
        kind: 'fill',
        origin: prompt.origin,
        selection: state.selection,
        documentKey: state.documentKey,
        login,
      })
      return
    }
    if (input.action === 'never') store.exclude(prompt.origin, true)
    if (input.action === 'save') {
      if (!pending || !store.canSave(prompt.origin)) throw new StaleAccount()
      const password =
        input.password || (await systemSecretProtection.decrypt(pending.encrypted)).result
      const update = pending.username === input.username
      await store.write(
        prompt.origin,
        { username: input.username, password },
        update ? pending.id : undefined,
        update ? pending.revision : undefined,
        () => this.valid(state) && state.pending === pending && store.canSave(prompt.origin)
      )
    }
    this.release(guest)
    if (input.action === 'save') {
      this.invalidate(prompt.origin)
      this.notify({ changed: true })
    }
    if (input.action === 'never') this.notify({ exclusionsChanged: true })
  }

  private async request(
    store: BrowserPasswordStore,
    owner: WebContents,
    input: PasswordRequest
  ): Promise<PasswordReply> {
    if ('token' in input) {
      await this.promptAction(store, owner, input)
      return {}
    }
    switch (input.action) {
      case 'excluded':
        return { excluded: store.excluded(input.after) }
      case 'list': {
        const page = await store.accounts(
          undefined,
          input.after,
          input.search,
          () =>
            this.store === store &&
            !owner.isDestroyed() &&
            this.searches.get(owner) === input.requestId
        )
        return {
          view: {
            ...store.preferences(),
            paged: !!input.after,
            ...page,
          },
        }
      }
      case 'preferences':
        store.configure(input.preferences)
        this.notify({ changed: true, preferences: store.preferences() })
        for (const state of this.states.values()) this.release(state.guest)
        return {}
      case 'allow':
        store.exclude(input.origin, false)
        this.notify({ exclusionsChanged: true })
        return {}
      case 'clear':
        store.clear()
        break
      case 'delete':
        this.invalidate(store.remove(input.id, input.revision))
        break
      case 'write': {
        const login = { ...input.login }
        if (input.id && !login.password)
          login.password = (
            await store.login(input.id, passwordOrigin(input.origin), input.revision)
          ).password
        await store.write(input.origin, login, input.id, input.revision)
        this.invalidate(passwordOrigin(input.origin))
        break
      }
      case 'copy':
      case 'reveal': {
        if (process.platform !== 'darwin' || !systemPreferences.canPromptTouchID())
          throw new AuthenticationError()
        await systemPreferences.promptTouchID(await this.reason()).catch(() => {
          throw new AuthenticationError()
        })
        const login = await store.login(input.id, undefined, input.revision)
        if (store !== this.store || !this.trusted(owner)) throw new StaleAccount()
        if (input.action === 'reveal') return { password: login.password }
        clipboard.writeText(login.password)
        return {}
      }
      default:
        throw new Error('Unknown operation')
    }
    if (input.action === 'clear') for (const guest of this.states.keys()) this.release(guest)
    this.notify({ changed: true })
    return {}
  }

  private safeToResume(guest: WebContents, signal: AbortSignal) {
    const nonce = randomUUID()
    const channel = 'browser-password:checked:' + nonce
    const ipc = guest.ipc
    const frames = guest.mainFrame.framesInSubtree
    if (!frames.includes(guest.mainFrame)) return false
    const pending = new Set(frames)
    return new Promise<boolean>(resolve => {
      const finish = (safe: boolean) => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        ipc.removeListener(channel, receive)
        guest.removeListener('destroyed', cancel)
        guest.removeListener('frame-created', cancel)
        guest.removeListener('did-start-navigation', cancel)
        guest.removeListener('did-frame-navigate', cancel)
        resolve(safe)
      }
      const cancel = () => finish(false)
      const receive = (event: Electron.IpcMainEvent, safe: unknown) => {
        const sender = event.senderFrame
        if (!sender || !pending.delete(sender) || safe !== true) return cancel()
        if (pending.size) return
        // Screenshots include cross-origin pixels. Every frame must still be
        // the same live frame that answered this particular request.
        const current = guest.mainFrame.framesInSubtree
        finish(
          current.length === frames.length &&
            frames.every(
              (frame, i) => current[i] === frame && !frame.isDestroyed() && !frame.detached
            )
        )
      }
      const timeout = setTimeout(cancel, 2000)
      signal.addEventListener('abort', cancel)
      guest.once('destroyed', cancel)
      guest.once('frame-created', cancel)
      guest.once('did-start-navigation', cancel)
      guest.once('did-frame-navigate', cancel)
      ipc.on(channel, receive)
      try {
        for (const frame of frames) frame.send('browser-password:check', nonce)
      } catch {
        cancel()
      }
    })
  }

  async resume(label: string, guest: WebContents, complete: () => void) {
    if (this.resumeChecks.has(guest)) return
    const state = this.states.get(guest)
    if (state?.filling) {
      this.emit(state, { blocked: label })
      return
    }
    const url = guest.getURL()
    const revision = this.browser.privacyRevision(label)
    const deadline = performance.now() + 2000
    const check = new AbortController()
    this.resumeChecks.set(guest, check)
    const commit = () => {
      if (
        state?.filling ||
        !this.browser.passwordTarget(label, guest) ||
        url !== guest.getURL() ||
        this.browser.privacyRevision(label) !== revision ||
        guest.isLoadingMainFrame() ||
        this.states.get(guest) !== state
      )
        return false
      this.release(guest)
      if (!state) guest.hostWebContents?.send('browser-password:event', { closed: label })
      complete()
      return true
    }
    try {
      // Reject known secrets before attaching. A second inspection under a
      // script pause covers closed roots and invalidates stale early replies.
      if (
        (await this.safeToResume(guest, check.signal)) &&
        !check.signal.aborted &&
        (await withPausedPasswordCheck(guest, check.signal, commit, deadline).catch(() => false))
      )
        return
      if (guest.isDestroyed() || check.signal.aborted) return
      if (state) this.emit(state, { blocked: label })
      else guest.hostWebContents?.send('browser-password:event', { blocked: label })
    } finally {
      this.resumeChecks.delete(guest)
    }
  }
}
