import { expect, test, type APIRequestContext } from '@playwright/test'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { scopedMockUrl } from '../../utils/mock-scope'

const resources = '/api/v1/namespaces/default'
const modelServer = process.env.MOCK_MODEL_SERVER_URL || 'http://localhost:9999'

async function mediaTestHeaders(request: APIRequestContext, user = ADMIN_USER) {
  const api = createApiClient(request)
  const login = await api.login(user.username, user.password)
  const token = login.data?.access_token
  if (!token) throw new Error('Media regression fixture could not authenticate')
  return { Authorization: `Bearer ${token}` }
}

async function createMediaModel(
  request: APIRequestContext,
  headers: Record<string, string>,
  cleanup: string[],
  name: string,
  spec: Record<string, unknown>
) {
  const response = await request.post(`${resources}/models`, {
    headers,
    data: {
      apiVersion: 'agent.wecode.io/v1',
      kind: 'Model',
      metadata: { name, namespace: 'default' },
      spec,
    },
  })
  expect(response.ok(), await response.text()).toBe(true)
  cleanup.unshift(`${resources}/models/${name}`)
}

async function createMediaAgent(
  request: APIRequestContext,
  type: 'image' | 'video',
  headers: Record<string, string>,
  cleanup: string[],
  pipeline?: { models: readonly [string, string]; baseUrl: string; removeLastBot?: boolean },
  restrictModels = false
) {
  const name = `e2e-responses-${type}-${crypto.randomUUID().slice(0, 8)}`
  const createModel = (modelName: string, spec: Record<string, unknown>) =>
    createMediaModel(request, headers, cleanup, modelName, spec)

  const createBot = async (name: string, modelId: string) => {
    await createModel(name, {
      modelType: type,
      protocol: type === 'image' ? 'gpt-image' : 'seedance',
      modelConfig: {
        ...(restrictModels ? { allowed_models: [{ name }] } : {}),
        env: {
          model: type === 'image' ? 'gpt-image' : 'seedance',
          model_id: modelId,
          base_url: pipeline?.baseUrl ?? (type === 'image' ? `${modelServer}/v1` : modelServer),
          api_key: 'mock-model-key',
        },
      },
    })
    const boundName = type === 'image' ? name : `${name}-binding`
    if (type === 'video') {
      await createModel(boundName, {
        isCustomConfig: true,
        modelConfig: { bind_model: name },
      })
    }
    const bot = await request.post('/api/bots', {
      headers,
      data: {
        name,
        namespace: 'default',
        shell_name: 'Chat',
        agent_config: { bind_model: boundName, bind_model_type: 'user' },
        system_prompt: 'Generate the requested media.',
        is_active: true,
      },
    })
    expect(bot.ok(), await bot.text()).toBe(true)
    cleanup.unshift(`${resources}/bots/${name}`)
    const { id } = await bot.json()
    return { bot_id: id, role: 'worker' }
  }

  const modelId = type === 'image' ? 'gpt-image-test' : 'doubao-seedance-test'
  const bots = [await createBot(name, pipeline?.models[0] ?? modelId)]
  if (pipeline) bots.push(await createBot(`${name}-next`, pipeline.models[1]))
  const team = await request.post('/api/teams', {
    headers,
    data: {
      name,
      namespace: 'default',
      bots,
      ...(pipeline ? { workflow: { mode: 'pipeline' } } : {}),
      bind_mode: ['chat'],
      is_active: true,
      requires_workspace: false,
    },
  })
  expect(team.ok(), await team.text()).toBe(true)
  cleanup.unshift(`${resources}/teams/${name}`)
  if (pipeline?.removeLastBot) {
    const deleted = await request.delete(`/api/bots/${bots[1].bot_id}`, {
      headers,
      params: { force: 'true' },
      timeout: 3_000,
    })
    expect(deleted.ok(), await deleted.text()).toBe(true)
  }
  return `default#${name}`
}

