import { copyWorkspaceFileChunks } from './mobileRemoteFiles'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('expo-file-system', () => ({
  File: class MockFile {
    exists = true
  },
}))

import { RuntimeApi, RuntimeApiError } from './runtimeApi'
import { taskSystemPreference } from './taskNotifications'
import type { LocalRuntimeApi } from './localRuntimeApi'

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))

const config = {
  backendUrl: 'https://wegent.example',
  apiBaseUrl: 'https://wegent.example/api/v1',
  socketBaseUrl: 'https://wegent.example',
  socketPath: '/socket.io',
  accessToken: 'secret-token',
}

describe('RuntimeApi', () => {
  it('keeps redacted task chunks separate from absolute workspace reads', async () => {
    const stdout = {
      path: 'shot.png',
      name: 'shot.png',
      size: 1,
      offset: 0,
      eof: true,
      content_base64: 'YQ==',
    }
    const request = vi.fn().mockResolvedValue({ success: true, stdout })
    const api = new RuntimeApi(config, undefined, undefined, {
      request,
      executeCommand: vi.fn(),
      isAppDevice: () => true,
    })
    const read = (path?: string) => api.readTaskAttachmentFileChunk('device', 'task', -1, 0, path)
    await expect(read('C:\\project\\shot.png')).resolves.toMatchObject({
      path: 'shot.png',
      contentBase64: 'YQ==',
    })
    await expect(read()).resolves.toMatchObject({ name: 'shot.png' })
    await expect(read('/project/other.png')).rejects.toThrow('Invalid task attachment')
    await expect(api.readWorkspaceFileChunk('device', '/project/shot.png', 0)).rejects.toThrow(
      'Invalid workspace'
    )
    for (const changed of [{ path: '/host/shot.png' }, { offset: 1 }, { name: 'other.png' }]) {
      request.mockResolvedValueOnce({ success: true, stdout: { ...stdout, ...changed } })
      await expect(read('/project/shot.png')).rejects.toThrow('Invalid')
    }
  })

  it('checks the original desktop bytes even with a missing or unchanged file timestamp', async () => {
    const request = vi.fn()
    const api = new RuntimeApi(config, undefined, undefined, { request, executeCommand: vi.fn() })
    const read = (offset: number) => api.readTaskAttachmentFileChunk('desktop', 'task', -1, offset)
    const data = {
      name: 'shot.png',
      path: 'shot.png',
      size: 3,
      offset: 0,
      eof: false,
      content_base64: btoa('a'),
    }
    const first = {
      ...data,
      attachment_sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    }
    request.mockResolvedValueOnce({ success: true, stdout: data })
    await expect(read(0)).rejects.toThrow('校验值')
    for (const tail of ['bc', 'xy']) {
      request.mockResolvedValueOnce({ success: true, stdout: first }).mockResolvedValueOnce({
        success: true,
        stdout: { ...data, offset: 1, eof: true, content_base64: btoa(tail) },
      })
      const write = vi.fn()
      const result = copyWorkspaceFileChunks(read, write, { signal: new AbortController().signal })
      if (tail === 'bc') await expect(result).resolves.toBe(3)
      else await expect(result).rejects.toThrow('附件内容已经变化')
      expect(write).toHaveBeenCalledTimes(tail === 'bc' ? 2 : 1)
    }
  })

  it('opens offline without contacting Backend and does not expose cloud models', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const api = new RuntimeApi(null)
    expect(await api.listDevices()).toEqual({ items: [] })
    expect(await api.listModels()).toEqual({ data: [] })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(['headers', 'body'])(
    'releases preference requests stalled on native %s even if cancellation is ignored',
    async stage => {
      const api = new RuntimeApi(config)
      api.updateBackend(config, 1)
      const transport = api.collaborationTransport()
      const fetcher = vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', fetcher)
      for (let i = 1; i <= 100; i++) {
        const entered = Promise.withResolvers<void>()
        const stall = () => {
          entered.resolve()
          return new Promise<never>(() => {})
        }
        const response = new Response()
        response.text = stall
        fetcher.mockImplementationOnce(stage === 'headers' ? stall : async () => response)
        const controller = new AbortController()
        const read = taskSystemPreference(
          'scope',
          transport,
          controller.signal,
          i % 2 ? undefined : false
        )
        await entered.promise
        controller.abort()
        await expect(read).rejects.toMatchObject({ name: 'AbortError' })
        expect(api['requests'].size, `retained requests after ${i} cancellations`).toBe(0)
      }
      fetcher.mockResolvedValueOnce(Response.json({ tasks: { system: true } }))
      await expect(
        taskSystemPreference('scope', transport, new AbortController().signal)
      ).resolves.toBe(true)
    }
  )

  it('keeps account cancellation active across a preference GET with a refreshed token', async () => {
    const api = new RuntimeApi(config)
    api.updateBackend(config, 1)
    const transport = api.collaborationTransport()
    const retried = Promise.withResolvers<void>()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockImplementationOnce(() => {
        retried.resolve()
        return new Promise<never>(() => {})
      })
    vi.stubGlobal('fetch', fetcher)
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(taskSystemPreference('scope', transport, cancelled.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetcher).not.toHaveBeenCalled()
    const read = taskSystemPreference('scope', transport, new AbortController().signal)
    api.updateBackend({ ...config, accessToken: 'refreshed' }, 1)
    await retried.promise
    api.updateBackend(null)
    await expect(read).rejects.toThrow('账号已变化')
  })

  it.each([null, { ...config, accessToken: 'account-b' }])(
    'invalidates old account HTTP responses on session change',
    async next => {
      let complete!: (response: Response) => void
      const fetcher = vi.fn().mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            complete = resolve
          })
      )
      vi.stubGlobal('fetch', fetcher)
      const api = new RuntimeApi(config)
      api.updateBackend(config, 1)
      const pending = api.listModels()
      const rejected = expect(pending).rejects.toThrow('账号已变化')
      api.updateBackend(next, 2)
      expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true)
      complete(new Response(JSON.stringify({ data: [{ name: 'private-account-a' }] })))
      await rejected
    }
  )

  it('checks account ownership again after asynchronous response decoding', async () => {
    let complete!: (body: string) => void
    const body = new Promise<string>(resolve => {
      complete = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => body,
      })
    )
    const api = new RuntimeApi(config)
    api.updateBackend(config, 1)
    const pending = api.listModels()
    const rejected = expect(pending).rejects.toThrow('账号已变化')
    await Promise.resolve()
    api.updateBackend({ ...config, accessToken: 'account-b' }, 2)
    complete('{"data":[{"name":"private-account-a"}]}')
    await rejected
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('scopes report reads and validates the resumed task on both phone and remote devices', async () => {
    const request = vi.fn().mockResolvedValue({ report: {} })
    const requestUserWork = vi.fn().mockResolvedValue({ accepted: true, taskId: 'task' })
    const phone = 'mobile-local:installation:current'
    const local = {
      runtime: { ownsDevice: (id: string) => id === phone, requestUserWork },
    } as unknown as LocalRuntimeApi
    const api = new RuntimeApi(
      config,
      undefined,
      undefined,
      { request, executeCommand: vi.fn() },
      local
    )
    await api.reportRuns(7, 'pc', 'editor', ['task'])
    expect(request).toHaveBeenCalledWith(
      'runtime.stand_in.work.list',
      { userId: 7, roleId: 'editor', reportTaskIds: ['task'] },
      'pc'
    )
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"accepted":true,"taskId":"task"}'))
      .mockResolvedValueOnce(new Response('{"accepted":true,"taskId":"other"}'))
    vi.stubGlobal('fetch', fetchMock)
    const address = { deviceId: 'pc', taskId: 'task' }
    const instruction = {
      message: '复查',
      expectedStandInRun: 12345,
      clientUserMessageId: 'message-id',
    }
    const send = (deviceId: string) =>
      api.continueAssistantWork({ ...address, deviceId }, '复查', 12345, 'message-id')
    await send(phone)
    expect(requestUserWork.mock.calls[0][3]).toMatchObject({
      ...instruction,
      taskId: 'task',
      address: { deviceId: phone, taskId: 'task' },
    })
    expect(fetchMock).not.toHaveBeenCalled()
    await send('pc')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ...instruction, address })
    await expect(send('pc')).rejects.toThrow('核对')
    await expect(send('mobile-local:previous')).rejects.toThrow('本机执行环境尚未就绪')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('sends blocking answers through the PC structured-response endpoint with scoped identity', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"accepted":true,"taskId":"task"}'))
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config)
    const address = { deviceId: 'device', taskId: 'task' }
    const response = {
      requestId: 0,
      itemId: 'item',
      interactionScope: 'turn',
      answers: { choice: { answers: ['One'] } },
    }
    await api.respondToUserInput(address, response)
    expect(fetchMock.mock.calls[0]![0]).toBe(`${config.apiBaseUrl}/runtime-work/send`)
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      address,
      message: 'One',
      requestUserInputResponse: response,
    })
  })

  it('guides an active async question without sending a blocking response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"accepted":true}'))
    vi.stubGlobal('fetch', fetchMock)
    const address = { deviceId: 'device', taskId: 'task' }
    await new RuntimeApi(config).guideTask(address, 'One', 'guidance')
    expect(fetchMock.mock.calls[0]![0]).toBe(`${config.apiBaseUrl}/runtime-work/guidance`)
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      address,
      message: 'One',
      clientGuidanceId: 'guidance',
    })
  })

  it('routes busy submissions with remote attachments and explicit queue intent', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response('{"accepted":true}')
    )
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config)
    const address = { deviceId: 'remote', taskId: 'task' }
    await api.sendMessage(
      address,
      'later',
      'q',
      { modelName: 'model', modelType: 'public', options: {} },
      { attachmentIds: [3], queueIfBusy: true }
    )
    await api.guideTask(address, 'now', 'g', { attachmentIds: [4] })
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toMatchObject([
      { address, queueIfBusy: true, attachmentIds: [3], clientUserMessageId: 'q' },
      { address, attachmentIds: [4], clientGuidanceId: 'g' },
    ])
    const selection = { modelName: 'model', options: {} }
    await api.sendMessage(address, 'replace', 'interrupt', selection, {
      interrupt: true,
      attachmentIds: [3],
    })
    expect(fetchMock.mock.calls[2]![0]).toBe(`${config.apiBaseUrl}/runtime-work/interrupt-and-send`)
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toEqual({
      address,
      message: 'replace',
      clientUserMessageId: 'interrupt',
      attachmentIds: [3],
      modelId: 'model',
      modelOptions: {},
      modelSelection: selection,
    })
    const guidanceCorrection = { clientGuidanceId: 'g', content: 'new' }
    await api.sendMessage(address, 'correct', 'new', selection, { guidanceCorrection })
    expect(JSON.parse(String(fetchMock.mock.calls[3]![1].body))).toMatchObject({
      address,
      guidanceCorrection,
    })
    expect(() => api.guideTask(address, 'now', 'g', { attachmentIds: [-1] })).toThrow('其他设备')
  })

  it('invalidates only personal desktop consent on a rejected remote send', async () => {
    const notifyAccessRevoked = vi.fn()
    const api = new RuntimeApi(config, undefined, undefined, {
      request: vi.fn(),
      executeCommand: vi.fn(),
      notifyAccessRevoked,
    })
    const denied = 'Remote control is disabled for this app device'
    let detail = 'Insufficient permission'
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ detail }), { status: 403 }))
    const address = { deviceId: 'desktop', taskId: 'task' }
    const selection = { modelName: 'model', options: {} }
    await expect(api.sendMessage(address, 'continue', 'a', selection)).rejects.toThrow(detail)
    detail = denied
    await expect(
      api.sendMessage(
        { ...address, projectSession: { projectId: 'p', issueId: 'i' } },
        'continue',
        'b',
        selection
      )
    ).rejects.toThrow(denied)
    expect(notifyAccessRevoked).not.toHaveBeenCalled()
    await expect(api.sendMessage(address, 'continue', 'c', selection)).rejects.toThrow(denied)
    expect(notifyAccessRevoked).toHaveBeenCalledExactlyOnceWith('desktop')
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ detail }), { status: 502 }))
    await expect(api.sendMessage(address, 'continue', 'd', selection)).rejects.toThrow(denied)
    expect(notifyAccessRevoked).toHaveBeenCalledTimes(2)
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ accepted: false, code: 'remote_control_disabled' }))
    )
    await expect(api.guideTask(address, 'guide', 'e')).resolves.toMatchObject({ accepted: false })
    expect(notifyAccessRevoked).toHaveBeenCalledTimes(3)
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ accepted: false, errorCode: 'remote_control_disabled' }))
    )
    await expect(
      api.createConversation({
        ...address,
        schemaVersion: 2,
        runtime: 'codex',
        message: 'hello',
        title: 'hello',
        clientUserMessageId: 'f',
        modelId: 'model',
        modelType: 'public',
        modelOptions: {},
      })
    ).resolves.toMatchObject({ accepted: false })
    expect(notifyAccessRevoked).toHaveBeenCalledTimes(4)
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            accepted: false,
            error:
              'Remote task access is disabled on this computer or does not allow this operation',
          })
        )
    )
    await expect(api.cancelTask(address)).resolves.toMatchObject({ accepted: false })
    expect(notifyAccessRevoked).toHaveBeenCalledTimes(5)
  })

  it('uses the latest access token without rebuilding its data scope', async () => {
    let token = 'before'
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{"items":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config, undefined, () => token)
    await api.listDevices()
    token = 'after'
    await api.listDevices()
    expect(fetchMock.mock.calls.map(call => call[1].headers.Authorization)).toEqual([
      'Bearer before',
      'Bearer after',
    ])
  })

  it('coalesces composer inventory reads, caches for 30 seconds, and isolates devices', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1)
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{"items":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config)
    const one = api.listInstalledPlugins('first')
    expect(api.listInstalledPlugins('first')).toBe(one)
    await one
    await api.listInstalledPlugins('first')
    expect(fetchMock).toHaveBeenCalledOnce()
    await api.listInstalledPlugins('second')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    now.mockReturnValue(30_002)
    await api.listInstalledPlugins('first')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    api.clearPluginCatalogs()
    await api.listInstalledPlugins('first')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('never caches failed inventory reads', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"detail":"denied"}', { status: 403 }))
      .mockResolvedValueOnce(new Response('{"items":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config)
    await expect(api.listInstalledPlugins('first')).rejects.toThrow('denied')
    await expect(api.listInstalledPlugins('first')).resolves.toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('recovers a rejected read only when its in-flight token has already been replaced', async () => {
    let token = 'expired'
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => {
        token = 'fresh'
        return new Response('{}', { status: 401 })
      })
      .mockResolvedValueOnce(new Response('{"items":[]}'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new RuntimeApi(config, undefined, () => token).listDevices()).resolves.toEqual({
      items: [],
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]![1].headers.Authorization).toBe('Bearer fresh')
  })

  it('never repeats a rejected mutation or a read with an unchanged invalid token', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{}', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(new RuntimeApi(config).listDevices()).rejects.toBeInstanceOf(RuntimeApiError)
    expect(fetchMock).toHaveBeenCalledOnce()
    let token = 'old'
    fetchMock.mockImplementation(async () => {
      token = 'new'
      return new Response('{}', { status: 401 })
    })
    await expect(
      new RuntimeApi(config, undefined, () => token).cancelTask({
        deviceId: 'device',
        taskId: 'task',
      })
    ).rejects.toBeInstanceOf(RuntimeApiError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('loads the Wework model catalog including execution configuration', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    await new RuntimeApi(config).listModels()

    expect(fetchMock).toHaveBeenCalledWith(
      'https://wegent.example/api/v1/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      })
    )
  })

  it('loads only the selected APP catalog through the existing authorized PC endpoint', async () => {
    const native = { runtime: 'codex', provider: 'openai', model_id: 'gpt-6.1-sol' }
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify([
            { id: '11', models: [native], catalog_error: null },
            { id: '12', models: [{ ...native, model_id: 'other-device' }] },
          ])
        )
    )
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi({ ...config, apiBaseUrl: 'https://wegent.example/api' })

    await expect(api.listNativeModels(11)).resolves.toEqual({
      models: [native],
      catalog_error: null,
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://wegent.example/api/v1/resources/execution-environments?device_id=11',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      })
    )
    await expect(api.listNativeModels(13)).rejects.toThrow('设备已不可用')
    fetchMock.mockResolvedValueOnce(
      new Response('{"detail":"Execution environment not found"}', { status: 404 })
    )
    await expect(api.listNativeModels(13)).rejects.toMatchObject({
      status: 404,
      message: '设备已不可用，请刷新设备列表',
    })
  })

  it('creates a standalone chat through the existing create endpoint without preparing a directory', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepted: true,
          deviceId: 'app-record-11',
          taskId: 'task',
          workspacePath: '/Users/owner/Documents/Codex/task',
          runtime: 'codex',
        })
      )
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      new RuntimeApi(config).createConversation({
        schemaVersion: 2,
        deviceId: 'app-record-11',
        taskId: 'task',
        runtime: 'codex',
        message: '你好',
        clientUserMessageId: 'message',
        title: '你好',
        modelId: 'public-model',
        modelType: 'public',
        modelOptions: {},
        standaloneChatWorkspace: true,
      })
    ).resolves.toMatchObject({ accepted: true, workspacePath: '/Users/owner/Documents/Codex/task' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, request] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://wegent.example/api/v1/runtime-work/create')
    expect(request.method).toBe('POST')
    expect(JSON.parse(request.body)).toMatchObject({
      deviceId: 'app-record-11',
      standaloneChatWorkspace: true,
    })
    expect(JSON.parse(request.body)).not.toHaveProperty('workspacePath')
  })

  it('creates a chat using its prepared workspace path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepted: true,
          deviceId: 'cloud-1',
          taskId: 'task-1',
          workspacePath: '/runtime/chat/task-1',
          runtime: 'codex',
        }),
        { status: 200 }
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    await new RuntimeApi(config).createConversation({
      schemaVersion: 2,
      deviceId: 'cloud-1',
      workspacePath: '/Users/me/Documents/Codex/2026-08-31/new-chat-12345678',
      taskId: 'task-1',
      runtime: 'codex',
      message: '你好',
      clientUserMessageId: 'message-1',
      title: '你好',
      modelId: 'wework-gpt-5.6-sol',
      modelType: 'public',
      modelOptions: { reasoning: 'high' },
    })

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(String(request.body))
    expect(body.workspacePath).toBe('/Users/me/Documents/Codex/2026-08-31/new-chat-12345678')
    expect(body).not.toHaveProperty('standaloneChatWorkspace')
  })

  it('reads the home directory and creates project directories on a cloud device', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, stdout: '/Users/me\n' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, stdout: '' }), { status: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)
    const api = new RuntimeApi(config)

    await expect(api.getHomeDirectory('cloud/1')).resolves.toBe('/Users/me')
    await api.createDirectory('cloud/1', '/Users/me/Documents/Codex/chat')

    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://wegent.example/api/v1/devices/cloud%2F1/commands',
      'https://wegent.example/api/v1/devices/cloud%2F1/commands',
    ])
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      command_key: 'home_dir',
      timeout_seconds: 10,
      max_output_bytes: 4096,
    })
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      command_key: 'mkdir_p',
      args: ['/Users/me/Documents/Codex/chat'],
      timeout_seconds: 15,
      max_output_bytes: 4096,
    })
  })

  it('sends the canonical runtime address when continuing a conversation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ accepted: true, taskId: 'task-1' }), {
        status: 200,
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    await new RuntimeApi(config).sendMessage(
      { deviceId: 'cloud-1', taskId: 'task-1', workspacePath: '/work' },
      '继续',
      'message-1',
      {
        modelName: 'wework-gpt-5.6-sol',
        modelType: 'public',
        options: { reasoning: 'high' },
      }
    )

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toEqual({
      address: {
        deviceId: 'cloud-1',
        taskId: 'task-1',
        workspacePath: '/work',
      },
      message: '继续',
      clientUserMessageId: 'message-1',
      modelId: 'wework-gpt-5.6-sol',
      modelType: 'public',
      modelOptions: { reasoning: 'high' },
      modelSelection: {
        modelName: 'wework-gpt-5.6-sol',
        modelType: 'public',
        options: { reasoning: 'high' },
      },
    })
  })

  it('sends uploaded attachment ids through the existing runtime endpoint', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ accepted: true, taskId: 'task-1' }), { status: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)

    await new RuntimeApi(config).sendMessage(
      { deviceId: 'cloud-1', taskId: 'task-1' },
      '检查附件',
      'message-1',
      {
        modelName: 'wework-gpt-5.6-sol',
        modelType: 'public',
        options: { collaborationMode: 'plan' },
      },
      { attachmentIds: [41, 42] }
    )

    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      attachmentIds: [41, 42],
      modelSelection: { options: { collaborationMode: 'plan' } },
    })
  })

  it('cancels the current runtime task through the Wework endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ accepted: true, taskId: 'task-1', workspacePath: '/work' }), {
        status: 200,
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      new RuntimeApi(config).cancelTask({
        deviceId: 'cloud-1',
        taskId: 'task-1',
        workspacePath: '/work',
      })
    ).resolves.toEqual({ accepted: true, taskId: 'task-1', workspacePath: '/work' })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://wegent.example/api/v1/runtime-work/cancel',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          deviceId: 'cloud-1',
          taskId: 'task-1',
          workspacePath: '/work',
        }),
      })
    )
  })

  it('uploads a native file as multipart without constructing a URI FormData part', async () => {
    const uploadFile = vi.fn().mockResolvedValue({
      body: JSON.stringify({
        id: 41,
        filename: 'photo.jpg',
        file_size: 2048,
        mime_type: 'image/jpeg',
      }),
      status: 200,
    })

    const attachment = await new RuntimeApi(config, uploadFile).uploadAttachment({
      uri: 'file:///cache/photo.jpg',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 2048,
    })

    expect(uploadFile).toHaveBeenCalledWith({
      url: 'https://wegent.example/api/v1/attachments/upload',
      uri: 'file:///cache/photo.jpg',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer secret-token',
      },
    })
    expect(attachment).toEqual({
      id: 41,
      filename: 'photo.jpg',
      fileSize: 2048,
      mimeType: 'image/jpeg',
    })
  })

  it.each([false, true])(
    'never uploads a phone attachment to Backend when the local adapter is missing or mismatched (%s)',
    async hasLocal => {
      const uploadFile = vi.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify({
          id: 41,
          filename: 'private.txt',
          file_size: 8,
          mime_type: 'text/plain',
        }),
      })
      const localUpload = vi.fn()
      const local = hasLocal
        ? ({
            runtime: { ownsDevice: vi.fn().mockReturnValue(false) },
            uploadAttachment: localUpload,
          } as unknown as LocalRuntimeApi)
        : undefined
      const api = new RuntimeApi(config, uploadFile, undefined, undefined, local)
      await expect(
        api.uploadAttachment(
          { uri: 'file:///private.txt', name: 'private.txt', mimeType: 'text/plain', size: 8 },
          'mobile-local:installation:previous-environment'
        )
      ).rejects.toThrow('本机执行环境尚未就绪')
      expect(uploadFile).not.toHaveBeenCalled()
      expect(localUpload).not.toHaveBeenCalled()
    }
  )

  it('imports current phone attachments through the owning local adapter', async () => {
    const asset = {
      uri: 'file:///private.txt',
      name: 'private.txt',
      mimeType: 'text/plain',
      size: 8,
    }
    const result = { id: -1, filename: 'private.txt', fileSize: 8, mimeType: 'text/plain' }
    const localUpload = vi.fn().mockResolvedValue(result)
    const local = {
      runtime: { ownsDevice: vi.fn().mockReturnValue(true) },
      uploadAttachment: localUpload,
    } as unknown as LocalRuntimeApi
    const uploadFile = vi.fn()
    const api = new RuntimeApi(config, uploadFile, undefined, undefined, local)
    await expect(api.uploadAttachment(asset, 'mobile-local:installation:current')).resolves.toEqual(
      result
    )
    expect(localUpload).toHaveBeenCalledWith(asset)
    expect(uploadFile).not.toHaveBeenCalled()
  })

  it('preserves a nested backend attachment error', async () => {
    const uploadFile = vi.fn().mockResolvedValue({
      body: JSON.stringify({
        detail: { message: 'Unsupported file type: .heic', error_code: 'unsupported_file_type' },
      }),
      status: 400,
    })

    await expect(
      new RuntimeApi(config, uploadFile).uploadAttachment({
        uri: 'file:///cache/photo.heic',
        name: 'photo.heic',
        mimeType: 'image/heic',
        size: 2048,
      })
    ).rejects.toEqual(
      new RuntimeApiError('Unsupported file type: .heic', 400, {
        detail: { message: 'Unsupported file type: .heic', error_code: 'unsupported_file_type' },
      })
    )
  })

  it('sends a persistent goal in one remote continuation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"accepted":true}'))
    vi.stubGlobal('fetch', fetchMock)
    const address = { deviceId: 'cloud-1', taskId: 'task-1' }
    const initialGoal = {
      objective: '持续完成移动端',
      status: 'active' as const,
      tokenBudget: null,
    }
    const modelSelection = { modelName: 'model', modelType: 'public' as const, options: {} }
    await new RuntimeApi(config).sendMessage(address, initialGoal.objective, 'id', modelSelection, {
      initialGoal,
    })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://wegent.example/api/v1/runtime-work/send',
      expect.objectContaining({ method: 'POST' })
    )
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      address,
      initialGoal,
      message: initialGoal.objective,
      clientUserMessageId: 'id',
      modelSelection,
      modelId: 'model',
      modelType: 'public',
      modelOptions: {},
    })
  })

  it('preserves backend error details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ detail: 'executor offline' }), {
          status: 502,
        })
      )
    )

    await expect(new RuntimeApi(config).listDevices()).rejects.toEqual(
      new RuntimeApiError('executor offline', 502, {
        detail: 'executor offline',
      })
    )
  })
})
