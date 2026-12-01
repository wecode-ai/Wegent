import { expect, test, type APIRequestContext } from '@playwright/test'
import { ADMIN_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'

const resources = '/api/v1/namespaces/default'
const modelServer = process.env.MOCK_MODEL_SERVER_URL || 'http://localhost:9999'

async function mediaTestHeaders(request: APIRequestContext) {
  const api = createApiClient(request)
  const login = await api.login(ADMIN_USER.username, ADMIN_USER.password)
  const token = login.data?.access_token
  if (!token) throw new Error('Media regression fixture could not authenticate')
  return { Authorization: `Bearer ${token}` }
}

async function createMediaAgent(
  request: APIRequestContext,
  type: 'image' | 'video',
  headers: Record<string, string>,
  cleanup: string[]
) {
  const name = `e2e-responses-${type}-${crypto.randomUUID().slice(0, 8)}`
  const createModel = async (modelName: string, spec: Record<string, unknown>) => {
    const response = await request.post(`${resources}/models`, {
      headers,
      data: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Model',
        metadata: { name: modelName, namespace: 'default' },
        spec,
      },
    })
    expect(response.ok(), await response.text()).toBe(true)
    cleanup.unshift(`${resources}/models/${modelName}`)
  }

  await createModel(name, {
    modelType: type,
    protocol: type === 'image' ? 'gpt-image' : 'seedance',
    modelConfig: {
      env: {
        model: type === 'image' ? 'gpt-image' : 'seedance',
        model_id: type === 'image' ? 'gpt-image-test' : 'doubao-seedance-test',
        base_url: type === 'image' ? `${modelServer}/v1` : modelServer,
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
  const team = await request.post('/api/teams', {
    headers,
    data: {
      name,
      namespace: 'default',
      bots: [{ bot_id: (await bot.json()).id, role: 'worker' }],
      bind_mode: ['chat'],
      is_active: true,
      requires_workspace: false,
    },
  })
  expect(team.ok(), await team.text()).toBe(true)
  cleanup.unshift(`${resources}/teams/${name}`)
  return `default#${name}`
}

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