test('lists shell model candidates with a caller-scoped whitelist', async ({ request }) => {
  const cleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  const path = '/api/v1/agent-models'
  try {
    const agent = await createMediaAgent(request, 'image', headers, cleanup, undefined, true)
    const modelId = agent.slice('default#'.length)
    const candidate = {
      modelType: 'image',
      isCustomConfig: true,
      modelConfig: { bind_model: modelId },
    }
    const unlistedByBot = `${modelId}-outside-bot-allowlist`
    const allowed = `${modelId}-allowed-user`
    await createMediaModel(request, headers, cleanup, unlistedByBot, candidate)
    await createMediaModel(request, headers, cleanup, allowed, {
      ...candidate,
      allowedUsersEnabled: true,
      allowedUsers: [ADMIN_USER.username],
    })
    await createMediaModel(request, headers, cleanup, `${modelId}-denied-user`, {
      ...candidate,
      allowedUsersEnabled: true,
      allowedUsers: [REGULAR_USER.username],
    })
    await createMediaModel(request, headers, cleanup, `${modelId}-empty-allowlist`, {
      ...candidate,
      allowedUsersEnabled: true,
      allowedUsers: [],
    })
    const unauthenticated = await request.get(path, { params: { agent }, timeout: 3_000 })
    expect(unauthenticated.status(), 'model listing requires authentication').toBe(401)

    const missing = await request.get(path, { headers, timeout: 3_000 })
    expect(missing.status(), 'model listing requires an agent').toBe(400)
    expect(await missing.json()).toEqual({ detail: 'agent is required' })

    const unknown = await request.get(path, {
      headers,
      params: { agent: `${agent}-missing` },
      timeout: 3_000,
    })
    expect(unknown.status(), 'model listing rejects an unknown agent').toBe(404)

    const otherUser = await mediaTestHeaders(request, REGULAR_USER)
    const inaccessible = await request.get(path, {
      headers: otherUser,
      params: { agent },
      timeout: 3_000,
    })
    expect(inaccessible.status(), 'model listing protects a private agent').toBe(404)
    expect(await inaccessible.json()).toEqual({
      detail: `Team '${agent}' not found or not accessible`,
    })

    const keyResponse = await request.post('/api/api-keys', {
      headers,
      data: { name: `Model catalog E2E ${modelId}` },
      timeout: 3_000,
    })
    expect(keyResponse.status(), 'create an API key for the catalog caller').toBe(201)
    const { id: keyId, key } = (await keyResponse.json()) as { id: number; key: string }
    cleanup.unshift(`/api/api-keys/${keyId}`)
    const listing = await request.get(path, {
      headers: { 'X-API-Key': key },
      params: { agent },
      timeout: 3_000,
    })
    expect(listing.status(), 'model listing resolves the requested agent with an API key').toBe(200)
    const body = await listing.json()
    expect(body.models.filter((name: string) => name.startsWith(modelId))).toEqual([
      modelId,
      allowed,
      unlistedByBot,
    ])

    const response = await request.post('/api/v1/responses', {
      headers,
      data: {
        model: `${agent}#${modelId}`,
        input: 'Draw a red square.',
        stream: true,
        wegent_options: { generation: { size: '1536x1024' } },
      },
      timeout: 15_000,
    })
    const stream = await response.text()
    expect(response.status(), stream).toBe(200)
    const events = stream
      .split(/\r?\n/)
      .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map(line => JSON.parse(line.slice(6)))
    const responseId = events.find(event => event.type === 'response.created')?.response?.id
    if (typeof responseId === 'string' && /^resp_\d+$/.test(responseId)) {
      cleanup.unshift(`/api/tasks/${responseId.slice(5)}`)
    }
    expect(
      events.some(event => event.type === 'response.completed'),
      stream
    ).toBe(true)
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
  }
})

