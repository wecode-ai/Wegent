import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { createDesktopScenario as createIssues } from './collaboration-personal-issues.scenario.mjs'

const agents = '/api/v1/collaboration-agents'
const endpoint = agents + '/a2a'
const modelPath = '/a2a-model/responses'

// Only the model is scripted. Each recipient must receive its own previous exchange.
function decision(turn, reviewer, rounds) {
  const peer = turn.recipient.name === reviewer
  const stage = peer ? 'review' : turn.finalize ? 'final' : 'plan'
  const round = rounds[stage]++
  assert.ok(round < 2, 'A repeated message must not run the model again')
  const prefix = peer ? 'check' : 'review'
  assert.equal(turn.message, prefix + '-' + round)
  assert.deepEqual(
    turn.history,
    round ? [{ question: prefix + '-0', answer: peer ? 'checked-0' : 'verified-0' }] : []
  )
  if (peer) {
    assert.deepEqual(turn.peers, [])
    return { answer: 'checked-' + round }
  }
  if (!turn.finalize) {
    assert.deepEqual(
      turn.peers.map(item => item.name),
      [reviewer]
    )
    return { calls: [{ index: 0, message: 'check-' + round }] }
  }
  assert.deepEqual(turn.replies, [{ name: reviewer, answer: 'checked-' + round }])
  return { answer: 'verified-' + round }
}

async function setModels(control, value, timeoutMs) {
  await control.command('setNativeModelFixtureConfigs', 'body', { value })
  await control.command('dispatchLocalModelSettingsChanged', 'body')
  await control.command('ensureLocalModelCatalogReady', 'body', { timeoutMs })
}

async function registerModel(control, cloud, timeoutMs) {
  const id = 'a2a-review'
  const config = {
    id,
    modelId: id,
    displayName: 'A2A review',
    baseUrl: cloud.modelServerUrl,
    requestPath: modelPath,
    apiFormat: 'openai-responses',
    apiKey: 'isolated-model-fixture',
    enabled: true,
    catalogReady: true,
    updatedAt: new Date().toISOString(),
  }
  await setModels(control, JSON.stringify([config]), timeoutMs)
  const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, timeoutMs)
  assert.ok(
    catalog.models.some(model => model.model_id === 'local-model:' + id),
    'A2A review must be registered in the connected Executor catalog'
  )
}

function client(cloud) {
  const request = async (path, method = 'GET', data, expected = 200) => {
    const response = await fetch(cloud.backendUrl + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + cloud.authToken,
        'Content-Type': 'application/json',
        'A2A-Version': '1.0',
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, expected, method + ' ' + path)
    return response.json()
  }
  const rpc = async (method, params, expected = 200) => {
    const id = randomUUID()
    const result = await request(endpoint, 'POST', { jsonrpc: '2.0', id, method, params }, expected)
    if (expected !== 200) return
    assert.equal(result.id, id)
    assert.equal(result.jsonrpc, '2.0')
    return result.result.task
  }
  return { request, rpc }
}

async function publishLead(request) {
  const name = 'a2a-lead-' + process.pid
  const bot = await request(
    '/api/bots',
    'POST',
    {
      name,
      namespace: 'default',
      shell_name: 'Codex',
      execution_policy: { mode: 'user_select' },
      model_policy: { mode: 'user_select' },
      agent_config: {},
      system_prompt: 'Coordinate a review.',
    },
    201
  )
  const team = await request(
    '/api/teams',
    'POST',
    {
      name,
      namespace: 'default',
      description: 'Coordinate reviews',
      workflow: { mode: 'solo', leader_bot_id: bot.id },
      bots: [{ bot_id: bot.id, role: 'leader', bot_prompt: '' }],
      bind_mode: ['task'],
      requires_workspace: false,
      is_active: true,
    },
    201
  )
  const path = agents + '/' + team.id + '/instance'
  const instance = await request(path, 'PATCH', { instance_id: null, enabled: true })
  assert.ok(instance.instance_id)
  return {
    name,
    disable: () => request(path, 'PATCH', { instance_id: instance.instance_id, enabled: false }),
  }
}

function waitForReceipt(rpc, accepted, round) {
  const pending = task => ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(task.status.state)
  // SendMessage already reports the first pending state. Poll on the next
  // interval, still requiring a terminal GetTask response on every round.
  let useInitial = pending(accepted)
  return waitForValue(
    () => {
      if (!useInitial) return rpc('GetTask', { id: accepted.id })
      useInitial = false
      return accepted
    },
    task => !pending(task),
    'A2A review round ' + round + ' must deliver a terminal receipt',
    10000
  )
}

async function verifyDelivery(cloud, reviewer, deviceId) {
  const { request, rpc } = client(cloud)
  const lead = await publishLead(request)
  assert.ok(deviceId)
  const { items } = await request(endpoint + '/cards')
  const target = name => {
    const card = items.find(item => item.name === name)
    assert.ok(card?.instanceId, 'Missing authorized A2A card for ' + name)
    return { kind: card.kind, teamId: card.teamId, instanceId: card.instanceId }
  }
  const route = { deviceId, targets: [target(lead.name)], peers: [target(reviewer)] }
  const send = (round, contextId) => ({
    message: {
      messageId: randomUUID(),
      contextId,
      role: 'ROLE_USER',
      parts: [{ text: 'review-' + round }, { data: route }],
    },
  })
  let context
  for (const round of [0, 1]) {
    const params = send(round, context)
    const accepted = await rpc('SendMessage', params)
    assert.ok(accepted.id && accepted.contextId)
    if (context) assert.equal(accepted.contextId, context)
    context = accepted.contextId
    const receipt = await waitForReceipt(rpc, accepted, round)
    assert.equal(receipt.status.state, 'TASK_STATE_COMPLETED')
    const results = receipt.artifacts[0].parts[0].data.results
    assert.deepEqual(results, [
      {
        ...route.targets[0],
        name: lead.name,
        answer: 'verified-' + round,
        delegations: [{ ...route.peers[0], name: reviewer, answer: 'checked-' + round }],
      },
    ])
    if (!round) assert.deepEqual(await rpc('SendMessage', params), receipt)
  }
  await lead.disable()
  await rpc('SendMessage', send(2, context), 404)
}

// Reuse the connected desktop, its device consent and the shared reviewer published
// by the Issue story. Restore the original catalog before continuing its UI checks.
export function createDesktopScenario(options) {
  const reviewer = 'review-with-model-' + process.pid
  const rounds = { plan: 0, review: 0, final: 0 }
  const existing = createIssues({
    ...options,
    async verifyPublishedAgent(control, cloud, device) {
      const original = await control.command('getNativeModelFixtureConfigs', 'body')
      try {
        await registerModel(control, cloud, options.uiTimeoutMs)
        await verifyDelivery(cloud, reviewer, device.execution_target_id)
        console.log('[desktop-e2e] A2A delegation, continuation, replay and retirement passed')
      } finally {
        await setModels(control, original, options.uiTimeoutMs)
      }
    },
  })
  return {
    ...existing,
    async handleHttp(req, res, url) {
      if (req.method !== 'POST' || url.pathname !== modelPath) return false
      const body = await readRequestBody(req)
      assert.equal(body.model, 'a2a-review')
      assert.deepEqual(body.tools, [])
      const turn = JSON.parse(body.input[0].content)
      const reply = decision(turn, reviewer, rounds)
      const id = randomUUID()
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(
        createSse([
          responseCreated(id),
          assistantMessage(JSON.stringify(reply)),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      await existing.verify(control)
      assert.deepEqual(rounds, { plan: 2, review: 2, final: 2 })
    },
  }
}
