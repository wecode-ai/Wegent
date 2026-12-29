import { EventEmitter } from 'node:events'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { WebContents } from 'electron'
import { test, expect, vi, afterEach } from 'vitest'
import { createPasswordFieldGuard } from '../browser-password-fields.js'
import type { PasswordEvent, PasswordRequest, PasswordReply } from '../shared/browser-passwords.js'
import { BrowserPasswordStore, DuplicateAccount, StaleAccount } from './browser-password-store.js'
import { BrowserPasswords } from './browser-passwords.js'
import { withPausedPasswordCheck } from './browser-password-handoff.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'

const ipc = vi.hoisted(() => ({ on: vi.fn(), handle: vi.fn() }))
vi.mock('electron', () => ({
  ipcMain: ipc,
  clipboard: {},
  systemPreferences: { canPromptTouchID: () => false },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from('test:' + value),
    decryptStringAsync: async (value: Buffer) => ({
      result: value.toString().slice(5),
      shouldReEncrypt: false,
    }),
  },
}))
const origin = 'http://example.test:6060'
const login = { username: 'synthetic-user', password: 'fixture-only-123' }
const directories: string[] = []
async function temp() {
  const path = await mkdtemp(join(tmpdir(), 'wework-password-test-'))
  directories.push(path)
  return path
}
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true })
  vi.clearAllMocks()
})

test('isolates accounts, rejects stale or duplicate replacements and matches exact origins after reopen', async () => {
  const directory = await temp()
  const a = new BrowserPasswordStore(directory, 'a')
  const id = await a.write(origin + '/login', login)
  await expect(a.write(origin, login)).rejects.toThrow(DuplicateAccount)
  const first = await a.match(origin, login)
  expect(first?.same).toBe(true)
  const changed = { ...login, password: 'updated-fixture' }
  await a.write(origin, changed, id, first?.revision)
  await expect(a.write(origin, login, id, first?.revision)).rejects.toThrow(StaleAccount)
  expect(() => a.remove(id, first!.revision)).toThrow(StaleAccount)
  await expect(a.login(id, origin, first!.revision)).rejects.toThrow(StaleAccount)
  await expect(a.login(id, 'http://example.test:6061')).rejects.toThrow(StaleAccount)
  await expect(a.login(id, 'https://example.test:6060')).rejects.toThrow(StaleAccount)
  a.exclude(origin, true)
  a.close()
  const b = new BrowserPasswordStore(directory, 'b')
  expect(b.canSave(origin)).toBe(true)
  expect((await b.accounts()).accounts).toEqual([])
  await expect(b.login(id)).rejects.toThrow(StaleAccount)
  const pending = b.write(origin, login)
  b.clear()
  await expect(pending).rejects.toThrow(StaleAccount)
  expect((await b.accounts()).accounts).toEqual([])
  await b.write(origin, login)
  expect((await b.match(origin, login))?.same).toBe(true)
  b.close()
  const reopened = new BrowserPasswordStore(directory, 'a')
  expect(reopened.canSave(origin)).toBe(false)
  expect(await reopened.login(id, origin)).toEqual(changed)
  const file = await readFile(join(directory, 'browser-passwords.sqlite'))
  expect(file.includes(login.username)).toBe(false)
  expect(file.includes(changed.password)).toBe(false)
  reopened.close()
})

test('keeps decryption bounded per page and serves search across cursors', async () => {
  const store = new BrowserPasswordStore(await temp(), 'a')
  for (let i = 0; i < 23; i++) await store.write(origin, { ...login, username: 'login' + i })
  for (let i = 0; i < 21; i++) store.exclude('https://site' + i + '.test', true)
  const excluded = store.excluded()
  expect(excluded.sites).toHaveLength(20)
  const rest = store.excluded(excluded.next)
  expect(new Set([...excluded.sites, ...rest.sites]).size).toBe(21)
  expect(rest.next).toBeUndefined()
  const first = await store.accounts(origin)
  const second = await store.accounts(origin, first.next)
  expect(first.accounts).toHaveLength(20)
  expect(new Set([...first.accounts, ...second.accounts].map(a => a.id)).size).toBe(23)
  expect(second.next).toBeUndefined()
  expect(
    (await store.accounts(undefined, undefined, 'LOGIN21')).accounts.map(a => a.username)
  ).toEqual(['login21'])
  await expect(store.accounts(origin, undefined, '', () => false)).rejects.toThrow(StaleAccount)
  store.close()
})

