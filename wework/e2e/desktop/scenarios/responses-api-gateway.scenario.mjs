import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CLOUD_DEVICE_ID, CLOUD_PUBLIC_MODEL_NAME } from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const TEAM = 'responses-gateway-chat'
const CHAT_PROMPT = `RESPONSES_GATEWAY_CHAT_${process.pid}`
const CHAT_RESULT = `CHAT_DISPATCH_PERSISTED_${process.pid}`
const CONNECTOR_PROMPT = `RESPONSES_GATEWAY_FOLLOW_UP_${process.pid}`
const CONNECTOR_RESULT = `CONNECTOR_GUIDANCE_COMPLETED_${process.pid}`
const CONNECTOR_SLUG = `responses-guidance-${process.pid}`
const CONNECTOR_GUIDANCE = '<wegent_connector_apps>'
const CURRENT_TIME_REMINDER =
  /^<system-reminder><CurrentTime>\d{4}-\d{2}-\d{2} \d{2}:\d{2}<\/CurrentTime><\/system-reminder>$/
const RUNTIME_PROMPT = `RESPONSES_GATEWAY_RUNTIME_${process.pid}`
const RUNTIME_RESULT = `NATIVE_RUNTIME_COMPLETED_${process.pid}`

// Only the upstream model is simulated. HTTP, auth, dispatch, MySQL, Redis,
// Chat Shell and the desktop Runtime all use the common Cloud E2E services.
export function createDesktopScenario({
  checkpoint,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
}) {
  let cloud, environment, user, apiKey
  const modelRequests = []
  const evidence = { checkpoint: 'responses-api-gateway', hostCheckpoint: checkpoint }

  async function request(path, body, token = cloud.authToken, method = body ? 'POST' : 'GET') {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(body?.input ? modelResponseTimeoutMs : uiTimeoutMs),
    })
    const text = await response.text()
    assert.ok(response.ok, `${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }

  async function until(load, accept, message, intervalMs = 200) {
    const deadline = Date.now() + modelResponseTimeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await load()
      if (accept(latest)) return latest
      await new Promise(resolve => setTimeout(resolve, intervalMs))
    }
    assert.fail(`${message}: ${JSON.stringify(latest)}`)
  }

  function outputText(response) {
    return response.output
      .filter(item => item.type === 'message' && item.role === 'assistant')
      .flatMap(item => item.content)
      .filter(part => part.type === 'output_text')
      .map(part => part.text)
      .join('')
  }

  async function databaseCounts() {
    return cloud.queryDatabase(
      'SELECT (SELECT COUNT(*) FROM tasks WHERE user_id = %s) AS tasks, ' +
        '(SELECT COUNT(*) FROM subtasks WHERE user_id = %s) AS subtasks',
      [user.id, user.id]
    )
  }

  async function verifyRejectedCreates(deviceId, model) {
    const before = await databaseCounts()
    const conversationsPath = `/v1/conversations?device_id=${encodeURIComponent(deviceId)}`
    const conversations = await request(conversationsPath, null, apiKey)
    const dispatched = modelRequests.length
    for (const body of [
      { model: `default#${TEAM}`, input: CHAT_PROMPT, background: true },
      {
        model,
        input: RUNTIME_PROMPT,
        execution: { type: 'wework', device_id: deviceId },
      },
    ]) {
      for (const token of [null, 'wg-invalid-responses-e2e-key']) {
        const response = await fetch(`${cloud.backendUrl}/api/v1/responses`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(uiTimeoutMs),
        })
        assert.equal(response.status, 401, await response.text())
      }
    }
    assert.deepEqual(await databaseCounts(), before, 'Unauthorized creation wrote MySQL rows')
    assert.deepEqual(
      (await request(conversationsPath, null, apiKey)).data,
      conversations.data,
      'Unauthorized creation dispatched a native Runtime task'
    )
    assert.equal(modelRequests.length, dispatched, 'Unauthorized creation reached a model')
    evidence.auth = { rejected: 4, before, after: await databaseCounts() }
  }

  async function verifyHistoricalDefaultModel() {
    const name = `${TEAM}-legacy-empty-model`
    const bot = await request('/bots', { name, shell_name: 'Chat', agent_config: {} })
    const [unbound] = await cloud.queryDatabase(
      "SELECT JSON_TYPE(JSON_EXTRACT(json, '$.spec.modelRef')) AS modelRefType FROM kinds " +
        "WHERE id = %s AND user_id = %s AND kind = 'Bot'",
      [bot.id, user.id]
    )
    assert.ok(unbound, 'The unbound Bot was not persisted')
    assert.ok([null, 'NULL'].includes(unbound.modelRefType), 'The Bot acquired a default Model')
    const [models] = await cloud.queryDatabase(
      "SELECT COUNT(*) AS total FROM kinds WHERE kind = 'Model' AND name = %s AND user_id = %s",
      [`${name}-model`, user.id]
    )
    assert.equal(Number(models.total), 0, 'Bot creation created an empty private Model')
    await request('/teams', {
      name,
      bots: [{ bot_id: bot.id, role: 'worker' }],
      bind_mode: ['chat'],
      namespace: 'default',
      is_active: true,
      requires_workspace: false,
    })
    // Seed the legacy persisted shape after verifying that the current writer
    // can no longer produce it.
    const modelName = `${name}-model`
    const legacyModel = await cloud.executeDatabase(
      `INSERT INTO kinds (user_id, kind, namespace, name, json, is_active, created_at, updated_at)
       VALUES (%s, 'Model', 'default', %s, %s, 1, NOW(), NOW())`,
      [
        user.id,
        modelName,
        JSON.stringify({
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Model',
          metadata: { name: modelName, namespace: 'default' },
          spec: { isCustomConfig: true, modelConfig: {} },
        }),
      ]
    )
    assert.equal(legacyModel.affected, 1, 'The historical Model fixture was not persisted')
    await request(
      `/bots/${bot.id}`,
      { agent_config: { bind_model: modelName, bind_model_type: 'user' } },
      cloud.authToken,
      'PUT'
    )
    const before = await databaseCounts()
    const response = await fetch(`${cloud.backendUrl}/api/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: `default#${name}`, input: CHAT_PROMPT, stream: true }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    assert.equal(response.status, 400)
    assert.match((await response.json()).detail, /specify model_id/)
    assert.deepEqual(await databaseCounts(), before, 'An invalid default Model created a Task')
    evidence.historicalDefault = {
      rejected: response.status,
      explicitResponseId: await verifyChat(`default#${name}#desktop-e2e-cloud-chat`),
    }
  }

  async function verifyChat(model = `default#${TEAM}`) {
    const created = await request(
      '/v1/responses',
      { model, input: CHAT_PROMPT, background: true },
      apiKey
    )
    // The shared environment's package mode dispatches asynchronously.
    assert.equal(created.status, 'queued', JSON.stringify(created))
    assert.match(created.id, /^resp_\d+$/)
    const taskId = Number(created.id.slice(5))
    const tasks = await until(
      () =>
        cloud.queryDatabase(
          'SELECT id, user_id, kind, namespace, ' +
            "JSON_UNQUOTE(JSON_EXTRACT(json, '$.status.status')) AS status FROM tasks " +
            'WHERE id = %s AND user_id = %s AND namespace = %s',
          [taskId, user.id, 'default']
        ),
      rows => {
        assert.notEqual(rows[0]?.status, 'FAILED', JSON.stringify(rows))
        return rows.length === 1 && rows[0].status === 'COMPLETED'
      },
      'Chat Shell did not persist a completed Task'
    )
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].kind, 'Task')
    assert.equal(tasks[0].status, 'COMPLETED')
    const subtasks = await until(
      () =>
        cloud.queryDatabase(
          'SELECT id, user_id, role, status, prompt, result FROM subtasks ' +
            'WHERE task_id = %s AND user_id = %s ORDER BY id',
          [taskId, user.id]
        ),
      rows => rows.some(row => row.role === 'ASSISTANT' && row.status === 'COMPLETED'),
      'Chat Shell did not persist a completed assistant message'
    )
    assert.equal(subtasks.length, 2)
    assert.equal(subtasks[0].role, 'USER')
    assert.equal(subtasks[0].prompt, CHAT_PROMPT)
    assert.equal(subtasks[1].role, 'ASSISTANT')
    assert.equal(subtasks[1].status, 'COMPLETED')
    const result =
      typeof subtasks[1].result === 'string' ? JSON.parse(subtasks[1].result) : subtasks[1].result
    assert.equal(result.value, CHAT_RESULT)
    assert.ok(
      modelRequests.some(row => row.kind === 'chat'),
      'Chat Shell never called the model'
    )
    const retrieved = await request(`/v1/responses/${created.id}`, null, apiKey)
    assert.equal(retrieved.id, created.id)
    assert.equal(retrieved.status, 'completed')
    assert.equal(outputText(retrieved), CHAT_RESULT)
    evidence.chat = { response: retrieved, tasks, subtasks }
    return created.id
  }

  async function verifyStaticConnectorGuidance(previousResponseId) {
    const app = await request('/admin/connector-apps', {
      slug: CONNECTOR_SLUG,
      name: 'Responses guidance fixture',
      transport: 'http',
      mcp_url: cloud.backendUrl,
      tool_loading_mode: 'static',
      http_tools: [{ name: 'health', method: 'GET', path: '/api/health' }],
    })
    try {
      const created = await request(
        '/v1/responses',
        {
          model: `default#${TEAM}`,
          input: CONNECTOR_PROMPT,
          stream: false,
          background: true,
          previous_response_id: previousResponseId,
          tools: [{ type: 'wegent_chat_bot' }],
        },
        apiKey
      )
      assert.equal(created.status, 'queued', JSON.stringify(created))
      const result = await until(
        () => request(`/v1/responses/${created.id}`, null, apiKey),
        response => {
          assert.notEqual(response.status, 'failed', JSON.stringify(response))
          return response.status === 'completed' && outputText(response).endsWith(CONNECTOR_RESULT)
        },
        'Responses continuation with a static connector did not complete',
        1000
      )
      assert.equal(result.id, previousResponseId)
      const messages = await cloud.queryDatabase(
        "SELECT prompt FROM subtasks WHERE task_id = %s AND user_id = %s AND role = 'USER' ORDER BY id",
        [Number(result.id.slice(5)), user.id]
      )
      assert.deepEqual(
        messages.map(message => message.prompt),
        [CHAT_PROMPT, CONNECTOR_PROMPT],
        'The stored user history must contain only the submitted prompts'
      )
      const recorded = modelRequests.find(row => row.kind === 'connector-chat')
      assert.ok(recorded, 'Chat Shell did not send the connector turn to the model')
      assert.equal(
        recorded.guidanceInInstructions,
        true,
        'Connector guidance was not sent as instructions'
      )
      assert.equal(
        recorded.guidanceInUserMessages,
        false,
        'Connector guidance was sent as user content'
      )
      assert.deepEqual(
        recorded.userPrompts,
        [[CHAT_PROMPT], [CONNECTOR_PROMPT]],
        'The model did not receive the previous and current user prompts in order'
      )
      assert.equal(
        recorded.staticToolAvailable,
        true,
        'Static connector tool was not offered to the model'
      )
    } finally {
      const response = await fetch(`${cloud.backendUrl}/api/admin/connector-apps/${app.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      assert.equal(response.status, 204, 'Could not delete the connector fixture')
    }
  }

  async function verifyRuntime(deviceId, model) {
    const created = await request(
      '/v1/responses',
      {
        model,
        input: RUNTIME_PROMPT,
        execution: { type: 'wework', device_id: deviceId, title: 'Responses gateway E2E' },
      },
      apiKey
    )
    assert.equal(created.status, 'completed', JSON.stringify(created))
    assert.equal(outputText(created), RUNTIME_RESULT)
    const [actualDevice, taskId, messageId] = JSON.parse(
      Buffer.from(created.id.slice(5), 'base64url').toString('utf8')
    )
    assert.equal(actualDevice, deviceId)
    assert.ok(taskId && messageId)
    const runtime = await until(
      () => environment.runtimeTask(taskId),
      value => {
        assert.notEqual(value?.status, 'failed', JSON.stringify(value))
        return value?.status === 'done' && !value.running
      },
      'The real remote Runtime did not complete the API-created task'
    )
    assert.equal(runtime.taskId, taskId)
    const transcript = await request('/runtime-work/transcript', {
      deviceId,
      taskId,
      limit: 100,
      includeFullContent: true,
    })
    assert.ok(
      transcript.messages.some(
        message => message.clientUserMessageId === messageId && message.role === 'user'
      ),
      'The real Runtime did not persist the API user-message identity'
    )
    assert.ok(
      transcript.messages.some(
        message => message.role === 'assistant' && JSON.stringify(message).includes(RUNTIME_RESULT)
      ),
      'The real Runtime did not persist the model result'
    )
    assert.ok(
      modelRequests.some(row => row.kind === 'runtime'),
      'Native Codex never called the model'
    )
    // Native turns are read through their production conversation API. The
    // retained Rust Responses GET contract uses numeric Wegent task IDs.
    const conversation = await request(`/v1/conversations/${created.conversation.id}`, null, apiKey)
    assert.equal(conversation.id, created.conversation.id)
    const retrieved = conversation.latest_response
    assert.equal(retrieved.id, created.id)
    assert.equal(retrieved.status, 'completed')
    assert.equal(outputText(retrieved), RUNTIME_RESULT)
    assert.equal(retrieved.conversation.id, created.conversation.id)
    evidence.runtime = {
      response: retrieved,
      task: { taskId, status: runtime.status, running: runtime.running },
      messages: transcript.messages.map(({ id, clientUserMessageId, role, content }) => ({
        id,
        clientUserMessageId,
        role,
        content,
      })),
    }
  }

  async function verifyRouting(responseId) {
    const pythonPosts = log =>
      log
        .split('\n')
        .filter(
          line => line.includes('response: POST /api/v1/responses ') && line.includes(' 200 ')
        ).length
    const rustPosts = log =>
      log
        .split('\n')
        .filter(line => line.includes('[API] POST /api/v1/responses ') && line.includes(' 200 '))
        .length
    await until(
      async () => ({
        python: await readFile(environment.backendLogPath, 'utf8'),
        rust: await readFile(
          join(dirname(environment.backendLogPath), 'backend-rs-logs', 'api.log'),
          'utf8'
        ),
      }),
      logs =>
        pythonPosts(logs.python) === 0 &&
        rustPosts(logs.rust) === 2 &&
        logs.rust.includes(`[API] GET /api/v1/responses/${responseId} `),
      'The real Rust POST and GET ownership was not observed in process logs'
    )
    const python = await readFile(environment.backendLogPath, 'utf8')
    assert.ok(
      !python.includes(`request : GET /api/v1/responses/${responseId} `),
      'The follow-up GET fell back to Python'
    )
    evidence.routing = {
      successfulRustPosts: 2,
      successfulPythonPosts: 0,
      rustGet: responseId,
      pythonGet: false,
    }
  }

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(value) {
      cloud = value
      await request('/admin/setup-complete', {})
      user = await request('/users/me')
      apiKey = (await request('/api-keys', { name: 'responses-gateway-e2e' })).key
      const bot = await request('/bots', {
        name: TEAM,
        shell_name: 'Chat',
        agent_config: { bind_model: 'desktop-e2e-cloud-chat', bind_model_type: 'public' },
        system_prompt: 'Return the model response without using tools.',
        inherit_base_capabilities: false,
        namespace: 'default',
        is_active: true,
      })
      await request('/teams', {
        name: TEAM,
        bots: [{ bot_id: bot.id, role: 'worker' }],
        bind_mode: ['chat'],
        namespace: 'default',
        is_active: true,
        requires_workspace: false,
      })
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(req, response, url) {
      if (
        req.method !== 'POST' ||
        !['/v1/chat/completions', '/v1/responses', '/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(req)
      const input = JSON.stringify(body)
      const chatEndpoint = url.pathname.endsWith('/chat/completions')
      const connectorChat = chatEndpoint && input.includes(CONNECTOR_PROMPT)
      const chat = chatEndpoint && (connectorChat || input.includes(CHAT_PROMPT))
      const runtime = !chat && input.includes(RUNTIME_PROMPT)
      if (!chat && !runtime) return false
      const id = `responses-gateway-model-${modelRequests.length}`
      const chatResult = connectorChat ? CONNECTOR_RESULT : CHAT_RESULT
      const recorded = { kind: chat ? 'chat' : 'runtime', path: url.pathname, model: body.model }
      if (connectorChat) {
        recorded.kind = 'connector-chat'
        recorded.guidanceInInstructions = body.messages.some(
          message =>
            ['system', 'developer'].includes(message.role) &&
            JSON.stringify(message.content).includes(CONNECTOR_GUIDANCE)
        )
        const userMessages = body.messages.filter(message => message.role === 'user')
        recorded.userPrompts = userMessages.map(({ content }) =>
          typeof content === 'string'
            ? [content]
            : content
                .filter(part => part.type === 'text' && !CURRENT_TIME_REMINDER.test(part.text))
                .map(part => part.text)
        )
        recorded.guidanceInUserMessages = userMessages.some(({ content }) =>
          JSON.stringify(content).includes(CONNECTOR_GUIDANCE)
        )
        recorded.staticToolAvailable = body.tools?.some(tool =>
          tool.function?.name?.endsWith(`${CONNECTOR_SLUG}__health`)
        )
      }
      modelRequests.push(recorded)
      if (chat && !body.stream) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: chatResult },
                finish_reason: 'stop',
              },
            ],
          })
        )
        return true
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (chat) {
        const chunk = (delta, finishReason = null) =>
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`
        response.end(
          chunk({ role: 'assistant', content: chatResult }) + chunk({}, 'stop') + 'data: [DONE]\n\n'
        )
      } else {
        response.end(
          createSse([responseCreated(id), assistantMessage(RUNTIME_RESULT), responseCompleted(id)])
        )
      }
      return true
    },
    async verify() {
      const started = Date.now()
      evidence.environment = {
        processId: process.pid,
        backendUrl: environment.backendUrl,
        backendLogPath: environment.backendLogPath,
        runtimeLogPath: environment.remoteExecutorLogPath,
      }
      try {
        const device = await environment.device(CLOUD_DEVICE_ID)
        assert.equal(device.status, 'online', 'The real remote Runtime must be connected')
        const models = await request('/v1/models?execution=wework', null, apiKey)
        const model = models.data.find(candidate => candidate.name === CLOUD_PUBLIC_MODEL_NAME)
        assert.ok(model, 'The real API model catalog did not expose the native model fixture')
        await verifyRejectedCreates(device.device_id, model.id)
        await verifyHistoricalDefaultModel()
        const responseId = await verifyChat()
        await verifyRuntime(device.device_id, model.id)
        await verifyRouting(responseId)
        await verifyStaticConnectorGuidance(responseId)
      } finally {
        evidence.durationMs = Date.now() - started
        evidence.modelRequests = modelRequests
        await writeFile(
          join(resultDir, 'responses-api-gateway.json'),
          JSON.stringify(evidence, null, 2)
        )
      }
    },
  }
}

// Run the same independent checkpoint inside an already bootstrapped Cloud
// lifecycle. Each invocation creates its own data; only model handling is scoped.
export async function verifyResponsesApiGateway(control, environment, options) {
  const scenario = createDesktopScenario(options)
  const previous = control.desktopScenario
  const started = Date.now()
  console.log(`[desktop-e2e] START responses-api-gateway (shared Cloud: ${options.checkpoint})`)
  try {
    control.setDesktopScenario({
      ...previous,
      async handleHttp(request, response, url) {
        return (
          (await scenario.handleHttp(request, response, url)) ||
          (await previous?.handleHttp?.(request, response, url)) ||
          false
        )
      },
    })
    await scenario.prepareCloud(environment)
    scenario.setCloudEnvironment(environment)
    await scenario.verify()
    console.log(
      `[desktop-e2e] PASS responses-api-gateway: duration=${Date.now() - started}ms, assertion-errors=none, shared-cloud=${options.checkpoint}, evidence=${options.resultDir}`
    )
  } finally {
    control.setDesktopScenario(previous)
  }
}
