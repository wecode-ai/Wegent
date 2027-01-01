import { gzipSync, strToU8 } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import { FollowUpQueue, FollowUpRegistry, pendingMessage } from '@/domain/followUpQueue'
import { localRuntimeFileReference } from '@/domain/localRuntimeFiles'
import { RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import type { Attachment, RuntimeAttachment } from '@/types/runtime'
import * as transcriptBinding from '../../modules/wework-transcript'
import {
  LocalRuntime,
  type LocalRuntimeEvent,
  type LocalRuntimeStatus,
  type NativeLocalRuntime,
} from './localRuntime'
import { uploadAttachmentBatch } from './attachmentUploadBatch'
import { LocalRuntimeApi } from './localRuntimeApi'
import { MobileRequestNotSentError } from './mobileAbort'
import { RuntimeApi } from './runtimeApi'
import { RuntimeStream } from './runtimeStream'
import { LocalCodexLogin } from './localCodexLogin'
import { setDiagnosticRecording } from './mobileDiagnostics'

const scope = 'a'.repeat(64)
const deviceId = `mobile-local:phone:${scope}`
const config = {
  backendUrl: 'https://wegent.test',
  apiBaseUrl: 'https://wegent.test/api',
  accessToken: 'old',
  socketBaseUrl: 'https://wegent.test',
  socketPath: '/socket.io',
}

function fixture(initial: Partial<LocalRuntimeStatus> = {}) {
  let status: LocalRuntimeStatus = {
    supported: true,
    state: 'running',
    accountScope: scope,
    deviceId,
    generation: 1,
    background: 'notRequested',
    ...initial,
  }
  const listeners = new Map<string, (value: never) => void>()
  const native = {
    getStatusAsync: vi.fn(async () => status),
    startAsync: vi.fn(async () => {
      status = {
        ...status,
        state: 'running',
        accountScope: scope,
        deviceId,
        generation: status.generation + 1,
      }
      return status
    }),
    stopAsync: vi.fn(async () => {
      status = { ...status, state: 'stopped' }
    }),
    requestAsync: vi.fn<NativeLocalRuntime['requestAsync']>(async () => ({
      type: 'response',
      id: 'native-1',
      ok: true,
      result: { accepted: true },
    })),
    importFileAsync: vi.fn<NativeLocalRuntime['importFileAsync']>(async () => ({
      importId: 'note',
      path: '/root/attachments/1/note.txt',
      size: 12,
    })),
    finishImports: vi.fn<NativeLocalRuntime['finishImports']>(() => true),
    getEventsAsync: vi.fn<NativeLocalRuntime['getEventsAsync']>(async () => ({
      events: [],
      latestSequence: 0,
    })),
    addListener: vi.fn((name: string, listener: (value: never) => void) => {
      listeners.set(name, listener)
      return { remove: () => listeners.delete(name) }
    }),
  }
  const runtime = new LocalRuntime(native as unknown as NativeLocalRuntime, scope)
  return {
    native,
    runtime,
    emit: (name: string, value: unknown) => {
      if (name === 'onRuntimeStatus') status = value as LocalRuntimeStatus
      listeners.get(name)?.(value as never)
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function journalEvent(sequence: number, generation = 1): LocalRuntimeEvent {
  return {
    sequence,
    generation,
    event: { event: 'runtime.tasks.changed', payload: { sequence } },
  }
}

type JournalPage = Awaited<ReturnType<NativeLocalRuntime['getEventsAsync']>>

describe('phone-local runtime ownership and lifecycle', () => {
  it('shares account reads within one generation and prevents late lists from reversing a switch', async () => {
    const { runtime, native, emit } = fixture()
    await runtime.initialize()
    const previous = deferred<unknown>()
    const entry = (id: string) => ({
      type: 'response',
      ok: true,
      result: { activeAccountId: id, accounts: [{ id, accountType: 'chatgpt' }] },
    })
    native.requestAsync.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(entry('new'))
    const read = runtime.readAccounts()
    const other = runtime.readAccounts()
    await runtime.switchAccount('new')
    previous.resolve(entry('old'))
    await Promise.all([read, other])
    expect(runtime.accounts()?.activeAccountId).toBe('new')
    expect(native.requestAsync).toHaveBeenCalledTimes(2)
    emit('onRuntimeStatus', { ...runtime.status, generation: 2 })
    expect(runtime.accounts()).toBeUndefined()
    expect(runtime.activeAccountType()).toBeUndefined()
  })
  it('keeps a missing native runtime isolated and rejects local operations explicitly', async () => {
    const runtime = new LocalRuntime(null, scope)
    await runtime.initialize()
    expect(runtime.status.supported).toBe(false)
    expect(runtime.device()).toBeNull()
    await expect(runtime.start()).rejects.toThrow('不支持')
  })

  it('drains the previous account before mounting a new one and coalesces starts', async () => {
    const { native, runtime } = fixture({ accountScope: 'b'.repeat(64) })
    await runtime.initialize()
    expect(runtime.device()).toBeNull()
    await Promise.all([runtime.start(), runtime.start()])
    expect(native.stopAsync).toHaveBeenCalledExactlyOnceWith({ accountScope: 'b'.repeat(64) })
    expect(native.startAsync).toHaveBeenCalledOnce()
    expect(native.stopAsync.mock.invocationCallOrder[0]).toBeLessThan(
      native.startAsync.mock.invocationCallOrder[0]!
    )
    expect(runtime.device()?.device_type).toBe('local')
    await runtime.request('runtime.tasks.list')
    expect(native.requestAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ accountScope: scope })
    )
  })

  it('never switches filesystems when old guest processes cannot be stopped', async () => {
    const { runtime, native } = fixture({ accountScope: 'previous' })
    native.stopAsync.mockRejectedValue(new Error('guest threads still alive'))
    await expect(runtime.start()).rejects.toThrow('guest threads still alive')
    expect(native.startAsync).not.toHaveBeenCalled()
  })

  it('waits for native stop completion before starting the same phone environment', async () => {
    const { runtime, native, emit } = fixture({ state: 'stopping' })
    await runtime.initialize()
    const starting = runtime.start()
    await vi.waitFor(() => expect(native.getStatusAsync).toHaveBeenCalledTimes(3))
    expect(native.startAsync).not.toHaveBeenCalled()
    const stopped = { ...runtime.status, state: 'stopped' as const }
    native.getStatusAsync.mockResolvedValueOnce(stopped)
    emit('onRuntimeStatus', stopped)
    await starting
    expect(native.startAsync).toHaveBeenCalledOnce()
    expect(runtime.status.state).toBe('running')
  })

  it('waits for the previous profile to stop through intermediate background notifications', async () => {
    const stopping: LocalRuntimeStatus = {
      supported: true,
      state: 'stopping',
      accountScope: 'b'.repeat(64),
      generation: 1,
      background: 'active',
    }
    const { runtime, native, emit } = fixture(stopping)
    await runtime.initialize()
    const starting = runtime.start()
    const settled = starting.catch(() => undefined)
    try {
      await vi.waitFor(() => expect(native.getStatusAsync).toHaveBeenCalledTimes(3))
      emit('onRuntimeStatus', { ...stopping, background: 'completed' })
      await vi.waitFor(() =>
        expect(native.getStatusAsync.mock.calls.length).toBeGreaterThanOrEqual(4)
      )
      expect(runtime.status.accountScope).toBeUndefined()
      expect(native.stopAsync).not.toHaveBeenCalled()
      expect(native.startAsync).not.toHaveBeenCalled()

      const stopped = { ...stopping, state: 'stopped' as const }
      emit('onRuntimeStatus', stopped)
      await starting
      expect(native.stopAsync).not.toHaveBeenCalled()
      expect(native.startAsync).toHaveBeenCalledOnce()
      expect(runtime.status.accountScope).toBe(scope)
    } finally {
      runtime.dispose()
      await settled
    }
  })

  it('preserves a previous profile shutdown failure without retrying stop or mounting a guest', async () => {
    const stopping: LocalRuntimeStatus = {
      supported: true,
      state: 'stopping',
      accountScope: 'b'.repeat(64),
      generation: 1,
      background: 'active',
    }
    const { runtime, native, emit } = fixture(stopping)
    await runtime.initialize()
    const starting = runtime.start()
    const rejected = expect(starting).rejects.toThrow('guest threads still alive')
    await vi.waitFor(() => expect(native.getStatusAsync).toHaveBeenCalledTimes(3))
    const failed = { ...stopping, state: 'failed' as const, error: 'guest threads still alive' }
    emit('onRuntimeStatus', failed)
    await rejected
    expect(native.stopAsync).not.toHaveBeenCalled()
    expect(native.startAsync).not.toHaveBeenCalled()
    expect(runtime.status.accountScope).toBeUndefined()
    runtime.dispose()
  })

  it('does not restart an explicitly stopped environment on foreground', async () => {
    const { runtime, native } = fixture()
    await runtime.start()
    await runtime.stop()
    await runtime.resume()
    expect(native.startAsync).toHaveBeenCalledOnce()
    expect(runtime.status.state).toBe('stopped')
  })

  it('cancels a waiting start when the old phone profile is disposed', async () => {
    const { runtime, native } = fixture({ state: 'stopping' })
    const starting = runtime.start()
    const cancelled = expect(starting).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(native.getStatusAsync).toHaveBeenCalledTimes(2))
    runtime.dispose()
    await cancelled
    expect(native.startAsync).not.toHaveBeenCalled()
  })

  it('surfaces failed native shutdown rather than mounting another guest', async () => {
    const { runtime, native, emit } = fixture({ state: 'stopping' })
    const starting = runtime.start()
    const rejected = expect(starting).rejects.toThrow('guest threads still alive')
    await vi.waitFor(() => expect(native.getStatusAsync).toHaveBeenCalledTimes(2))
    const failed = {
      ...runtime.status,
      state: 'failed' as const,
      error: 'guest threads still alive',
    }
    native.getStatusAsync.mockResolvedValue(failed)
    emit('onRuntimeStatus', failed)
    await rejected
    expect(native.startAsync).not.toHaveBeenCalled()
  })

  it('deduplicates journal events, rejects obsolete generations, and recovers gaps', async () => {
    const { runtime, emit } = fixture()
    await runtime.initialize()
    const event = vi.fn()
    const recovery = vi.fn()
    runtime.onEvent(event)
    runtime.onRecovery(recovery)
    const envelope = {
      sequence: 1,
      generation: 1,
      event: { event: 'response.created', payload: { taskId: 'task' } },
    }
    emit('onRuntimeEvent', envelope)
    emit('onRuntimeEvent', envelope)
    emit('onRuntimeEvent', { ...envelope, sequence: 2, generation: 0 })
    emit('onRuntimeEvent', { ...envelope, sequence: 3 })
    expect(event).toHaveBeenCalledTimes(2)
    expect(event.mock.calls[0]![0].payload.deviceId).toBe(deviceId)
    expect(recovery).toHaveBeenCalledOnce()
    emit('onRuntimeStatus', { ...runtime.status, accountScope: 'another' })
    await expect(runtime.request('runtime.tasks.list')).rejects.toThrow('启动')
  })

  it('submits work and its lease ownership in one native request and preserves native failures', async () => {
    const { runtime, native } = fixture()
    await runtime.initialize()
    const timeout = new Error('timeout')
    native.requestAsync.mockRejectedValueOnce(timeout)
    await expect(
      runtime.requestUserWork('task', 'Work', 'runtime.tasks.send', { taskId: 'task' })
    ).rejects.toBe(timeout)
    expect(native.requestAsync).toHaveBeenCalledExactlyOnceWith({
      accountScope: scope,
      method: 'runtime.tasks.send',
      params: { taskId: 'task' },
      timeoutMs: 75_000,
      userWork: { taskId: 'task', title: 'Work' },
    })
  })

  it.each([true, false])(
    'unwraps accepted=%s without another JS lifecycle call',
    async accepted => {
      const { runtime, native } = fixture()
      await runtime.initialize()
      native.requestAsync.mockResolvedValueOnce({
        type: 'response',
        ok: true,
        id: 'work',
        result: { accepted },
      })
      await expect(
        runtime.requestUserWork('task', 'Work', 'runtime.tasks.send', { taskId: 'task' })
      ).resolves.toEqual({ accepted })
      expect(native.requestAsync).toHaveBeenCalledOnce()
    }
  )

  it('retains executor failure metadata for atomic user work', async () => {
    const { runtime, native } = fixture()
    await runtime.initialize()
    const error = { message: 'busy', code: 'runtime_busy', retryable: true }
    native.requestAsync.mockResolvedValueOnce({ type: 'response', ok: false, id: 'work', error })
    await expect(
      runtime.requestUserWork('task', 'Work', 'runtime.tasks.send', { taskId: 'task' })
    ).rejects.toMatchObject(error)
    expect(native.requestAsync).toHaveBeenCalledOnce()
  })

  it.each([{ state: 'stopped' as const }, { accountScope: 'other-account' }])(
    'rejects user work before native dispatch when the owned runtime is unavailable: %j',
    async status => {
      const { runtime, native } = fixture(status)
      await runtime.initialize()
      const request = runtime.requestUserWork('task', 'Work', 'runtime.tasks.send', {
        taskId: 'task',
      })
      await expect(request).rejects.toThrow('启动')
      await expect(request).rejects.toBeInstanceOf(MobileRequestNotSentError)
      expect(native.requestAsync).not.toHaveBeenCalled()
    }
  )

  it.each([{ generation: 2 }, { accountScope: 'other-account' }])(
    'rejects obsolete user-work results after native ownership changes: %j',
    async status => {
      const { runtime, native, emit } = fixture()
      await runtime.initialize()
      const response = deferred<unknown>()
      native.requestAsync.mockReturnValueOnce(response.promise)
      const request = runtime.requestUserWork('task', 'Work', 'runtime.tasks.send', {
        taskId: 'task',
      })
      emit('onRuntimeStatus', { ...runtime.status, ...status })
      response.resolve({ type: 'response', ok: true, id: 'work', result: { accepted: true } })
      await expect(request).rejects.toThrow('执行环境已变化')
      await expect(request).rejects.not.toBeInstanceOf(MobileRequestNotSentError)
    }
  )

  it('merges live events with journal login completion and coalesces concurrent recovery', async () => {
    const { runtime, native, emit } = fixture()
    await runtime.initialize()
    const login = new LocalCodexLogin({
      onEvent: listener => runtime.onEvent(listener),
      request: vi.fn().mockResolvedValue({
        type: 'chatgptDeviceCode',
        loginId: 'login-1',
        userCode: 'CODE',
        verificationUrl: 'https://auth.openai.com/codex/device',
        processGeneration: 4,
      }),
    })
    await login.start()
    const page = deferred<JournalPage>()
    native.getEventsAsync.mockReturnValue(page.promise)
    const first = runtime.recover()
    const second = runtime.recover()
    expect(second).toBe(first)
    await vi.waitFor(() => expect(native.getEventsAsync).toHaveBeenCalledOnce())
    emit('onRuntimeEvent', journalEvent(2))
    page.resolve({
      events: [
        {
          sequence: 1,
          generation: 1,
          event: {
            event: 'runtime.codex.auth.login.completed',
            payload: { loginId: 'login-1', success: true, processGeneration: 4 },
          },
        },
      ],
      latestSequence: 1,
    })
    await Promise.all([first, second])
    expect(login.snapshot).toEqual({ login: null, error: null, completed: 1 })
    expect(native.getEventsAsync).toHaveBeenCalledOnce()
  })

  it('keeps the replay watermark on failure and retries the missing prefix before buffered live events', async () => {
    const { runtime, native, emit } = fixture()
    await runtime.initialize()
    const delivered: number[] = []
    runtime.onEvent(event => delivered.push((event.payload as { sequence: number }).sequence))
    const failure = deferred<JournalPage>()
    native.getEventsAsync
      .mockResolvedValueOnce({ events: [journalEvent(1)], latestSequence: 2, hasMore: true })
      .mockReturnValueOnce(failure.promise)
    const recovering = runtime.recover()
    const rejected = expect(recovering).rejects.toThrow('journal unavailable')
    await vi.waitFor(() => expect(native.getEventsAsync).toHaveBeenCalledTimes(2))
    emit('onRuntimeEvent', journalEvent(3))
    failure.reject(new Error('journal unavailable'))
    await rejected
    emit('onRuntimeEvent', journalEvent(4))
    expect(delivered).toEqual([])
    native.getEventsAsync.mockResolvedValueOnce({
      events: [journalEvent(1), journalEvent(2), journalEvent(3)],
      latestSequence: 3,
    })
    await runtime.recover()
    expect(native.getEventsAsync.mock.calls.map(([input]) => input.afterSequence)).toEqual([
      0, 1, 0,
    ])
    expect(delivered).toEqual([1, 2, 3, 4])
  })

  it('discards an obsolete recovery buffer when the native generation changes', async () => {
    const { runtime, native, emit } = fixture()
    await runtime.initialize()
    const delivered: number[] = []
    runtime.onEvent(event => delivered.push((event.payload as { sequence: number }).sequence))
    const obsolete = deferred<JournalPage>()
    native.getEventsAsync.mockReturnValueOnce(obsolete.promise)
    const recovering = runtime.recover()
    const rejected = expect(recovering).rejects.toThrow('执行环境已变化')
    await vi.waitFor(() => expect(native.getEventsAsync).toHaveBeenCalledOnce())
    emit('onRuntimeEvent', journalEvent(2))
    const status = { ...runtime.status, generation: 2 }
    native.getStatusAsync.mockResolvedValue(status)
    emit('onRuntimeStatus', status)
    emit('onRuntimeEvent', journalEvent(10, 2))
    obsolete.resolve({ events: [journalEvent(1)], latestSequence: 1 })
    await rejected
    expect(delivered).toEqual([])
    native.getEventsAsync.mockResolvedValueOnce({ events: [journalEvent(9, 2)], latestSequence: 9 })
    await runtime.recover()
    expect(delivered).toEqual([9, 10])
  })

  it.each([false, true])(
    'reports recovery transport state only with opt-in (%s) and no private data',
    async enabled => {
      const { runtime, native, emit } = fixture()
      await runtime.initialize()
      const info = vi.spyOn(console, 'info').mockImplementation(() => {})
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      setDiagnosticRecording(enabled)
      try {
        const page = deferred<JournalPage>()
        native.getEventsAsync.mockReturnValueOnce(page.promise)
        const cause = new Error('sensitive-auth-detail')
        const recovering = expect(runtime.recover()).rejects.toBe(cause)
        await vi.waitFor(() => expect(native.getEventsAsync).toHaveBeenCalledOnce())
        emit('onRuntimeEvent', {
          ...journalEvent(1),
          event: { event: 'response.output_text.delta', payload: { content: 'private-message' } },
        })
        page.reject(cause)
        await recovering
        if (enabled)
          expect(info).toHaveBeenCalledWith('[LocalRuntime] Recovery failed', {
            state: 'running',
            generation: 1,
            sequence: 0,
            bufferedEvents: 1,
            buffering: true,
            eventListeners: 0,
          })
        else expect(info).not.toHaveBeenCalled()
        expect(warning).not.toHaveBeenCalled()
        const diagnostic = JSON.stringify([...info.mock.calls, ...warning.mock.calls])
        expect(diagnostic).not.toContain('sensitive-auth-detail')
        expect(diagnostic).not.toContain('private-message')
      } finally {
        setDiagnosticRecording(false)
        info.mockRestore()
        warning.mockRestore()
      }
    }
  )

  it('drains recovery state after stop/start without requiring an App foreground transition', async () => {
    const { runtime, native, emit } = fixture()
    await runtime.initialize()
    const delivered: number[] = []
    runtime.onEvent(event => delivered.push((event.payload as { sequence: number }).sequence))
    native.getEventsAsync.mockRejectedValueOnce(new Error('journal unavailable'))
    await expect(runtime.recover()).rejects.toThrow('journal unavailable')
    emit('onRuntimeEvent', journalEvent(2))
    await runtime.stop()
    native.getEventsAsync.mockResolvedValueOnce({ events: [journalEvent(9, 2)], latestSequence: 9 })
    await runtime.start()
    emit('onRuntimeEvent', journalEvent(10, 2))
    expect(runtime.status.state).toBe('running')
    expect(delivered).toEqual([9, 10])
  })
})

describe('phone-local PC protocol adapter', () => {
  function draftFile(file: RuntimeAttachment): Attachment {
    return {
      id: file.id,
      filename: file.filename,
      file_size: file.fileSize,
      mime_type: file.mimeType,
      file_extension: '.txt',
      status: 'ready',
      created_at: new Date().toISOString(),
      local_path: file.localPath,
      workspace_file: file.workspaceFile,
    }
  }

  function files(...uploads: RuntimeAttachment[]) {
    return { attachmentIds: uploads.map(file => file.id), localAttachments: uploads.map(draftFile) }
  }

  async function setup() {
    const fixtureValue = fixture()
    await fixtureValue.runtime.initialize()
    let token = 'initial'
    const local = new LocalRuntimeApi(fixtureValue.runtime, config, () => token, {
      id: 7,
      user_name: 'tester',
    })
    const api = new RuntimeApi(config, undefined, () => token, undefined, local)
    return {
      ...fixtureValue,
      local,
      api,
      setToken: (value: string) => {
        token = value
      },
    }
  }
  const create = {
    schemaVersion: 2 as const,
    deviceId,
    taskId: 'task',
    runtime: 'codex' as const,
    workspacePath: '/root/project',
    message: 'write a file',
    title: 'Write',
    clientUserMessageId: 'user-1',
    modelId: 'account-model',
    modelType: 'runtime' as const,
    modelOptions: {
      runnerModelProvider: 'openai',
      permissionMode: 'full-access',
      reasoning: 'high',
    },
  }

  it.each(['parent', 'child', 'rpc'])(
    'stops decoding a stale %s response after the first native block',
    async kind => {
      const { api, runtime, native, emit } = await setup()
      const stream = new RuntimeStream(null, undefined, runtime)
      const address = { deviceId, taskId: 'task' }
      const bytes = gzipSync(
        strToU8(
          JSON.stringify({
            transcript: { ...address, threadId: 'child', turns: [] },
            strings: ['a'.repeat(512 * 1024)],
            references: [],
          })
        )
      )
      const payload = Buffer.from(bytes).toString('base64')
      native.requestAsync.mockResolvedValueOnce({
        type: 'response',
        ok: true,
        id: 'work',
        result:
          kind === 'rpc'
            ? { __runtimeRpcEncoding: 'gzip+base64+json', payload }
            : {
                transcriptProtocolVersion: 2,
                transfer: {
                  encoding: 'gzip+base64+json',
                  snapshotId: 'b'.repeat(64),
                  offset: 0,
                  nextOffset: null,
                  totalBytes: bytes.length,
                  payload,
                },
              },
      })
      const decoder = transcriptBinding.createTranscriptDecoder()
      const read = decoder.read.bind(decoder)
      const blocks = vi.spyOn(decoder, 'read').mockImplementationOnce(async (...args) => {
        const block = await read(...args)
        if (kind === 'parent') emit('onRuntimeStatus', { ...runtime.status, generation: 2 })
        else runtime.dispose()
        return block
      })
      const release = vi.spyOn(decoder, 'release')
      const factory = vi
        .spyOn(transcriptBinding, 'createTranscriptDecoder')
        .mockReturnValueOnce(decoder)
      try {
        if (kind === 'parent')
          await expect(stream.getTranscript(address)).rejects.toThrow('执行环境已变化')
        else {
          const pending =
            kind === 'child'
              ? api.getSubagentTranscript(address, 'child')
              : runtime.request('runtime.tasks.list')
          await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        }
        expect(blocks).toHaveBeenCalledOnce()
        expect(release).toHaveBeenCalledOnce()
      } finally {
        factory.mockRestore()
        stream.dispose()
      }
    }
  )

  it('does not fetch more local chunks when the child view closes during IPC', async () => {
    const { api, native } = await setup()
    const packet = deferred<unknown>()
    native.requestAsync.mockReturnValueOnce(packet.promise)
    const controller = new AbortController()
    const read = api.getSubagentTranscript({ deviceId, taskId: 'task' }, 'child', controller.signal)
    expect(native.requestAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'runtime.tasks.transcript',
        params: expect.objectContaining({ threadId: 'child', transcriptProtocolVersion: 2 }),
      })
    )
    controller.abort()
    packet.resolve({
      type: 'response',
      ok: true,
      id: 'work',
      result: {
        transcriptProtocolVersion: 2,
        transfer: {
          encoding: 'gzip+base64+json',
          snapshotId: 'b'.repeat(64),
          offset: 0,
          nextOffset: 3,
          totalBytes: 100,
          payload: 'H4sI',
        },
      },
    })
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    expect(native.requestAsync).toHaveBeenCalledOnce()
  })

  it('publishes independent models before a slow account lookup resolves', async () => {
    const { local, runtime } = await setup()
    const account = deferred<Awaited<ReturnType<typeof runtime.readAccounts>>>()
    vi.spyOn(runtime, 'readAccounts').mockReturnValue(account.promise)
    const custom = { provider: 'custom', model_id: 'local-model:a' }
    const models = [custom, { provider: 'openai', model_id: 'official' }]
    vi.spyOn(runtime, 'request').mockResolvedValue({ models })
    const initial = await local.listModels()
    expect(initial.models).toEqual([custom])
    account.resolve({ accounts: [], activeAccountId: 'active' })
    expect((await initial.accountModels)?.models).toEqual(models)
  })

  it('retains custom models when account discovery fails and hides unverified account models', async () => {
    const { local, runtime } = await setup()
    vi.spyOn(runtime, 'readAccounts').mockRejectedValue(new Error('accounts unavailable'))
    const custom = { provider: 'custom', model_id: 'local-model:a' }
    vi.spyOn(runtime, 'request').mockResolvedValue({ models: [custom, { provider: 'openai' }] })
    expect(await local.listModels()).toEqual({
      models: [custom],
      catalog_error: 'accounts unavailable',
    })
  })

  it('rejects a cloud model submission if Backend identity changes while model synchronization is pending', async () => {
    const { runtime, native } = await setup()
    const gate = deferred<void>()
    const local = new LocalRuntimeApi(
      runtime,
      config,
      () => 'account-a',
      { id: 0, user_name: 'local' },
      { sync: () => gate.promise }
    )
    local.updateBackend(config, 1)
    const pending = local.createConversation({
      ...create,
      modelType: 'public',
      modelId: 'cloud-model',
    })
    const rejected = expect(pending).rejects.toThrow('账号已变化')
    local.updateBackend({ ...config, accessToken: 'account-b' }, 2)
    gate.resolve()
    await rejected
    expect(native.requestAsync).not.toHaveBeenCalled()
  })

  it('continues phone drafts after an account mismatch and retries cloud drafts only as the owner', async () => {
    const { api, native, setToken } = await setup()
    const registry = new FollowUpRegistry()
    const queue = new FollowUpQueue(
      {
        api,
        lifecycle: new RuntimeTaskLifecycleProjection(),
        captureReceipt: () => vi.fn(),
        publish: vi.fn(),
      },
      registry,
      { deviceId, taskId: 'task', workspacePath: '/root/project' }
    )
    registry.backendIdentity = 'owner'
    await queue.submit(
      'queue',
      pendingMessage('one', 'cloud', [], {
        modelName: 'company-model',
        modelType: 'public',
        options: {
          permissionMode: 'full-access',
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      })
    )
    await queue.submit(
      'queue',
      pendingMessage('two', 'local', [], {
        modelName: create.modelId,
        modelType: create.modelType,
        options: create.modelOptions,
      })
    )
    await queue.submit(
      'queue',
      pendingMessage('three', 'later', [], {
        modelName: 'company-model',
        modelType: 'public',
        options: {},
      })
    )
    registry.backendIdentity = 'different'
    setToken('different')
    const snapshots: string[][] = []
    const unsubscribe = queue.subscribe(() =>
      snapshots.push(queue.getSnapshot().map(row => row.status))
    )
    queue.observe(false)
    await vi.waitFor(() =>
      expect(queue.getSnapshot()).toMatchObject([
        { id: 'one', status: 'failed' },
        { id: 'three', status: 'failed' },
      ])
    )
    unsubscribe()
    expect(snapshots[0]).toEqual(['failed', 'queued', 'failed'])
    queue.cancel('three')
    expect(native.requestAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: expect.objectContaining({ message: 'local' }) })
    )
    registry.backendIdentity = 'owner'
    setToken('renewed')
    queue.observe(false)
    await queue.expedite('one', 'queue')
    expect(queue.getSnapshot()).toEqual([])
    expect(native.requestAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          message: 'cloud',
          executionRequest: expect.objectContaining({
            model_config: expect.objectContaining({ api_key: 'renewed' }),
          }),
        }),
      })
    )
  })

  it('keeps local model submissions independent of Backend logout and the cloud identity', async () => {
    const { runtime, native } = await setup()
    const gate = deferred<void>()
    const local = new LocalRuntimeApi(
      runtime,
      config,
      () => 'account-a',
      { id: 0, user_name: 'local', email: 'local@wework.local' },
      { sync: () => gate.promise }
    )
    const pending = local.createConversation(create)
    local.updateBackend(null)
    gate.resolve()
    await pending
    const payload = native.requestAsync.mock.calls[0][0].params as Record<string, any>
    expect(JSON.stringify(payload)).not.toContain('account-a')
    expect(payload.executionRequest.user).toMatchObject({ id: 0, user_name: 'local' })
  })

  it('uses trusted local IPC for both model sources, preserves permissions, and refreshes the gateway credential', async () => {
    const { api, native, setToken } = await setup()
    await api.createConversation({
      ...create,
      runtimeProjectKey: 'new-project',
      runtimeWorkspaceRoots: [create.workspacePath],
    })
    const first = native.requestAsync.mock.calls[0]![0] as {
      method: string
      params: Record<string, any>
      userWork: { taskId: string; title: string }
    }
    expect(first.method).toBe('runtime.tasks.create')
    expect(first.userWork).toEqual({ taskId: 'task', title: 'Write' })
    expect(first.params.executionRequest).toMatchObject({
      runtime_project_key: 'new-project',
      runtime_workspace_roots: [create.workspacePath],
    })
    expect(first.params.executionRequest.model_config).toMatchObject({
      model_id: 'account-model',
      model_provider: 'openai',
    })
    expect(first.params.executionRequest.runtime_permission_profile).toEqual(':danger-full-access')
    setToken('refreshed')
    await api.sendMessage(
      { deviceId, taskId: 'task', workspacePath: '/root/project' },
      'continue',
      'user-2',
      {
        modelName: 'company-model',
        modelType: 'public',
        options: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
          permissionMode: 'full-access',
        },
      }
    )
    const send = native.requestAsync.mock.calls.at(-1)![0] as {
      params: Record<string, any>
      userWork: { taskId: string; title: string }
    }
    expect(send.userWork).toEqual({ taskId: 'task', title: 'Wework 正在执行' })
    expect(send.params.executionRequest.model_config).toMatchObject({
      api_key: 'refreshed',
      wework_model_kind: 'cloud',
      model_id: 'company-model',
    })
    expect(send.params.executionRequest.new_session).toBe(false)
    expect(send.params.executionRequest.client_user_message_id).toBe('user-2')
    const address = { deviceId, taskId: 'task', workspacePath: '/root/project' }
    await api.sendMessage(address, 'replace', 'interrupt', send.params.modelSelection, {
      interrupt: true,
    })
    expect(native.requestAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'runtime.tasks.interrupt_and_send',
        params: expect.objectContaining({
          address,
          executionRequest: expect.objectContaining({ client_user_message_id: 'interrupt' }),
        }),
      })
    )
    const guidanceCorrection = { clientGuidanceId: 'guide', content: 'new' }
    await api.sendMessage(address, 'correct', 'correction', send.params.modelSelection, {
      guidanceCorrection,
    })
    expect(native.requestAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'runtime.tasks.send',
        params: expect.objectContaining({ address, guidanceCorrection }),
      })
    )
  })

  it.each(['read-only', 'workspace-write'])(
    'rejects unsupported %s instead of elevating it',
    async permissionMode => {
      const { api, native } = await setup()
      await expect(
        api.createConversation({
          ...create,
          modelOptions: { ...create.modelOptions, permissionMode },
        })
      ).rejects.toThrow('不支持')
      expect(native.requestAsync).not.toHaveBeenCalled()
    }
  )

  it.each(['switch', 'failure', 'success'])(
    'settles a whole local draft selection after out-of-order imports (%s)',
    async outcome => {
      const { api, native, local } = await setup()
      const controller = new AbortController()
      const assets = ['first.txt', 'second.txt'].map(name => ({
        uri: 'file:///' + name,
        name,
        mimeType: 'text/plain',
      }))
      const slow = deferred<Awaited<ReturnType<NativeLocalRuntime['importFileAsync']>>>()
      native.importFileAsync.mockReturnValueOnce(slow.promise)
      const staged = deferred<RuntimeAttachment>()
      const publish = vi.fn()
      const pending = uploadAttachmentBatch(
        assets,
        controller.signal,
        async asset => {
          const attachment = await api.uploadAttachment(asset, deviceId)
          if (asset.name === 'second.txt') staged.resolve(attachment)
          return attachment
        },
        publish
      )
      const second = await staged.promise
      expect(native.finishImports).not.toHaveBeenCalled()
      expect(() => local.resolveAttachments(deviceId, files(second))).toThrow('另一台设备')
      if (outcome === 'switch') {
        controller.abort()
        expect(native.finishImports).toHaveBeenCalledExactlyOnceWith(scope, ['note'], false)
      }
      if (outcome === 'failure') slow.reject(new Error('copy failed'))
      else slow.resolve({ importId: 'first', path: '/root/imports/first.txt', size: 8 })
      if (outcome === 'success') {
        await pending
        expect(native.finishImports).toHaveBeenCalledExactlyOnceWith(scope, ['note', 'first'], true)
        const batch = files(...publish.mock.calls[0]![0])
        expect(local.resolveAttachments(deviceId, batch).map(file => file.filename)).toEqual([
          'first.txt',
          'second.txt',
        ])
      } else {
        await expect(pending).rejects.toThrow(outcome === 'switch' ? '操作已取消' : 'copy failed')
        expect(publish).not.toHaveBeenCalled()
        expect(native.finishImports.mock.calls).toEqual([
          [scope, ['note'], false],
          ...(outcome === 'switch' ? [[scope, ['first'], false]] : []),
        ])
        expect(() => local.resolveAttachments(deviceId, files(second))).toThrow('另一台设备')
      }
    }
  )

  it('discards only the cancelled copy when two native imports of one file finish out of order', async () => {
    const { api, native, local } = await setup()
    const asset = { uri: 'file:///document.txt', name: 'document.txt', mimeType: 'text/plain' }
    const stale = deferred<Awaited<ReturnType<NativeLocalRuntime['importFileAsync']>>>()
    const controller = new AbortController()
    native.importFileAsync.mockReturnValueOnce(stale.promise)
    const pending = api.uploadAttachment({ ...asset, signal: controller.signal }, deviceId)
    controller.abort()
    const accepted = await api.uploadAttachment(asset, deviceId)
    stale.resolve({ importId: 'cancelled', path: '/root/imports/cancelled-document.txt', size: 12 })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(native.finishImports.mock.calls).toEqual([
      [scope, ['note'], true],
      [scope, ['cancelled'], false],
    ])
    expect(local.resolveAttachments(deviceId, files(accepted))[0]?.local_path).toBe(
      '/root/attachments/1/note.txt'
    )
    const cancelledPath = '/root/imports/cancelled-document.txt'
    const cancelled = files({
      ...accepted,
      id: accepted.id - 1,
      localPath: cancelledPath,
      workspaceFile: localRuntimeFileReference(deviceId, cancelledPath),
    })
    expect(() => local.resolveAttachments(deviceId, cancelled)).toThrow('另一台设备')
  })

  it('does not register a stale import if the native environment stopped before acceptance', async () => {
    const { api, native, local } = await setup()
    native.finishImports.mockReturnValueOnce(false)
    await expect(
      api.uploadAttachment(
        { uri: 'file:///note.txt', name: 'note.txt', mimeType: 'text/plain' },
        deviceId
      )
    ).rejects.toThrow('执行环境已变化')
    const path = '/root/attachments/1/note.txt'
    const stale = files({
      id: -1,
      filename: 'note.txt',
      fileSize: 12,
      mimeType: 'text/plain',
      localPath: path,
      workspaceFile: localRuntimeFileReference(deviceId, path),
    })
    expect(() => local.resolveAttachments(deviceId, stale)).toThrow('另一台设备')
  })

  it.each(['guide', 'queue'] as const)(
    'rejects a restored %s attachment when a new import reused its ID',
    async mode => {
      const asset = { uri: 'file:///note.txt', name: 'note.txt', mimeType: 'text/plain' }
      const before = await setup()
      const original = draftFile(await before.api.uploadAttachment(asset, deviceId))
      const { api, native } = await setup()
      native.importFileAsync.mockResolvedValueOnce({
        importId: 'new',
        path: '/root/attachments/2/note.txt',
        size: original.file_size,
      })
      const current = draftFile(await api.uploadAttachment(asset, deviceId))
      expect(current.id).toBe(original.id)
      const address = { deviceId, taskId: 'original' }
      const lifecycle = new RuntimeTaskLifecycleProjection()
      const queue = new FollowUpQueue(
        { api, lifecycle, captureReceipt: () => vi.fn(), publish: vi.fn() },
        new FollowUpRegistry(),
        address
      )
      if (mode === 'guide') lifecycle.executorStarted(address)
      queue.observe(mode === 'guide')
      const correct = (file: Attachment) => {
        const message = pendingMessage('updated', 'correct', [file], {
          modelName: create.modelId,
          modelType: create.modelType,
          options: create.modelOptions,
        })
        if (mode === 'queue') message.guidanceCorrection = { clientGuidanceId: 'old', content: '' }
        return queue.direct(message, mode)
      }
      await expect(correct({ ...original, workspace_file: undefined })).rejects.toThrow('已过期')
      expect(native.requestAsync).not.toHaveBeenCalled()
      await expect(correct({ ...current, workspace_file: undefined })).resolves.toEqual({
        sent: true,
        guided: mode === 'guide',
      })
      const { method, params } = native.requestAsync.mock.calls[0]![0]
      expect(method).toBe(mode === 'guide' ? 'runtime.tasks.guidance' : 'runtime.tasks.send')
      expect(mode === 'guide' ? params : params.executionRequest).toMatchObject({
        attachments: [{ local_path: current.local_path }],
      })
    }
  )

  it('imports attachments into the guest filesystem and refuses cross-device attachment IDs', async () => {
    const { api, local, runtime, native } = await setup()
    const attachment = await api.uploadAttachment(
      { uri: 'file:///phone/note.txt', name: 'note.txt', mimeType: 'text/plain' },
      deviceId
    )
    const stream = new RuntimeStream(null, undefined, runtime)
    try {
      const assistant = new RuntimeApi(null, undefined, undefined, stream, local)
      const start = (device: string, id: number) =>
        assistant.startAssistantConversation(7, device, '@primary', 'See note', {
          ...files(attachment),
          attachmentIds: [id],
        })
      expect(() => start('remote', attachment.id)).toThrow('不支持云端附件')
      expect(() => start(deviceId, 42)).toThrow('另一台设备')
      expect(native.requestAsync).not.toHaveBeenCalled()
      await start(deviceId, attachment.id)
      expect(native.requestAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'runtime.stand_in.conversation',
          params: expect.objectContaining({
            options: {
              attachments: [
                expect.objectContaining({
                  id: attachment.id,
                  local_path: '/root/attachments/1/note.txt',
                }),
              ],
            },
          }),
        })
      )
    } finally {
      stream.dispose()
    }
    await api.guideTask({ deviceId, taskId: 'task' }, 'See note', 'guide', files(attachment))
    expect(native.requestAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'runtime.tasks.guidance',
        params: expect.objectContaining({
          attachments: [expect.objectContaining({ local_path: '/root/attachments/1/note.txt' })],
        }),
      })
    )
    expect(native.importFileAsync).toHaveBeenCalledWith({
      accountScope: scope,
      uri: 'file:///phone/note.txt',
      name: 'note.txt',
    })
    for (const invalid of [
      { attachmentIds: [attachment.id] },
      files({ ...attachment, localPath: undefined }),
      { ...files(attachment), localAttachments: [draftFile({ ...attachment, id: -22 })] },
      files({ ...attachment, workspaceFile: { ...attachment.workspaceFile!, device_id: 'other' } }),
      files({ ...attachment, workspaceFile: { ...attachment.workspaceFile!, path: '/other' } }),
    ]) {
      await expect(api.createConversation({ ...create, ...invalid })).rejects.toThrow('已过期')
    }
    await api.createConversation({ ...create, ...files(attachment) })
    const params = (native.requestAsync.mock.calls.at(-1)![0] as { params: Record<string, any> })
      .params
    expect(params.executionRequest.attachments[0].local_path).toBe('/root/attachments/1/note.txt')
    expect(params.executionRequest.attachments[0].local_path).not.toContain('file://')
    expect(params).not.toHaveProperty('attachmentIds')
    expect(params).not.toHaveProperty('localAttachments')
    expect(() =>
      api.createConversation({ ...create, deviceId: 'remote', attachmentIds: [attachment.id] })
    ).toThrow('其他设备')
    const remote = { deviceId: 'remote', taskId: 'task' }
    const mixed = { ...files(attachment), attachmentIds: [42] }
    expect(() => api.createConversation({ ...create, ...remote, ...mixed })).toThrow('其他设备')
    expect(() => api.guideTask(remote, 'guide', 'g', mixed)).toThrow('其他设备')
    expect(() =>
      api.sendMessage(remote, 'send', 's', { modelName: 'model', options: {} }, mixed)
    ).toThrow('其他设备')
  })

  it('sends structured answers with atomic work ownership and unchanged PC payloads', async () => {
    const { api, native } = await setup()
    const address = { deviceId, taskId: 'task' }
    const response = {
      requestId: 0,
      itemId: 'item',
      interactionScope: 'turn',
      answers: { choice: { answers: ['One'] } },
    }
    await api.respondToUserInput(address, response)
    expect(native.requestAsync).toHaveBeenCalledExactlyOnceWith({
      accountScope: scope,
      method: 'runtime.tasks.send',
      params: { address, taskId: 'task', message: 'One', requestUserInputResponse: response },
      timeoutMs: 75_000,
      userWork: { taskId: 'task', title: 'Wework 正在执行' },
    })
  })

  it('dispatches goal continuation atomically and never sends local IDs to Backend', async () => {
    const { api, native } = await setup()
    const address = { deviceId, taskId: 'task', workspacePath: create.workspacePath }
    const initialGoal = { objective: 'finish', status: 'active' as const, tokenBudget: null }
    await api.sendMessage(
      address,
      'finish',
      'user-2',
      {
        modelName: create.modelId,
        modelType: create.modelType,
        options: create.modelOptions,
      },
      { initialGoal }
    )
    expect(native.requestAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        accountScope: scope,
        method: 'runtime.tasks.send',
        params: expect.objectContaining({
          address,
          message: 'finish',
          clientUserMessageId: 'user-2',
          initialGoal,
        }),
        userWork: { taskId: 'task', title: 'Wework 正在执行' },
      })
    )
    const fetch = vi.spyOn(globalThis, 'fetch')
    await expect(new RuntimeApi(config).cancelTask({ deviceId, taskId: 'task' })).rejects.toThrow(
      '尚未就绪'
    )
    expect(fetch).not.toHaveBeenCalled()
    fetch.mockRestore()
  })
})