test('keeps a revealed replacement private until cleared without blocking unrelated fields', () => {
  const guard = createPasswordFieldGuard()
  const form = {} as HTMLFormElement
  const ownerDocument = {} as Document
  const input = (props: Partial<HTMLInputElement>) =>
    ({
      form,
      ownerDocument,
      type: 'text',
      id: '',
      name: '',
      value: 'fixture',
      ...props,
    }) as HTMLInputElement
  const original = input({ type: 'password', id: 'login-entry', name: 'entry' })
  guard.remember(original)
  original.type = 'text'
  expect(guard.isPopulated(original)).toBe(true)
  expect(guard.isPopulated(input({ id: original.id }))).toBe(true)
  expect(guard.isPopulated(input({ name: original.name }))).toBe(true)
  expect(guard.isPopulated(input({ name: original.name, form: null }))).toBe(false)
  expect(guard.isPopulated(input({ id: original.id, value: '' }))).toBe(false)
  const parentElement = {} as HTMLElement
  guard.remember(input({ type: 'password', parentElement }))
  expect(guard.isPopulated(input({ parentElement }))).toBe(true)
  expect(guard.isPopulated(input({ name: 'username' }))).toBe(false)
  expect(createPasswordFieldGuard().isPopulated(input({ id: original.id }))).toBe(false)
})