test('lists shell candidates before Responses validates model bindings', async ({ request }) => {
  const cleanup: string[] = []
  const privateCleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  const privateHeaders = await mediaTestHeaders(request, REGULAR_USER)
  try {
    const agent = await createMediaAgent(request, 'image', headers, cleanup)
    const prefix = agent.slice('default#'.length)
    const valid = `${prefix}-alias`
    const missing = `${prefix}-missing-alias`
    const cycle = `${prefix}-cyclic-alias`
    const inaccessible = `${prefix}-private-alias`
    const privateTarget = `${prefix}-private-target`
    const emptyConfig = `${prefix}-empty-config`
    const emptyConfigAlias = `${prefix}-empty-config-alias`
    const binding = (target: string) => ({
      modelType: 'image',
      isCustomConfig: true,
      modelConfig: { bind_model: target },
    })
    await createMediaModel(request, privateHeaders, privateCleanup, privateTarget, {
      modelType: 'image',
      protocol: 'gpt-image',
      modelConfig: {
        env: { model: 'gpt-image', base_url: `${modelServer}/v1`, api_key: 'mock-model-key' },
      },
    })
    await createMediaModel(request, headers, cleanup, valid, binding(prefix))
    await createMediaModel(request, headers, cleanup, missing, binding(`${prefix}-absent`))
    await createMediaModel(request, headers, cleanup, cycle, binding(cycle))
    await createMediaModel(request, headers, cleanup, inaccessible, binding(privateTarget))
    await createMediaModel(request, headers, cleanup, emptyConfig, {
      modelType: 'image',
      isCustomConfig: true,
      modelConfig: {},
    })
    await createMediaModel(request, headers, cleanup, emptyConfigAlias, binding(emptyConfig))

    const listing = await request.get('/api/v1/agent-models', {
      headers,
      params: { agent },
      timeout: 3_000,
    })
    expect(listing.status(), await listing.text()).toBe(200)
    const { models } = await listing.json()
    expect(models.filter((name: string) => name.startsWith(prefix))).toEqual(
      [prefix, valid, missing, cycle, inaccessible, emptyConfig, emptyConfigAlias].sort()
    )

    for (const [model, reason] of [
      [missing, 'which was not found'],
      [cycle, 'too deep or cyclic'],
      [inaccessible, 'which was not found'],
    ]) {
      const response = await request.post('/api/v1/responses', {
        headers,
        data: { model: `${agent}#${model}`, input: 'Draw a square.' },
        timeout: 5_000,
      })
      expect(response.status(), await response.text()).toBe(400)
      expect(await response.text()).toContain(reason)
    }
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
    for (const url of privateCleanup) await request.delete(url, { headers: privateHeaders })
  }
})

test('rejects a Pipeline with a missing Bot in both Responses endpoints', async ({ request }) => {
  const cleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  try {
    const agent = await createMediaAgent(request, 'image', headers, cleanup, {
      models: ['gpt-image-test', 'gpt-image-test'],
      baseUrl: `${modelServer}/v1`,
      removeLastBot: true,
    })
    const listing = await request.get('/api/v1/agent-models', {
      headers,
      params: { agent },
      timeout: 3_000,
    })
    const response = await request.post('/api/v1/responses', {
      headers,
      data: { model: `${agent}#${agent.slice('default#'.length)}`, input: 'Draw a square.' },
      timeout: 5_000,
    })
    const error = {
      detail: `Team member Bot 'default/${agent.slice('default#'.length)}-next' is unavailable`,
    }
    expect(listing.status()).toBe(400)
    expect(await listing.json()).toEqual(error)
    expect(response.status()).toBe(400)
    expect(await response.json()).toEqual(error)
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
  }
})

test('streams generated image blocks through the Responses API', async ({ request }) => {
  const cleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  try {
    const model = await createMediaAgent(request, 'image', headers, cleanup)
    const response = await request.post('/api/v1/responses', {
      headers,
      data: {
        model,
        input: 'Draw a red square.',
        stream: true,
        wegent_options: { generation: { size: '1536x1024' } },
      },
      timeout: 15_000,
    })
    const body = await response.text()
    expect(response.status(), body).toBe(200)
    expect(response.headers()['content-type']).toContain('text/event-stream')
    const events = body
      .split(/\r?\n/)
      .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map(line => JSON.parse(line.slice(6)))
    const responseId = events.find(event => event.type === 'response.created')?.response?.id
    if (typeof responseId === 'string' && /^resp_\d+$/.test(responseId)) {
      cleanup.unshift(`/api/tasks/${responseId.slice(5)}`)
    }
    expect(
      events.some(event => event.type === 'response.completed'),
      body
    ).toBe(true)
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'response.block.updated',
          updates: expect.objectContaining({
            image_attachment_ids: expect.arrayContaining([expect.any(Number)]),
          }),
        }),
      ])
    )
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
  }
})

