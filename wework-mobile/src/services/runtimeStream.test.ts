import { base64 } from '@scure/base'
import { gzipSync, strToU8 } from 'fflate'
import { io } from 'socket.io-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as transcriptBinding from '../../modules/wework-transcript'
import { createPredictionCache, createReplyPredictions } from './replyPredictions'
import { RuntimeStream } from './runtimeStream'
import { RuntimeApi } from './runtimeApi'
import { createCollaboration } from './collaboration'
import { createIssueDiscussion } from './issueDiscussion'
import { workspaceAttachmentRequest } from '@/domain/mobileFiles'
import { TRANSCRIPT_ACK_TIMEOUT_MS } from './mobileTranscriptTransfer'
import { loadMobileWorkspaceChanges } from './mobileWorkspaceGit'
import { installReactNativeAbortGlobals } from '../../test/reactNativeAbortController'
import type { DeviceInfo } from '@/types/runtime'
import type { LocalRuntime } from './localRuntime'

vi.mock('expo-crypto', () => ({ randomUUID: () => 'prediction-uuid' }))
vi.mock('socket.io-client', () => ({ io: vi.fn() }))

const config = {
  backendUrl: 'https://wegent.example',
  apiBaseUrl: 'https://wegent.example/api',
  socketBaseUrl: 'wss://stream.wegent.example',
  socketPath: '/socket.io',
  accessToken: 'token',
}