test('a late attachment after timeout releases only the handoff session', async () => {
  const attached = new Set(['shared'])
  let finish!: () => void
  const session = Object.assign(new EventEmitter(), {
    isAttached: () => true,
    async sendCommand(method: string, params: { sessionId: string }) {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main' } }
      if (method === 'Target.attachToTarget') {
        await new Promise<void>(resolve => {
          finish = resolve
        })
        attached.add('late')
        return { sessionId: 'late' }
      }
      if (method === 'Target.detachFromTarget') attached.delete(params.sessionId)
    },
  })
  const guest = Object.assign(new EventEmitter(), {
    mainFrame: { framesInSubtree: [{}] },
    debugger: session,
  })
  const complete = vi.fn()
  vi.useFakeTimers()
  try {
    const checking = withPausedPasswordCheck(
      guest as unknown as WebContents,
      new AbortController().signal,
      complete
    )
    const timeout = expect(checking).rejects.toThrow('Handoff check timed out')
    await vi.advanceTimersByTimeAsync(2000)
    await timeout
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(complete).not.toHaveBeenCalled()
    expect([...attached]).toEqual(['shared'])
    expect(session.eventNames()).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

test('refuses subframes, stale prompts, unconfirmed HTTP fills and resume with a populated password', async () => {
  const host = { mainFrame: {}, isDestroyed: () => false, send: vi.fn() }
  const frame = {
    send: vi.fn(),
    isDestroyed: () => false,
    get framesInSubtree() {
      return [this, child]
    },
  }
  const child = { send: vi.fn(), isDestroyed: () => false, detached: false }
  const replies = new EventEmitter()
  const paused = new Set<string>()
  let populatedAfterReply = false
  let failInspection = false
  const debuggerEvents = new EventEmitter()
  const session = Object.assign(debuggerEvents, {
    isAttached: () => true,
    async sendCommand(method: string, params: Record<string, unknown>, id: string) {
      const message = (name: string, data = {}) =>
        debuggerEvents.emit('message', {}, name, data, id)
      switch (method) {
        case 'Target.getTargetInfo':
          return { targetInfo: { targetId: 'main' } }
        case 'Target.getTargets':
          return { targetInfos: [{ targetId: 'child', parentFrameId: 'main' }] }
        case 'Target.attachToTarget':
          return { sessionId: params.targetId }
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id } } }
        case 'Runtime.enable':
          message('Runtime.executionContextCreated', {
            context: {
              id: 1,
              name: 'Electron Isolated Context',
              auxData: { frameId: id, type: 'isolated' },
            },
          })
          break
        case 'Runtime.evaluate':
          if (params.expression === 'debugger;') {
            paused.add(id)
            message('Debugger.paused')
            return new Promise<void>(resolve => debuggerEvents.once('resume-' + id, resolve))
          }
          if (failInspection) throw new Error('Renderer unavailable')
          return { result: { value: populatedAfterReply && id === 'main' ? -1 : 0 } }
        case 'DOM.performSearch':
          return { resultCount: 0 }
        case 'Debugger.resume':
          paused.delete(id)
          debuggerEvents.emit('resume-' + id)
          break
      }
    },
  })
  let canResume = false
  frame.send.mockImplementation((channel, nonce) => {
    if (channel === 'browser-password:check')
      replies.emit('browser-password:checked:' + nonce, { senderFrame: frame }, canResume)
  })
  let url = origin
  const guest = Object.assign(new EventEmitter(), {
    debugger: session,
    mainFrame: frame,
    ipc: replies,
    hostWebContents: host,
    getURL: () => url,
    isLoadingMainFrame: () => false,
    isDestroyed: () => false,
    send: vi.fn(),
  })
  let privateStep = false
  const browser = {
    labelForContentsId: () => 'tab',
    passwordTarget: () => true,
    handoff: () => (privateStep ? 'waiting' : undefined),
    startHandoff: () => {
      privateStep = true
    },
    privacyRevision: () => 1,
  }
  const guard = new BrowserPasswords(
    browser as unknown as EmbeddedBrowserManager,
    await temp(),
    async () => 'a',
    owner => owner === (host as unknown as WebContents),
    () => {},
    async () => 'test'
  )
  const handle = ipc.handle.mock.calls[0][1]
  const request = (input: PasswordRequest, senderFrame = host.mainFrame): Promise<PasswordReply> =>
    handle({ sender: host, senderFrame }, input)
  const send = (input: object) =>
    ipc.on.mock.calls[0][1]({ sender: guest, senderFrame: frame }, input)
  const events = () => host.send.mock.calls.map(([, value]) => value as PasswordEvent)
  expect(await request({ action: 'list', requestId: 1 }, {})).toEqual({ error: 'failed' })
  expect(await request({ action: 'write', origin, login })).toEqual({})
  const search = request({ action: 'list', requestId: 2, search: 'unmatched' })
  expect(await request({ action: 'cancel-search', requestId: 2 })).toEqual({})
  expect(await search).toEqual({ error: 'stale' })
  send({
    kind: 'select',
    documentKey: 'doc',
    selection: 1,
    anchor: { x: 0, y: 0, width: 1, height: 1 },
  })
  await vi.waitFor(() => expect(events().some(event => 'accounts' in event)).toBe(true))
  expect(privateStep).toBe(true)
  const prompt = events().find(event => 'accounts' in event)!
  if (!('accounts' in prompt)) throw new Error('Missing selection')
  const { id, revision } = prompt.accounts![0]
  const fill = { action: 'fill' as const, token: prompt.token, id, confirmed: false }
  expect(await request(fill)).toEqual({ error: 'stale' })
  expect(frame.send).not.toHaveBeenCalled()
  expect(await request({ ...fill, confirmed: true })).toEqual({})
  expect(frame.send).toHaveBeenCalledWith(
    'browser-password:command',
    expect.objectContaining({ login, documentKey: 'doc', selection: 1 })
  )
  send({ kind: 'filled', documentKey: 'doc' })
  const resume = vi.fn(() => [...paused])
  await guard.resume('tab', guest as unknown as WebContents, resume)
  expect(resume).not.toHaveBeenCalled()
  expect(events()).toContainEqual({ blocked: 'tab' })
  expect(await request({ action: 'reveal', id, revision })).toEqual({
    error: 'authentication',
  })
  const replacement = { ...login, password: 'replacement-fixture' }
  send({ kind: 'submit', documentKey: 'doc', ...replacement })
  send({ kind: 'failure', documentKey: 'doc' })
  expect(await request({ action: 'save', token: prompt.token, username: login.username })).toEqual({
    error: 'stale',
  })
  send({
    kind: 'select',
    documentKey: 'retry',
    selection: 2,
    anchor: { x: 0, y: 0, width: 1, height: 1 },
  })
  await vi.waitFor(() => expect(events().filter(event => 'accounts' in event)).toHaveLength(2))
  send({ kind: 'submit', documentKey: 'retry', ...replacement })
  guest.emit('did-navigate', {}, origin + '/dashboard', 200)
  send({ kind: 'success', documentKey: 'next' })
  await vi.waitFor(() =>
    expect(events().some(event => 'candidate' in event && event.candidate?.automatic)).toBe(true)
  )
  const candidate = events().find(event => 'candidate' in event && event.candidate?.automatic)
  if (!candidate || !('candidate' in candidate)) throw new Error('Missing update')
  expect(candidate.candidate?.update).toBe(true)
  expect(JSON.stringify(events())).not.toContain(replacement.password)
  expect(
    await request({ action: 'save', token: candidate.token, username: login.username })
  ).toEqual({})
  const persisted = new BrowserPasswordStore(directories[0], 'a')
  expect(await persisted.login(id, origin)).toEqual(replacement)
  persisted.close()
  url = 'https://other.test'
  guest.emit('did-navigate', {}, url, 200)
  expect(await request({ ...fill, confirmed: true })).toEqual({ error: 'stale' })
  canResume = true
  const resumeTab = () => guard.resume('tab', guest as unknown as WebContents, resume)
  const answer = (senderFrame: typeof frame | typeof child, safe: boolean) =>
    child.send.mockImplementationOnce((channel, nonce) => {
      expect(channel).toBe('browser-password:check')
      replies.emit('browser-password:checked:' + nonce, { senderFrame }, safe)
    })
  answer(child, false)
  await resumeTab()
  expect(resume).not.toHaveBeenCalled()
  answer(frame, true)
  await resumeTab()
  expect(resume).not.toHaveBeenCalled()
  const navigating = resumeTab()
  guest.emit('did-start-navigation')
  await navigating
  expect(resume).not.toHaveBeenCalled()
  child.detached = true
  answer(child, true)
  await resumeTab()
  expect(resume).not.toHaveBeenCalled()
  child.detached = false
  const checking = resumeTab()
  const [channel] = replies.eventNames()
  await resumeTab()
  expect(replies.eventNames()).toEqual([channel])
  guard.release(guest as unknown as WebContents)
  expect(replies.eventNames()).toEqual([])
  replies.emit(channel, { senderFrame: child }, true)
  await checking
  expect(resume).not.toHaveBeenCalled()
  const changingProfile = resumeTab()
  const [oldProfileChannel] = replies.eventNames()
  guard.reset()
  expect(replies.eventNames()).toEqual([])
  replies.emit(oldProfileChannel, { senderFrame: child }, true)
  await changingProfile
  expect(resume).not.toHaveBeenCalled()
  // The main frame was clear when it answered. It changed while the child
  // was still handling its request.
  child.send.mockImplementationOnce((_, nonce) => {
    populatedAfterReply = true
    replies.emit('browser-password:checked:' + nonce, { senderFrame: child }, true)
  })
  await resumeTab()
  expect(resume).not.toHaveBeenCalled()
  expect(paused.size).toBe(0)
  populatedAfterReply = false
  failInspection = true
  answer(child, true)
  await resumeTab()
  expect(resume).not.toHaveBeenCalled()
  expect(paused.size).toBe(0)
  failInspection = false
  answer(child, true)
  await guard.resume('tab', guest as unknown as WebContents, resume)
  expect(resume).toHaveBeenCalledOnce()
  expect(resume).toHaveReturnedWith(['main', 'child'])
  expect(paused.size).toBe(0)
  expect(session.eventNames()).toEqual([])
  expect(replies.eventNames()).toEqual([])
  expect(guest.listenerCount('frame-created')).toBe(0)
  expect(JSON.stringify(events())).not.toContain(login.password)
  guard.reset()
})