test('persists polled video artifacts and advances the pipeline exactly once', async ({
  request,
}) => {
  test.setTimeout(50_000)
  const cleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  const prefix = `doubao-seedance-pipeline-${crypto.randomUUID()}`
  const providerModels = [`${prefix}-first`, `${prefix}-next`] as const
  const baseUrl = scopedMockUrl(modelServer, prefix)
  try {
    const model = await createMediaAgent(request, 'video', headers, cleanup, {
      models: providerModels,
      baseUrl,
    })
    const queued = await request.post('/api/v1/responses', {
      headers,
      data: { model, input: 'Animate a red square.', stream: false },
      timeout: 8_000,
    })
    expect(queued.status(), await queued.text()).toBe(200)
    const { id, status } = await queued.json()
    expect(id).toMatch(/^resp_\d+$/)
    const taskUrl = `/api/tasks/${id.slice(5)}`
    cleanup.unshift(taskUrl)
    expect(status).toBe('queued')

    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/v1/responses/${id}`, { headers, timeout: 3_000 })
          expect(response.ok(), await response.text()).toBe(true)
          const result = await response.json()
          return result.status === 'failed' ? result.error : result.status
        },
        { timeout: 24_000, message: 'Both video stages should reach terminal completion' }
      )
      .toBe('completed')

    const detail = await request.get(taskUrl, { headers, timeout: 3_000 })
    expect(detail.ok(), await detail.text()).toBe(true)
    const { subtasks } = await detail.json()
    const assistants = subtasks.filter((subtask: { role: string }) => subtask.role === 'ASSISTANT')
    expect(assistants.map((subtask: { status: string }) => subtask.status)).toEqual([
      'COMPLETED',
      'COMPLETED',
    ])
    const attachmentIds = new Set<number>()
    for (const { result } of assistants) {
      const block = result.blocks.find((block: { type: string }) => block.type === 'video')
      expect(block).toMatchObject({
        status: 'done',
        is_placeholder: false,
        video_progress: 100,
        video_attachment_id: expect.any(Number),
      })
      const attachmentId = block.video_attachment_id
      attachmentIds.add(attachmentId)
      const downloadUrl = `/api/attachments/${attachmentId}/download`
      expect(block.video_url).toBe(downloadUrl)
      const download = await request.get(downloadUrl, { headers, timeout: 5_000 })
      expect(download.status()).toBe(200)
      expect((await download.body()).toString('hex')).toBe(
        '00000018667479706d703432000000006d70343269736f6d'
      )
    }
    expect(attachmentIds.size).toBe(2)

    const captured = await request.get(`${baseUrl}/captured-requests`, { timeout: 3_000 })
    expect(captured.status()).toBe(200)
    const requests: { method: string; url: string; body?: { model?: string } | null }[] =
      await captured.json()
    expect(
      requests
        .filter(entry => entry.method === 'POST' && entry.url === '/contents/generations/tasks')
        .map(entry => entry.body?.model)
        .filter(model => model?.startsWith(prefix))
    ).toEqual([...providerModels])
    for (const providerModel of providerModels) {
      expect(
        requests.filter(
          entry =>
            entry.method === 'GET' &&
            entry.url.startsWith(`/contents/generations/tasks/${providerModel}-`)
        ).length
      ).toBeGreaterThanOrEqual(2)
    }
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
  }
})

test('resolves a bound video model and submits it through the asynchronous Responses path', async ({
  request,
}) => {
  const cleanup: string[] = []
  const headers = await mediaTestHeaders(request)
  try {
    const model = await createMediaAgent(request, 'video', headers, cleanup)
    const queued = await request.post('/api/v1/responses', {
      headers,
      data: { model, input: 'Animate a red square.', stream: false },
      timeout: 8_000,
    })
    expect(queued.status(), await queued.text()).toBe(200)
    const { id, status } = await queued.json()
    expect(id).toMatch(/^resp_\d+$/)
    cleanup.unshift(`/api/tasks/${id.slice(5)}`)
    expect(status).toBe('queued')
    await expect
      .poll(
        async () => {
          const task = await request.get(`/api/v1/responses/${id}`, {
            headers,
            timeout: 3_000,
          })
          const result = await task.json()
          return result.status === 'failed' ? result.error?.message : result.status
        },
        { timeout: 8_000, message: 'The video worker should reach the Seedance model service' }
      )
      .toContain('Mock Seedance rejected the video request')

    const response = await request.post('/api/v1/responses', {
      headers,
      data: { model, input: 'Animate a red square.', stream: true, previous_response_id: id },
      timeout: 8_000,
    })
    expect(response.status(), await response.text()).toBe(400)
    expect(await response.json()).toEqual({
      detail:
        'Streaming is not supported for video generation. Use stream=false and poll GET /api/v1/responses/{id}.',
    })
  } finally {
    for (const url of cleanup) await request.delete(url, { headers })
  }
})