describe('RuntimeStream', () => {
  const handlers = new Map<string, (payload?: unknown) => void>()
  const connect = vi.fn()
  const disconnect = vi.fn()
  const emit = vi.fn()
  const streams: RuntimeStream[] = []
  async function createStream(...args: ConstructorParameters<typeof RuntimeStream>) {
    const stream = new RuntimeStream(...args)
    streams.push(stream)
    await Promise.resolve()
    return stream
  }
  afterEach(() => {
    streams.splice(0).forEach(stream => stream.dispose())
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('recovers a server namespace disconnect with the current credentials like PC', async () => {
    vi.useFakeTimers()
    const stream = await createStream(config)
    await Promise.resolve()
    const raw = vi.mocked(io).mock.results.at(-1)!.value
    raw.connected = true
    handlers.get('connect')?.()
    stream.updateAccessToken('fresh-token')
    raw.connected = false
    handlers.get('disconnect')?.('io server disconnect')
    await vi.advanceTimersByTimeAsync(1000)
    expect(io).toHaveBeenLastCalledWith(
      'wss://stream.wegent.example/wework-runtime',
      expect.objectContaining({ auth: { token: 'fresh-token', client_origin: 'wework' } })
    )
    expect(connect).toHaveBeenCalledTimes(2)
  })

  beforeEach(() => {
    installReactNativeAbortGlobals()
    handlers.clear()
    connect.mockReset().mockImplementation(() => {
      const raw = vi.mocked(io).mock.results.at(-1)?.value
      if (raw) raw.connected = true
      handlers.get('connect')?.()
    })
    disconnect.mockClear()
    emit.mockReset()
    vi.mocked(io)
      .mockReset()
      .mockImplementation(() => {
        const rawHandlers = new Map<string, Set<(payload?: unknown) => void>>()
        handlers.clear()
        return {
          connected: false,
          connect,
          disconnect,
          emit,
          on: vi.fn((name: string, handler: (payload?: unknown) => void) => {
            const listeners = rawHandlers.get(name) ?? new Set()
            listeners.add(handler)
            rawHandlers.set(name, listeners)
            handlers.set(name, payload => {
              for (const listener of [...listeners]) listener(payload)
            })
          }),
          off: vi.fn((name: string, handler: (payload?: unknown) => void) => {
            rawHandlers.get(name)?.delete(handler)
          }),
        } as never
      })
  })

  it('keeps an authenticated connection active when credentials refresh', async () => {
    const stream = await createStream(config)
    stream.updateAccessToken('token')
    stream.updateAccessToken('fresh-token')
    expect(disconnect).not.toHaveBeenCalled()
    expect(connect).toHaveBeenCalledOnce()
    expect(io).toHaveBeenCalledOnce()
  })

  it('shares the runtime connection with discussions and retires it across accounts', async () => {
    const stream = await createStream(config)
    const chat = stream.projectChat()
    stream.updateAccessToken('refreshed')
    expect(stream.projectChat()).toBe(chat)
    expect(io).toHaveBeenCalledOnce()
    stream.updateBackend(null)
    expect(() => stream.projectChat()).toThrow('请先连接云端')
    stream.updateBackend(config, 8)
    expect(stream.projectChat()).not.toBe(chat)
  })

  it('resubmits only execution after runner selection and merges the run without a broadcast', async () => {
    const stream = await createStream(config)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    const service = createCollaboration(api.collaborationTransport(), null, 7, 'viewer')
    const feed = createIssueDiscussion(service, api, { id: 'issue', project: null, projectId: 'p' })
    const scope = { projectId: 'p', taskId: 'issue' }
    const send = 'wework:project_chat:message:send'
    const execute = 'wework:project_chat:comment:execute'
    const saved = {
      ...scope,
      sequenceNumber: 1,
      messageId: 'saved',
      sender: { type: 'user', id: '7' },
      metadata: {},
      status: 'completed',
      type: 'text',
      content: '请处理',
    }
    const run = {
      ...saved,
      sequenceNumber: 2,
      messageId: 'run',
      triggerMessageId: 'saved',
      sender: { type: 'agent', id: 'a' },
      status: 'pending',
      type: 'agent_status',
    }
    emit.mockImplementation((event, input, ack) => {
      if (event === 'wework:project_chat:subscribe')
        ack({ ok: true, result: { messages: [], latestSequence: 0, currentUserId: '7' } })
      if (event === send) ack({ ok: true, result: saved })
      if (event !== execute) return
      if (input.runnerSelection) ack({ ok: true, result: [run] })
      else
        ack({
          ok: false,
          error: {
            detail: {
              runner_selection_request: {
                runtime: 'codex',
                execution_policy: { mode: 'user_select' },
                model_policy: {
                  mode: 'fixed',
                  model: { runtime: 'codex', provider: 'local', model_id: 'model' },
                },
                environments: [{ id: 'new', models: [] }],
                cloud_models: [],
                cloud_only: false,
                recovery_from_environment_id: 'old',
              },
            },
          },
        })
    })
    const stop = feed.subscribe(() => {})
    const runners = feed.runners!
    const close = runners.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('ready'))
      const pending = feed.send('请处理', 'client')
      await vi.waitFor(() => expect(runners.getSnapshot()).toBeDefined())
      expect(feed.getSnapshot().data).toEqual([saved])
      const choice = runners.getSnapshot()!
      const selection = { execution_policy: { mode: 'fixed' as const, environment_id: 'new' } }
      choice.resolve(selection)
      runners.close(choice)
      await pending
      const trigger = { ...scope, triggerMessageId: 'saved', attachmentIds: [] }
      expect(emit.mock.calls.filter(([event]) => event === send || event === execute)).toEqual([
        [
          send,
          {
            ...scope,
            clientMessageId: 'client',
            content: '请处理',
            mentions: [],
            replyToMessageId: null,
            model: null,
          },
          expect.any(Function),
        ],
        [execute, trigger, expect.any(Function)],
        [
          execute,
          { ...trigger, runnerSelection: { ...selection, recovery_from_environment_id: 'old' } },
          expect.any(Function),
        ],
      ])
      expect(feed.getSnapshot().data).toEqual([saved, run])
    } finally {
      close()
      stop()
    }
  })

  it('keeps phone RPC and events isolated from the remote socket', async () => {
    const deviceId = 'mobile-local:phone:account'
    let nativeEvent: (event: Record<string, unknown>) => void = () => {}
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const local = {
      ownsDevice: (id: string) => id === deviceId,
      request,
      onEvent: (listener: typeof nativeEvent) => {
        nativeEvent = listener
        return vi.fn()
      },
      onRecovery: () => vi.fn(),
    } as unknown as LocalRuntime
    const stream = await createStream(config, () => [], local)
    const listener = vi.fn()
    await stream.subscribe({ deviceId, taskId: 'task' }, listener, vi.fn())
    const event = { event: 'response.created', payload: { deviceId, taskId: 'task' } }
    handlers.get('runtime:event')?.(event)
    handlers.get('runtime:event')?.({ ...event, payload: { taskId: 'task' } })
    expect(listener).not.toHaveBeenCalled()
    nativeEvent(event)
    expect(listener).toHaveBeenCalledOnce()
    await stream.request('runtime.tasks.cancel', { taskId: 'task' }, deviceId)
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.cancel',
      { deviceId, taskId: 'task' },
      75_000,
      undefined
    )
    expect(emit).not.toHaveBeenCalled()
    await expect(
      stream.request('runtime.tasks.list', {}, 'mobile-local:another:account')
    ).rejects.toThrow('尚未就绪')
    expect(emit).not.toHaveBeenCalled()
  })

  it('predicts only on the session owner and reuses the result until the next turn', async () => {
    const phone = 'mobile-local:phone:account'
    const request = vi.fn().mockResolvedValue({ suggestion: '  手机建议 ' })
    const local = {
      ownsDevice: (id: string) => id === phone,
      request,
      onEvent: () => vi.fn(),
      onRecovery: () => vi.fn(),
    } as unknown as LocalRuntime
    const stream = await createStream(config, () => [], local)
    const phoneResults = createPredictionCache()
    const predictions = createReplyPredictions(stream, config, () => 'fresh-token', phoneResults)
    const signal = new AbortController().signal
    const address = { deviceId: phone, taskId: 'task', workspacePath: '/work' }
    expect(await predictions(address, 'one').request(signal)).toBe('手机建议')
    expect(request).toHaveBeenCalledWith(
      'runtime.text.predict_reply',
      { ...address, requestId: 'reply-prediction-prediction-uuid', latestTurnId: 'one' },
      30_000,
      signal
    )
    expect(emit).not.toHaveBeenCalled()
    const remote = {
      ...address,
      deviceId: 'cloud-owner',
      runtimeHandle: {
        modelSelection: {
          modelName: 'shared',
          modelType: 'user',
          options: { weworkCloudModelNamespace: 'default', weworkCloudModelResourceUserId: '7' },
        },
      },
    }
    emit.mockImplementation((_name, _payload, ack) =>
      ack({ ok: true, result: { suggestion: '远端建议' } })
    )
    const target = predictions(remote, 'one')
    expect(await target.request(signal)).toBe('远端建议')
    expect(emit.mock.calls[0]![1]).toMatchObject({
      method: 'runtime.text.predict_reply',
      device_id: 'cloud-owner',
      params: {
        ...remote,
        latestTurnId: 'one',
        modelConfig: {
          model_id: 'shared',
          api_key: 'fresh-token',
          default_headers: { 'X-Wegent-Model-User-Id': '7' },
        },
      },
    })
    expect(await predictions(remote, 'one').request(signal)).toBe('远端建议')
    target.accept()
    expect(await predictions(remote, 'one').request(signal)).toBeNull()
    expect(emit).toHaveBeenCalledOnce()
    expect(await predictions(remote, 'two').request(signal)).toBe('远端建议')
    expect(emit).toHaveBeenCalledTimes(2)
    predictions(address, 'one').accept()
    const switched = createReplyPredictions(stream, config, () => 'other-token', phoneResults)
    expect(await switched(address, 'one').request(signal)).toBeNull()
    expect(switched(remote, 'two').owner).not.toBe(predictions(remote, 'two').owner)
    expect(request).toHaveBeenCalledOnce()
  })

  it('publishes cloud status without reconnecting a phone transcript', async () => {
    const deviceId = 'mobile-local:phone:account'
    let recover = () => {}
    const local = {
      ownsDevice: (id: string) => id === deviceId,
      onEvent: () => vi.fn(),
      onRecovery: (listener: () => void) => {
        recover = listener
        return vi.fn()
      },
    } as unknown as LocalRuntime
    const stream = await createStream(config, () => [], local)
    expect(stream.getCloudConnection().connected).toBe(true)
    const status = vi.fn()
    const unsubscribe = stream.subscribeCloudConnection(status)
    const phoneRead = vi.fn()
    await stream.subscribe({ deviceId, taskId: 'phone-task' }, vi.fn(), phoneRead)
    const raw = vi.mocked(io).mock.results.at(-1)!.value
    raw.connected = false
    handlers.get('disconnect')?.('transport close')
    expect(stream.getCloudConnection().connected).toBe(false)
    raw.connected = true
    handlers.get('connect')?.()
    expect(stream.getCloudConnection().connected).toBe(true)
    expect(status).toHaveBeenCalledTimes(2)
    expect(phoneRead).not.toHaveBeenCalled()
    recover()
    expect(phoneRead).toHaveBeenCalledOnce()
    await stream.reconnectCloud()
    expect(phoneRead).toHaveBeenCalledOnce()
    stream.updateBackend(null)
    expect(stream.getCloudConnection().connected).toBe(false)
    unsubscribe()
  })

  it('replaces a pending authentication with the refreshed credentials', async () => {
    connect.mockImplementation(() => undefined)
    const stream = await createStream(config)
    stream.updateAccessToken('token')
    expect(disconnect).not.toHaveBeenCalled()
    stream.updateAccessToken('fresh-token')
    await Promise.resolve()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledTimes(2)
    expect(io).toHaveBeenLastCalledWith(
      'wss://stream.wegent.example/wework-runtime',
      expect.objectContaining({ auth: { token: 'fresh-token', client_origin: 'wework' } })
    )
  })

  it('recreates same-host sessions for another account and ignores late events from the old socket', async () => {
    const stream = await createStream(config)
    stream.updateBackend(config, 1)
    await Promise.resolve()
    const oldEvent = handlers.get('runtime:event')!
    const listener = vi.fn()
    stream.subscribeLifecycle(listener, vi.fn())
    stream.updateBackend({ ...config, accessToken: 'account-b' }, 2)
    await Promise.resolve()
    const event = { event: 'response.created', payload: { deviceId: 'device', taskId: 'task' } }
    oldEvent(event)
    expect(listener).not.toHaveBeenCalled()
    handlers.get('runtime:event')!(event)
    expect(listener).toHaveBeenCalledOnce()
    expect(io).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ auth: { token: 'account-b', client_origin: 'wework' } })
    )
  })

  it('rejects pending remote RPC on logout and cannot accept a late acknowledgement', async () => {
    const stream = await createStream(config)
    const pending = stream.request('runtime.tasks.list', {}, 'remote')
    const rejected = expect(pending).rejects.toThrow('账号已变化')
    await Promise.resolve()
    const ack = emit.mock.calls.at(-1)![2]
    stream.updateBackend(null)
    await rejected
    ack({ ok: true, result: { private: 'account-a' } })
    await expect(stream.request('runtime.tasks.list', {}, 'remote')).rejects.toThrow('请先登录')
  })

  it('releases a compressed RPC on logout without draining the remaining output', async () => {
    const stream = await createStream(config)
    const decoder = transcriptBinding.createTranscriptDecoder()
    const read = vi.spyOn(decoder, 'read')
    const release = vi.spyOn(decoder, 'release')
    const factory = vi
      .spyOn(transcriptBinding, 'createTranscriptDecoder')
      .mockReturnValueOnce(decoder)
    try {
      const pending = stream.request('runtime.tasks.list', {}, 'remote')
      const rejected = expect(pending).rejects.toThrow('账号已变化')
      await Promise.resolve()
      const acknowledge = emit.mock.calls.at(-1)![2]
      acknowledge({
        ok: true,
        result: {
          __runtimeRpcEncoding: 'gzip+base64+json',
          payload: base64.encode(gzipSync(strToU8(JSON.stringify('a'.repeat(512 * 1024))))),
        },
      })
      stream.updateBackend(null)
      await rejected
      expect(read).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
    } finally {
      factory.mockRestore()
    }
  })

  it('preserves local event subscriptions and RPC through Backend logout', async () => {
    const deviceId = 'mobile-local:phone:stable'
    let event: (value: Record<string, unknown>) => void = () => {}
    const nativeRequest = vi.fn().mockResolvedValue({ accepted: true })
    const local = {
      ownsDevice: (id: string) => id === deviceId,
      request: nativeRequest,
      onEvent: (listener: typeof event) => {
        event = listener
        return vi.fn()
      },
      onRecovery: () => vi.fn(),
    } as unknown as LocalRuntime
    const stream = await createStream(config, () => [], local)
    const listener = vi.fn()
    await stream.subscribe({ deviceId, taskId: 'task' }, listener, vi.fn())
    stream.updateBackend(null)
    event({
      event: 'response.output_text.delta',
      payload: { deviceId, taskId: 'task', delta: 'local' },
    })
    expect(listener).toHaveBeenCalledOnce()
    await expect(
      stream.request('runtime.tasks.cancel', { taskId: 'task' }, deviceId)
    ).resolves.toEqual({ accepted: true })
  })

  it('recovers conversation and lifecycle state after refreshing credentials during an outage', async () => {
    vi.useFakeTimers()
    const stream = await createStream(config)
    const conversationRecovered = vi.fn()
    const lifecycleRecovered = vi.fn()
    await stream.subscribe({ deviceId: 'device', taskId: 'task' }, vi.fn(), conversationRecovered)
    stream.subscribeLifecycle(vi.fn(), lifecycleRecovered)
    const raw = vi.mocked(io).mock.results.at(-1)!.value
    raw.connected = false
    handlers.get('disconnect')?.('transport close')
    stream.updateAccessToken('fresh-token')
    await vi.advanceTimersByTimeAsync(0)
    expect(conversationRecovered).toHaveBeenCalledOnce()
    expect(lifecycleRecovered).toHaveBeenCalledOnce()
    expect(io).toHaveBeenLastCalledWith(
      'wss://stream.wegent.example/wework-runtime',
      expect.objectContaining({ auth: { token: 'fresh-token', client_origin: 'wework' } })
    )
  })

  it('does not report recovery when refreshed credentials establish the first connection', async () => {
    connect.mockImplementation(() => undefined)
    const stream = await createStream(config)
    const recovered = vi.fn()
    stream.subscribeLifecycle(vi.fn(), recovered)
    stream.updateAccessToken('fresh-token')
    await Promise.resolve()
    vi.mocked(io).mock.results.at(-1)!.value.connected = true
    handlers.get('connect')?.()
    expect(recovered).not.toHaveBeenCalled()
  })

  it('waits for namespace authentication before a subscription is ready', async () => {
    connect.mockImplementation(() => undefined)
    const stream = await createStream(config)
    let ready = false
    const subscribed = stream
      .subscribe({ deviceId: 'device', taskId: 'task' }, vi.fn(), vi.fn())
      .then(unsubscribe => {
        ready = true
        return unsubscribe
      })
    await Promise.resolve()
    expect(ready).toBe(false)
    vi.mocked(io).mock.results.at(-1)!.value.connected = true
    handlers.get('connect')?.()
    const unsubscribe = await subscribed
    expect(ready).toBe(true)
    unsubscribe()
  })

  it('catches up on the first socket connection when history was read independently', async () => {
    connect.mockImplementation(() => undefined)
    const stream = await createStream(config)
    const recover = vi.fn()
    const listener = vi.fn()
    const unsubscribe = await stream.subscribe(
      { deviceId: 'device', taskId: 'task' },
      listener,
      recover,
      { waitForConnection: false }
    )
    expect(stream.getCloudConnection().connected).toBe(false)
    expect(recover).not.toHaveBeenCalled()

    vi.mocked(io).mock.results.at(-1)!.value.connected = true
    handlers.get('connect')?.()
    expect(recover).toHaveBeenCalledOnce()
    handlers.get('runtime:event')?.({
      event: 'response.created',
      payload: { deviceId: 'device', taskId: 'task' },
    })
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()
  })

  it('executes Mobile Git over the same authenticated runtime socket as PC without an HTTP command call', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    emit.mockImplementation((name, payload, acknowledge) => {
      expect(name).toBe('runtime:request')
      const branch = payload.params.command_key === 'git_branch'
      expect(payload).toMatchObject({
        method: 'device.execute_command',
        device_id: 'cloud-owner',
        timeout_seconds: branch ? 10 : 30,
        params: {
          command_key: branch ? 'git_branch' : 'git_branch_diff',
          ...(branch ? {} : { args: ['summary'] }),
          path: '/worktrees/repo',
          timeout_seconds: branch ? 10 : 30,
          max_output_bytes: branch ? 4096 : 5 * 1024 * 1024,
        },
      })
      acknowledge({
        ok: true,
        result: {
          success: true,
          exit_code: 0,
          stdout: branch
            ? 'feature/review\n'
            : [{ path: 'a', status: 'modified', additions: 1, deletions: 1 }],
          stderr: '',
        },
      })
    })
    const stream = await createStream(config)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    const signal = new AbortController().signal
    expect('throwIfAborted' in signal).toBe(false)
    expect('reason' in signal).toBe(false)
    await expect(
      loadMobileWorkspaceChanges(
        api,
        { deviceId: 'cloud-owner', path: '/worktrees/repo' },
        { mode: 'branch' },
        signal
      )
    ).resolves.toMatchObject({
      fileCount: 1,
      additions: 1,
      deletions: 1,
    })
    expect(emit).toHaveBeenCalledOnce()
    await expect(api.getWorkspaceGitBranch('cloud-owner', '/worktrees/repo', signal)).resolves.toBe(
      'feature/review'
    )
    expect(emit).toHaveBeenCalledTimes(2)
    expect(io).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends menu mutations through the existing authenticated cloud socket', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const address = { deviceId: 'cloud-owner', taskId: 'task-1', workspacePath: '/repo' }
    emit.mockImplementation((_name, _payload, acknowledge) => {
      acknowledge({ ok: true, result: { accepted: true, taskId: 'task-1' } })
    })
    const stream = await createStream(config)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    await api.setRuntimeTaskPinned({ deviceId: 'cloud-owner', threadId: 'thread-1', pinned: true })
    await api.renameRuntimeTask({ address, title: 'Renamed conversation' })
    await api.archiveConversation(address)
    expect(emit.mock.calls.map(([event, payload]) => ({ event, ...payload }))).toEqual([
      expect.objectContaining({
        event: 'runtime:request',
        device_id: 'cloud-owner',
        timeout_seconds: 75,
        method: 'runtime.sidebar.tasks.pin',
        params: { deviceId: 'cloud-owner', threadId: 'thread-1', pinned: true },
      }),
      expect.objectContaining({
        event: 'runtime:request',
        device_id: 'cloud-owner',
        method: 'runtime.tasks.rename',
        params: { address, title: 'Renamed conversation' },
      }),
      expect.objectContaining({
        event: 'runtime:request',
        device_id: 'cloud-owner',
        method: 'runtime.tasks.archive',
        params: address,
      }),
    ])
    expect(io).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves runtime permission/offline rejection and does not retry another transport', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    emit.mockImplementation((_name, _payload, acknowledge) =>
      acknowledge({
        ok: false,
        error: { code: 'remote_control_disabled', message: 'Access denied' },
      })
    )
    const stream = await createStream(config)
    await expect(
      stream.executeCommand('execution-target', { command_key: 'git_branch', path: '/repo' })
    ).rejects.toMatchObject({
      code: 'remote_control_disabled',
      message: 'remote_control_disabled: Access denied',
    })
    expect(emit).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('notifies personal desktop revocations for file and child reads without crossing project scopes', async () => {
    const stream = await createStream(config)
    const revoked = vi.fn()
    const unsubscribe = stream.subscribeAccessRevoked(revoked)
    emit.mockImplementation((_name, _payload, ack) =>
      ack({ ok: false, error: { code: 'remote_control_disabled' } })
    )
    await expect(stream.listWork('desktop')).rejects.toMatchObject({
      code: 'remote_control_disabled',
    })
    for (const method of [
      'runtime.workspace.read',
      'runtime.projects.browse_directories',
      'runtime.tasks.transcript',
    ]) {
      await expect(stream.request(method, {}, 'desktop')).rejects.toMatchObject({
        code: 'remote_control_disabled',
      })
    }
    await expect(
      stream.request(
        'runtime.tasks.transcript',
        { projectSession: { projectId: 'project' } },
        'other'
      )
    ).rejects.toThrow()
    await expect(
      stream.request(
        'runtime.tasks.send',
        { address: { projectSession: { projectId: 'project' } } },
        'other'
      )
    ).rejects.toThrow()
    unsubscribe()
    await expect(stream.request('runtime.workspace.read', {}, 'other')).rejects.toThrow()
    expect(revoked.mock.calls).toEqual([['desktop'], ['desktop'], ['desktop'], ['desktop']])
  })

  it('decodes compressed command output and refuses a corrupted gzip trailer', async () => {
    const bytes = gzipSync(
      strToU8(JSON.stringify({ success: true, exit_code: 0, stdout: '中文 diff', stderr: '' }))
    )
    emit.mockImplementation((_name, _payload, acknowledge) =>
      acknowledge({
        ok: true,
        result: { __runtimeRpcEncoding: 'gzip+base64+json', payload: base64.encode(bytes) },
      })
    )
    const stream = await createStream(config)
    await expect(
      stream.executeCommand('cloud', { command_key: 'git_branch_diff' })
    ).resolves.toMatchObject({ stdout: '中文 diff' })
    bytes[bytes.length - 8]! ^= 1
    await expect(
      stream.executeCommand('cloud', { command_key: 'git_branch_diff' })
    ).rejects.toThrow('Corrupted gzip')
  })

  it('cancels command reads and ignores acknowledgements from the previous view', async () => {
    let acknowledge!: (value: unknown) => void
    emit.mockImplementation((_name, _payload, ack) => {
      acknowledge = ack
    })
    const stream = await createStream(config)
    const controller = new AbortController()
    const request = stream.executeCommand('cloud', { command_key: 'git_branch' }, controller.signal)
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await Promise.resolve()
    controller.abort()
    await rejected
    acknowledge({ ok: true, result: { success: true, stdout: 'stale' } })
    await expect(
      stream.executeCommand('cloud', { command_key: 'git_branch' }, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(emit).toHaveBeenCalledOnce()
  })

  it('keeps PC command timeout plus acknowledgement grace and fails immediately on disconnect', async () => {
    vi.useFakeTimers()
    const stream = await createStream(config)
    const request = stream.executeCommand('cloud', {
      command_key: 'git_branch',
      timeout_seconds: 2,
    })
    const rejected = expect(request).rejects.toThrow('请求超时')
    await Promise.resolve()
    expect(emit.mock.calls[0]?.[1]).toMatchObject({ timeout_seconds: 2 })
    await vi.advanceTimersByTimeAsync(12000)
    await rejected
    const disconnected = stream.executeCommand('cloud', { command_key: 'git_branch' })
    const disconnectedResult = expect(disconnected).rejects.toThrow('连接已断开')
    await Promise.resolve()
    handlers.get('disconnect')?.('transport close')
    await disconnectedResult
  })

  it('rejects if the connection closes before the request resumes from ensureConnected', async () => {
    vi.useFakeTimers()
    const stream = await createStream(config)
    const raw = vi.mocked(io).mock.results.at(-1)!.value
    const request = stream
      .executeCommand('cloud', { command_key: 'git_branch' })
      .catch(error => error)
    raw.connected = false

    await vi.advanceTimersByTimeAsync(0)

    expect(emit).not.toHaveBeenCalled()
    expect(await request).toMatchObject({ message: 'device.execute_command 连接已断开' })
    expect(raw.off).toHaveBeenCalledWith('disconnect', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads only the selected personal child through the device and rejects mismatched history', async () => {
    const address = { deviceId: 'desktop', taskId: 'task', threadId: 'parent' }
    const parent = { ...address, runtime: 'codex', workspacePath: '/repo', turns: [] }
    const fetch = vi.fn(async () => new Response(JSON.stringify(parent)))
    vi.stubGlobal('fetch', fetch)
    const stream = await createStream(config)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    emit.mockImplementationOnce((_name, payload, acknowledge) => {
      expect(payload).toMatchObject({
        method: 'runtime.tasks.transcript',
        device_id: address.deviceId,
        params: {
          ...address,
          threadId: 'child',
          includeFullContent: true,
          transcriptProtocolVersion: 2,
        },
      })
      acknowledge({
        ok: true,
        result: {
          ...parent,
          threadId: 'child',
          turns: [
            {
              id: 'turn',
              status: 'completed',
              items: [{ id: 'reply', type: 'assistant_text', content: 'Child result' }],
            },
          ],
        },
      })
    })
    const history = await api.getSubagentTranscript(address, 'child')
    expect(history.messages[0]?.content).toBe('Child result')
    emit.mockImplementationOnce((_name, _payload, ack) => ack({ ok: true, result: parent }))
    await expect(api.getSubagentTranscript(address, 'child')).rejects.toThrow('different thread')
    emit.mockImplementationOnce((_name, _payload, ack) =>
      ack({ ok: false, error: { code: 'denied', message: 'Access revoked' } })
    )
    await expect(api.getSubagentTranscript(address, 'child')).rejects.toMatchObject({
      code: 'denied',
    })
    expect(fetch).not.toHaveBeenCalled()
    const projectSession = { projectId: 'project', issueId: 'issue' }
    await expect(
      api.getSubagentTranscript({ ...address, projectSession }, 'child')
    ).rejects.toThrow('different thread')
    expect(fetch).toHaveBeenCalledOnce()
    expect(address.threadId).toBe('parent')
  })

  it('reads a generated image by its App execution target and task, never by generic remote control', async () => {
    const devices: DeviceInfo[] = [1, 2].map(id => ({
      id,
      name: 'Computer',
      device_type: 'app',
      bind_shell: 'claudecode',
      status: 'online',
      device_id: `record-${id}`,
      app_device_id: `electron-${id}`,
      execution_target_id: `app-record-${id}`,
      runtime_instance_id: `installation-${id}`,
    }))
    const stream = await createStream(config, () => devices)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const target = { deviceId: 'app-record-1', taskId: 'task', path: '/worktree' }
    const ref = {
      device_id: 'electron-1',
      workspace_path: '/worktree',
      path: 'outputs/generated-images/icon.png',
    }
    const resolve = (id: string) =>
      workspaceAttachmentRequest(ref, api.resolveFileDeviceId(id, target.deviceId), target)
    const image = resolve(ref.device_id)
    expect(image).toMatchObject({ kind: 'workspace', target })
    expect(resolve('electron-2')).toEqual({
      kind: 'workspace',
      target: { deviceId: 'app-record-2', path: '/worktree' },
      path: '/worktree/outputs/generated-images/icon.png',
    })
    if (image.kind !== 'workspace') throw new Error('Missing generated image')
    const read = () =>
      api.readWorkspaceFileChunk(
        image.target.deviceId,
        image.path,
        0,
        image.target.path,
        image.target.taskId
      )
    emit.mockImplementationOnce((_name, _payload, ack) =>
      ack({
        ok: true,
        result: {
          success: true,
          stdout: {
            name: 'icon.png',
            path: image.path,
            size: 3,
            offset: 0,
            eof: true,
            content_base64: 'YWJj',
          },
        },
      })
    )
    await expect(read()).resolves.toMatchObject({ contentBase64: 'YWJj' })
    expect(emit.mock.calls[0]![1]).toMatchObject({
      method: 'runtime.workspace.read',
      device_id: 'app-record-1',
      params: {
        root: '/worktree',
        path: '/worktree/outputs/generated-images',
        taskId: 'task',
        commandKey: 'workspace_read_file_chunk',
        args: ['icon.png', '0'],
      },
    })
    emit.mockImplementationOnce((_name, _payload, ack) =>
      ack({
        ok: false,
        error: {
          code: 'remote_control_disabled',
          message: 'Remote control is disabled for this app device',
        },
      })
    )
    await expect(read()).rejects.toMatchObject({ code: 'remote_control_disabled' })
    expect(emit).toHaveBeenCalledTimes(2)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('loads transcripts through the Wework runtime request protocol', async () => {
    emit.mockImplementation((name, payload, acknowledge) => {
      expect(name).toBe('runtime:request')
      expect(payload).toMatchObject({
        method: 'runtime.tasks.transcript',
        device_id: 'device-1',
        timeout_seconds: 15,
        params: {
          deviceId: 'device-1',
          taskId: 'task-1',
          limit: 5,
        },
      })
      acknowledge({
        ok: true,
        result: {
          taskId: 'task-1',
          workspacePath: '/work',
          runtime: 'codex',
          turns: [],
          runtimeTurns: [],
          messages: [{ id: 'user-1', role: 'user', content: 'pwd' }],
        },
      })
    })
    const stream = await createStream(config)

    await expect(
      stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })
    ).resolves.toMatchObject({ taskId: 'task-1', messages: [{ content: 'pwd' }] })
  })

  it('loads the preceding transcript page with the server cursor', async () => {
    emit.mockImplementation((name, payload, acknowledge) => {
      expect(name).toBe('runtime:request')
      expect(payload).toMatchObject({
        method: 'runtime.tasks.transcript',
        params: {
          deviceId: 'device-1',
          taskId: 'task-1',
          limit: 5,
          beforeCursor: 'offset:15',
          transcriptProtocolVersion: 2,
        },
      })
      acknowledge({
        ok: true,
        result: {
          taskId: 'task-1',
          workspacePath: '/work',
          runtime: 'codex',
          turns: [],
          runtimeTurns: [],
          messages: [{ id: 'user-older', role: 'user', content: 'older' }],
          hasMoreBefore: true,
          beforeCursor: 'offset:10',
        },
      })
    })
    const stream = await createStream(config)

    await expect(
      stream.getTranscript(
        { deviceId: 'device-1', taskId: 'task-1' },
        { beforeCursor: 'offset:15' }
      )
    ).resolves.toMatchObject({ beforeCursor: 'offset:10' })
  })

  it.each(['inProgress', 'completed'])(
    'projects native history with the answered runtime interaction when the turn is %s',
    async status => {
      const response = {
        requestId: 0,
        interactionScope: 'turn-1',
        answers: { direction: { answers: ['Complete'] } },
      }
      const question = {
        id: 'request-user-input-0',
        type: 'tool',
        tool_name: 'request_user_input',
        status: 'pending',
        render_payload: {
          kind: 'request_user_input',
          requestId: 0,
          interactionScope: 'turn-1',
          interactionStatus: 'pending',
          questions: [{ id: 'direction', question: 'Continue?' }],
        },
      }
      emit.mockImplementation((_name, _payload, acknowledge) => {
        acknowledge({
          ok: true,
          result: {
            taskId: 'task-1',
            workspacePath: '/work',
            runtime: 'codex',
            running: status === 'inProgress',
            // Native messages do not own the executor's settled answer.
            messages: [{ id: 'native', role: 'assistant', content: 'Done' }],
            turns: [
              {
                id: 'turn-1',
                status,
                items: [
                  { id: question.id, type: 'block', block: question },
                  { id: 'reply', type: 'assistant_text', content: 'Done' },
                ],
              },
              {
                id: 'turn-2',
                status: 'inProgress',
                items: [
                  {
                    id: question.id,
                    type: 'block',
                    block: {
                      ...question,
                      render_payload: { ...question.render_payload, interactionScope: 'turn-2' },
                    },
                  },
                ],
              },
            ],
            runtimeTurns: [
              {
                id: 'turn-1',
                status,
                items: [
                  {
                    id: question.id,
                    type: 'block',
                    block: {
                      ...question,
                      status: 'done',
                      render_payload: {
                        ...question.render_payload,
                        interactionStatus: 'answered',
                        response,
                      },
                    },
                  },
                ],
              },
            ],
            hasMoreBefore: true,
            beforeCursor: 'native-cursor',
          },
        })
      })
      const stream = await createStream(config)
      const transcript = await stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })
      expect(transcript).toMatchObject({ hasMoreBefore: true, beforeCursor: 'native-cursor' })
      const answered = transcript.messages.find(message => message.subtaskId === 'turn-1')
      expect(answered).toMatchObject({
        content: 'Done',
        blocks: [
          {
            status: 'done',
            renderPayload: { interactionStatus: 'answered', response },
          },
        ],
        runtimeItems: [
          { id: 'request-user-input-0', type: 'block' },
          { id: 'reply', type: 'assistant_text', content: 'Done' },
        ],
      })
      const next = transcript.messages.find(message => message.subtaskId === 'turn-2')
      expect(next?.blocks?.[0]).toMatchObject({
        status: 'pending',
        renderPayload: { interactionStatus: 'pending', interactionScope: 'turn-2' },
      })
    }
  )

  it('loads only the selected device work through the Mac runtime protocol', async () => {
    emit.mockImplementation((name, payload, acknowledge) => {
      expect(name).toBe('runtime:request')
      expect(payload).toMatchObject({
        method: 'runtime.tasks.list',
        device_id: 'device-1',
        timeout_seconds: 75,
        params: {},
      })
      acknowledge({
        ok: true,
        result: {
          workspaces: [
            {
              workspacePath: '/work/Wegent',
              label: 'Wegent',
              tasks: [{ taskId: 'task-1', title: 'Fix loading', runtime: 'codex' }],
            },
          ],
        },
      })
    })
    const stream = await createStream(config)

    await expect(stream.listWork('device-1', 'Mac Studio')).resolves.toMatchObject({
      projects: [
        {
          project: { name: 'Wegent' },
          deviceWorkspaces: [
            {
              deviceId: 'device-1',
              deviceName: 'Mac Studio',
              tasks: [{ taskId: 'task-1', workspacePath: '/work/Wegent' }],
            },
          ],
        },
      ],
      totalTasks: 1,
    })
  })

  it('decompresses large transcript acknowledgements', async () => {
    const transcript = {
      taskId: 'task-1',
      workspacePath: '/work',
      runtime: 'codex',
      turns: [],
      runtimeTurns: [],
      messages: [{ id: 'assistant-1', role: 'assistant', content: '历史消息'.repeat(1000) }],
    }
    emit.mockImplementation((_name, _payload, acknowledge) => {
      acknowledge({
        ok: true,
        result: {
          __runtimeRpcEncoding: 'gzip+base64+json',
          payload: base64.encode(gzipSync(strToU8(JSON.stringify(transcript)))),
        },
      })
    })
    const stream = await createStream(config)

    await expect(
      stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })
    ).resolves.toMatchObject(transcript)
  })

  it('bounds the client wait for a lost transcript ACK and ignores late delivery', async () => {
    vi.useFakeTimers()
    const stream = await createStream(config)
    const read = stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })
    const failed = expect(read).rejects.toThrow('runtime.tasks.transcript 请求超时')
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_ACK_TIMEOUT_MS)
    await failed
    const [, request, acknowledge] = emit.mock.calls[0]!
    expect(request.timeout_seconds).toBe(15)
    acknowledge({ ok: true, result: { turns: [] } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('loads the latest canonical page through the PC chunked transcript protocol', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('atob', undefined)
    const transcript = {
      taskId: 'task-1',
      threadId: 'thread-1',
      workspacePath: '/work',
      runtime: 'codex',
      beforeCursor: 'native-older-page',
      hasMoreBefore: true,
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          items: [{ id: 'reply', type: 'assistant_text', content: '历史消息' }],
        },
      ],
    }
    const bytes = gzipSync(strToU8(JSON.stringify({ transcript, strings: [], references: [] })))
    const split = Math.floor(bytes.length / 2)
    const snapshotId = 'a'.repeat(64)
    emit.mockImplementation((_name, payload, acknowledge) => {
      const offset = payload.params.transcriptTransfer?.offset ?? 0
      // The older wire format cannot return this page within its relay limit.
      if (payload.params.transcriptProtocolVersion !== 2) {
        acknowledge({
          ok: false,
          error: {
            code: 'runtime_rpc_failed',
            message: 'Response exceeded the transport payload limit',
          },
        })
        return
      }
      // At 128 kbps the maximum wire payload needs over 30 seconds per ACK.
      setTimeout(
        () =>
          acknowledge({
            ok: true,
            result: {
              transcriptProtocolVersion: 2,
              transfer: {
                encoding: 'gzip+base64+json',
                snapshotId,
                totalBytes: bytes.length,
                offset,
                nextOffset: offset === 0 ? split : null,
                payload: base64.encode(bytes.slice(offset, offset === 0 ? split : undefined)),
              },
            },
          }),
        31_000
      )
    })
    const stream = await createStream(config)

    const read = stream.getTranscript({
      deviceId: 'device-1',
      taskId: 'task-1',
      threadId: 'thread-1',
    })
    await vi.advanceTimersByTimeAsync(62_000)
    await expect(read).resolves.toMatchObject({
      beforeCursor: 'native-older-page',
      hasMoreBefore: true,
      messages: [{ role: 'assistant', content: '历史消息' }],
    })
    const query = {
      deviceId: 'device-1',
      taskId: 'task-1',
      threadId: 'thread-1',
      limit: 5,
      transcriptProtocolVersion: 2,
    }
    expect(emit.mock.calls.map(([, payload]) => payload.params)).toEqual([
      query,
      { ...query, transcriptTransfer: { snapshotId, offset: split } },
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects a transcript without canonical turns like PC', async () => {
    emit.mockImplementation((_name, _payload, acknowledge) => {
      acknowledge({ ok: true, result: { messages: [] } })
    })
    const stream = await createStream(config)
    await expect(stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })).rejects.toThrow(
      'missing canonical turns'
    )
    expect(emit).toHaveBeenCalledOnce()
  })

  it('surfaces runtime acknowledgement errors', async () => {
    emit.mockImplementation((_name, _payload, acknowledge) => {
      acknowledge({
        ok: false,
        error: { code: 'device_offline', message: 'Executor offline' },
      })
    })
    const stream = await createStream(config)

    await expect(stream.getTranscript({ deviceId: 'device-1', taskId: 'task-1' })).rejects.toThrow(
      'device_offline: Executor offline'
    )
    expect(emit).toHaveBeenCalledOnce()
  })

  it('uses the Wework runtime relay contract and strictly scopes events', async () => {
    const listener = vi.fn()
    const stream = await createStream(config)
    await stream.subscribe({ deviceId: 'device-1', taskId: 'task-1' }, listener, vi.fn())

    expect(io).toHaveBeenCalledWith(
      'wss://stream.wegent.example/wework-runtime',
      expect.objectContaining({
        path: '/socket.io',
        auth: { token: 'token', client_origin: 'wework' },
      })
    )
    expect(connect).toHaveBeenCalledOnce()

    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: {
        taskId: 'task-1',
        deviceId: 'device-1',
        data: { delta: 'hello' },
      },
    })
    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: {
        taskId: 'other-task',
        deviceId: 'device-1',
        data: { delta: 'ignored' },
      },
    })
    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: { data: { delta: 'unscoped' } },
    })

    expect(listener).toHaveBeenCalledOnce()
  })

  it.each(['cloud', 'remote', 'app'] as const)(
    'projects %s transport IDs before scoping reasoning and text events, as PC does',
    async deviceType => {
      const devices: DeviceInfo[] = [
        {
          id: 1,
          device_id: 'logical-device',
          execution_target_id: deviceType === 'app' ? 'app-record-1' : undefined,
          socket_device_id: 'socket-device',
          runtime_instance_id: 'runtime-instance',
          name: 'Executor',
          device_type: deviceType,
          bind_shell: 'claudecode',
          status: 'online',
        },
      ]
      const listener = vi.fn()
      const lifecycle = vi.fn()
      const stream = await createStream(config, () => devices)
      const target = deviceType === 'app' ? 'app-record-1' : 'logical-device'
      await stream.subscribe({ deviceId: target, taskId: 'task' }, listener, vi.fn())
      stream.subscribeLifecycle(lifecycle, vi.fn())
      for (const [name, data] of [
        ['response.created', {}],
        ['response.reasoning_summary_text.delta', { delta: '检查' }],
        ['response.output_text.delta', { itemId: 'text', delta: '你好' }],
        ['response.completed', {}],
      ] as const) {
        handlers.get('runtime:event')?.({
          event: name,
          payload: {
            deviceId: 'socket-device',
            taskId: 'task',
            subtaskId: 'turn',
            data,
          },
        })
      }
      expect(listener.mock.calls.map(([event]) => event.name)).toEqual([
        'response.created',
        'response.reasoning_summary_text.delta',
        'response.output_text.delta',
        'response.completed',
      ])
      expect(listener.mock.calls[2]![0].payload).toMatchObject({
        deviceId: target,
        data: { delta: '你好' },
      })
      expect(lifecycle.mock.calls[2]![0]).toEqual({ deviceId: target, taskId: 'task' })
    }
  )

  it.each([false, true])(
    'preserves record-specific execution targets when registrations share a runtime (reversed: %s)',
    async reversed => {
      const devices: DeviceInfo[] = [200, 201].map(id => ({
        id,
        device_id: `registration-${id}`,
        execution_target_id: `app-record-${id}`,
        socket_device_id: `app-record-${id}`,
        runtime_instance_id: 'same-installation',
        device_type: 'app',
        name: 'Computer',
        bind_shell: 'claudecode',
        status: 'online',
      }))
      if (reversed) devices.reverse()
      const listener = vi.fn()
      const lifecycle = vi.fn()
      let inventory = devices
      const stream = await createStream(config, () => inventory)
      const fileOwner = stream.fileDeviceResolver()
      expect(stream.resolveFileDeviceId('app-record-200', 'app-record-201')).toBe('app-record-200')
      expect(stream.resolveFileDeviceId('same-installation', 'app-record-201')).toBe(
        'app-record-201'
      )
      await stream.subscribe({ deviceId: 'app-record-201', taskId: 'task' }, listener, vi.fn())
      stream.subscribeLifecycle(lifecycle, vi.fn())
      const names = ['response.created', 'response.output_text.delta', 'response.completed']
      for (const name of names) {
        handlers.get('runtime:event')?.({
          event: name,
          payload: { deviceId: 'app-record-201', taskId: 'task', data: { delta: 'partial' } },
        })
      }
      expect(listener.mock.calls.map(([event]) => event.name)).toEqual(names)
      expect(lifecycle.mock.calls.map(([address]) => address)).toEqual(
        names.map(() => ({ deviceId: 'app-record-201', taskId: 'task' }))
      )
      handlers.get('runtime:event')?.({
        event: 'response.output_text.delta',
        payload: { deviceId: 'app-record-200', taskId: 'task', data: { delta: 'other' } },
      })
      expect(listener).toHaveBeenCalledTimes(names.length)
      expect(lifecycle).toHaveBeenLastCalledWith(
        { deviceId: 'app-record-200', taskId: 'task' },
        expect.objectContaining({ name: 'response.output_text.delta' })
      )
      inventory = devices.map(device => ({ ...device, execution_target_id: 'new-' + device.id }))
      expect(stream.resolveFileDeviceId('registration-201')).toBe('new-201')
      expect(fileOwner('registration-201')).toBe('app-record-201')
    }
  )

  it.each([
    { device_id: 'other-computer' },
    { address: { deviceId: 'other-computer' } },
    { address: { device_id: 'other-computer' } },
  ])('preserves PC device field scoping for %j', async deviceFields => {
    const listener = vi.fn()
    const stream = await createStream(config)
    await stream.subscribe({ deviceId: 'selected-computer', taskId: 'task' }, listener, vi.fn())
    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: { taskId: 'task', ...deviceFields, data: { delta: 'private' } },
    })
    expect(listener).not.toHaveBeenCalled()
  })

  it('delivers background task events to the global lifecycle listener', async () => {
    const currentListener = vi.fn()
    const lifecycleListener = vi.fn()
    const stream = await createStream(config)
    await stream.subscribe(
      { deviceId: 'device-1', taskId: 'current-task' },
      currentListener,
      vi.fn()
    )
    const unsubscribe = stream.subscribeLifecycle(lifecycleListener, vi.fn())

    handlers.get('runtime:event')?.({
      event: 'response.completed',
      payload: { taskId: 'background-task', deviceId: 'device-1' },
    })

    expect(currentListener).not.toHaveBeenCalled()
    expect(lifecycleListener).toHaveBeenCalledWith(
      { deviceId: 'device-1', taskId: 'background-task' },
      expect.objectContaining({ name: 'response.completed' })
    )

    unsubscribe()
    handlers.get('runtime:event')?.({
      event: 'response.completed',
      payload: { taskId: 'other-task', deviceId: 'device-1' },
    })
    expect(lifecycleListener).toHaveBeenCalledOnce()
  })

  it('never assigns a shared alias to one of two independent installations', async () => {
    const devices: DeviceInfo[] = [1, 2].map(id => ({
      id,
      device_id: `computer-${id}`,
      execution_target_id: `app-record-${id}`,
      runtime_instance_id: `installation-${id}`,
      app_device_id: 'shared-alias',
      name: 'Computer',
      device_type: 'app',
      bind_shell: 'claudecode',
      status: 'online',
    }))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const listener = vi.fn()
    const lifecycle = vi.fn()
    const stream = await createStream(config, () => devices)
    expect(() => stream.resolveFileDeviceId('shared-alias', 'app-record-1')).toThrow(
      'ambiguous-executor-identity'
    )
    await stream.subscribe({ deviceId: 'app-record-1', taskId: 'task' }, listener, vi.fn())
    stream.subscribeLifecycle(lifecycle, vi.fn())
    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: {
        deviceId: 'shared-alias',
        taskId: 'task',
        subtaskId: 'turn',
        data: { delta: 'private' },
      },
    })
    expect(listener).not.toHaveBeenCalled()
    expect(lifecycle).not.toHaveBeenCalled()
    handlers.get('runtime:event')?.({
      event: 'response.output_text.delta',
      payload: {
        deviceId: 'app-record-1',
        taskId: 'task',
        subtaskId: 'turn',
        data: { delta: 'own' },
      },
    })
    expect(listener).toHaveBeenCalledOnce()
    warning.mockRestore()
  })

  it('uses the latest inventory and nested runtime routes without reconnecting', async () => {
    let devices: DeviceInfo[] = []
    const listener = vi.fn()
    const stream = await createStream(config, () => devices)
    await stream.subscribe({ deviceId: 'logical', taskId: 'task' }, listener, vi.fn())
    devices = [
      {
        id: 1,
        device_id: 'logical',
        device_type: 'remote',
        name: 'Remote',
        bind_shell: 'claudecode',
        status: 'online',
        runtime_routes: [
          {
            kind: 'remote-relay',
            device_id: 'old-address',
            runtime_device_id: 'wire-route',
            status: 'online',
          },
        ],
      },
    ]
    handlers.get('runtime:event')?.({
      event: 'response.created',
      payload: {
        deviceId: 'wire-route',
        taskId: 'task',
        subtaskId: 'turn',
      },
    })
    expect(listener).toHaveBeenCalledOnce()
    expect(listener.mock.calls[0]![0].payload.deviceId).toBe('logical')
    expect(connect).toHaveBeenCalledOnce()
  })

  it('reloads the canonical transcript after a socket reconnection', async () => {
    const onReconnect = vi.fn()
    const onLifecycleReconnect = vi.fn()
    const onLifecycleEvent = vi.fn()
    const stream = await createStream(config)
    await stream.subscribe({ deviceId: 'device-1', taskId: 'task-1' }, vi.fn(), onReconnect)
    stream.subscribeLifecycle(onLifecycleEvent, onLifecycleReconnect)

    const raw = vi.mocked(io).mock.results.at(-1)!.value
    raw.connected = false
    handlers.get('disconnect')?.('transport close')
    raw.connected = true
    handlers.get('connect')?.()
    expect(onReconnect).toHaveBeenCalledOnce()
    expect(onLifecycleReconnect).toHaveBeenCalledOnce()

    stream.dispose()
    expect(disconnect).toHaveBeenCalledOnce()
    handlers.get('runtime:event')?.({
      event: 'response.completed',
      payload: { deviceId: 'device-1', taskId: 'background-task' },
    })
    expect(onLifecycleEvent).not.toHaveBeenCalled()
  })
})
