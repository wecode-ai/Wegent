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
import { waitForValue, withTimeout } from '../modules/wait.mjs'
import { createDesktopScenario as createIssues } from './collaboration-personal-issues.scenario.mjs'

const agents = '/api/v1/collaboration-agents'
const endpoint = agents + '/a2a'
const modelPath = '/a2a-model/responses'

// Only the model is scripted. Each peer must receive just its own exchange.
// Block peer replies until all their requests arrive to prove parallel delivery.
function reviewModel(names) {
  const history = new Map()
  const arrivals = new Set()
  let ready
  let planned = false
  let round = 0
  const question = index => 'check-' + index + '-' + round
  const answer = index => 'checked-' + index + '-' + round
  const replies = () => names.map((name, index) => ({ name, answer: answer(index) }))
  return {
    replies,
    async decide(turn) {
      const name = turn.recipient.name
      const index = names.indexOf(name)
      assert.ok(round < 2, 'Replaying a receipt must not call the model again')
      assert.deepEqual(turn.history, history.get(name) ?? [])
      if (index >= 0) {
        assert.equal(turn.message, question(index))
        assert.deepEqual(turn.peers, [])
        assert.ok(planned && !arrivals.has(name))
        arrivals.add(name)
        if (arrivals.size === names.length) ready.resolve()
        await withTimeout(ready.promise, 5000, 'All designated reviewers must run concurrently')
        history.set(name, [{ question: turn.message, answer: answer(index) }])
        return { answer: answer(index) }
      }
      assert.equal(turn.message, 'review-' + round)
      if (!turn.finalize) {
        assert.equal(planned, false)
        assert.deepEqual(
          turn.peers.map(item => item.name),
          names
        )
        planned = true
        ready = Promise.withResolvers()
        return { calls: names.map((_, index) => ({ index, message: question(index) })) }
      }
      assert.deepEqual(turn.replies, replies())
      const result = 'verified-' + round
      history.set(name, [{ question: turn.message, answer: result }])
      arrivals.clear()
      planned = false
      round++
      return { answer: result }
    },
    verify() {
      assert.equal(round, 2)
      assert.equal(planned, false)
    },
  }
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

async function publishAgent(request, name, description) {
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
      system_prompt: description,
    },
    201
  )
  const team = await request(
    '/api/teams',
    'POST',
    {
      name,
      namespace: 'default',
      description,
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

async function verifyReview(rpc, route, lead, names, useModel) {
  const model = reviewModel(names)
  useModel(model)
  const send = (round, contextId, data = route) => ({
    message: {
      messageId: randomUUID(),
      contextId,
      role: 'ROLE_USER',
      parts: [{ text: 'review-' + round }, { data }],
    },
  })
  let context
  let previous
  for (const round of [0, 1]) {
    const params = send(round, context)
    const expected = model.replies()
    const accepted = await rpc('SendMessage', params)
    assert.ok(accepted.id && accepted.contextId)
    assert.notEqual(accepted.id, previous)
    previous = accepted.id
    if (context) assert.equal(accepted.contextId, context)
    context = accepted.contextId
    const receipt = await waitForReceipt(rpc, accepted, round)
    assert.equal(receipt.status.state, 'TASK_STATE_COMPLETED')
    assert.deepEqual(receipt.artifacts[0].parts[0].data.results, [
      {
        ...route.targets[0],
        name: lead.name,
        answer: 'verified-' + round,
        delegations: expected.map((reply, index) => ({ ...route.peers[index], ...reply })),
      },
    ])
    if (!round) {
      assert.deepEqual(await rpc('SendMessage', params), receipt)
      if (route.requireAllPeers) {
        await rpc('SendMessage', send(1, context, { ...route, requireAllPeers: false }), 404)
      }
    }
  }
  model.verify()
  return send(2, context)
}

async function verifyDelivery(cloud, reviewer, deviceId, { group, participant }, useModel) {
  const { request, rpc } = client(cloud)
  const lead = await publishAgent(request, 'a2a-lead-' + process.pid, 'Coordinate reviews')
  const tester = await publishAgent(request, 'a2a-qa-' + process.pid, 'Review test coverage')
  assert.ok(deviceId)
  const { items, ownedGroups } = await request(endpoint + '/cards')
  const owned = ownedGroups.items.find(item => item.name === group.name)
  assert.ok(owned, 'The initial directory must include owned groups alongside agents')
  assert.deepEqual(Object.keys(owned).sort(), ['groupId', 'name'])
  const members = await request(endpoint + '/cards?groupId=' + owned.groupId)
  assert.ok(members.items.some(item => item.userId === String(participant.id)))
  const target = name => {
    const card = items.find(item => item.name === name)
    assert.ok(card?.instanceId, 'Missing authorized A2A card for ' + name)
    return { kind: card.kind, teamId: card.teamId, instanceId: card.instanceId }
  }
  const route = { deviceId, targets: [target(lead.name)], peers: [target(reviewer)] }
  const retired = await verifyReview(rpc, route, lead, [reviewer], useModel)
  const joint = { ...route, peers: [...route.peers, target(tester.name)], requireAllPeers: true }
  await verifyReview(rpc, joint, lead, [reviewer, tester.name], useModel)
  let attempts = 0
  useModel({
    decide(turn) {
      attempts++
      assert.equal(turn.recipient.name, lead.name)
      return { calls: [{ index: 0, message: 'Incomplete review' }] }
    },
  })
  const incomplete = await rpc('SendMessage', {
    message: {
      messageId: randomUUID(),
      role: 'ROLE_USER',
      parts: [{ text: 'Joint review' }, { data: joint }],
    },
  })
  const failed = await waitForReceipt(rpc, incomplete, 'incomplete plan')
  assert.equal(failed.status.state, 'TASK_STATE_FAILED')
  assert.equal(failed.artifacts, undefined)
  assert.equal(attempts, 1, 'Incomplete plans must not contact anyone')
  await tester.disable()
  await lead.disable()
  await rpc('SendMessage', retired, 404)
}

// Reuse the connected desktop, its device consent and the shared reviewer published
// by the Issue story. Restore the original catalog before continuing its UI checks.
export function createDesktopScenario(options) {
  const reviewer = 'review-with-model-' + process.pid
  let model
  let verified = false
  const existing = createIssues({
    ...options,
    async verifyPublishedAgent(control, cloud, device, directory) {
      const original = await control.command('getNativeModelFixtureConfigs', 'body')
      try {
        await registerModel(control, cloud, options.uiTimeoutMs)
        await verifyDelivery(cloud, reviewer, device.execution_target_id, directory, value => {
          model = value
        })
        verified = true
        console.log(
          '[desktop-e2e] A2A directory, parallel review, continuation, replay and retirement passed'
        )
      } finally {
        await setModels(control, original, options.uiTimeoutMs)
      }
    },
  })
  return {
    ...existing,
    async verify(control) {
      await existing.verify(control)
      assert.ok(verified, 'The Issue story must exercise the published A2A agents')
    },
    async handleHttp(req, res, url) {
      if (req.method !== 'POST' || url.pathname !== modelPath) return false
      const body = await readRequestBody(req)
      assert.equal(body.model, 'a2a-review')
      assert.deepEqual(body.tools, [])
      const turn = JSON.parse(body.input[0].content)
      const reply = await model.decide(turn)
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
  }
}
