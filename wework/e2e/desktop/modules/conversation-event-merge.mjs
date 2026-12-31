// GitHub protocol integration. Only GitHub responses and model inference are simulated.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createMergeProtocol } from './github-merge-protocol.mjs'
import { findEventFact, PREEXISTING_CHECKS_TOPIC } from './conversation-event-model.mjs'
import { readConversationEventReceipt, readMergeReceipts } from './conversation-event-receipt.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { DEFAULT_MODEL_ID, MODEL_PROVIDER_ID } from './shared.mjs'
import { waitForValue } from './wait.mjs'

const providerId = '@wegent/dsh-connection-git/github'
const initial = { head: 'a'.repeat(40), checkId: 'check-one', state: 'FAILURE' }
const key = (task, round) => `${task.id}_${round}`

export async function createMergeStory(options, marker) {
  const { executorHome, workspacePath, uiTimeoutMs, modelResponseTimeoutMs, rpc } = options
  const github = await createMergeProtocol(options)
  const tasks = ['first', 'second'].map(name => ({
    id: `${marker}_${name}`,
    deliveries: [],
    requests: 0,
  }))
  let source

  function respond(body) {
    const input = body.input.findLast(
      item => item.role === 'user' && modelRequestTexts({ input: [item] }).includes(marker)
    )
    assert.ok(input, 'Expected a merge wait user message')
    const text = modelRequestTexts({ input: [input] })
    const task = tasks.find(candidate => text.includes(candidate.id))
    assert.ok(task, 'Expected a merge wait conversation')
    task.requests++
    const round = task.deliveries.length
    const callId = key(task, round)
    if (round)
      assert.ok(text.includes(key(task, round - 1) + '_wake'), 'Unexpected merge wait continuation')
    const delivery = round ? JSON.parse(text.slice(text.indexOf('\n{') + 1)) : null
    const event = delivery?.events[0]
    if (delivery) {
      assert.equal(delivery.eventKeys.length, 1)
      assert.equal(delivery.events.length, 1)
      assert.equal(event.topicId, PREEXISTING_CHECKS_TOPIC)
    }
    const payload = event?.external.payload
    const conflict = payload?.mergeable === 'CONFLICTING'
    if (!conflict && !requestContainsToolOutput(body, callId)) {
      return mcpToolRequestEvents(body, {
        toolName: 'invoke_capability',
        directToolName: 'mcp__wework_control__invoke_capability',
        argumentsValue: {
          name: 'subscribe_connection_events',
          arguments: {
            subscription_key: callId,
            source,
            git_wait: 'merge',
            wait_for_event: true,
            continuation: callId + '_wake',
            ...(payload?.statusCheckRollup?.state === 'SUCCESS'
              ? { settled_ci_sha: payload.headRefOid }
              : {}),
          },
        },
        searchCallId: callId + '_search',
        toolCallId: callId,
      }).events
    }
    if (!conflict) {
      const output = readMcpToolOutput(body, callId)
      const wait = findEventFact(output, value => value.subscription)?.subscription
      assert.equal(wait?.subscription_key, callId, output)
      assert.equal(wait.status, 'armed')
      assert.equal(wait.wait_for_event, true)
    }
    task.deliveries.push(event?.external)
    return [assistantMessage(conflict ? 'Conflict detected.' : 'Waiting for PR changes.')]
  }

  async function verify(control) {
    const call = (method, params) => rpc(control, method, params)
    github.setStatus(initial)
    const resources = await call('runtime.connections.resources', {
      providerId,
      kind: 'repository',
      query: github.query,
    })
    source = resources.items.find(
      item => item.providerId === providerId && item.name === 'org/repo'
    )
    assert.ok(source, 'GitHub must discover the selected repository')
    const receipt = (task, round) =>
      readConversationEventReceipt(executorHome, task.id, key(task, round))
    const rows = task => readMergeReceipts(executorHome, task.id)
    const address = task => ({
      taskId: task.id,
      subscriptionKey: key(task, task.deliveries.length - 1),
    })
    const refresh = task => call('runtime.connections.observations.refresh', address(task))

    async function delivered(task, round, expected) {
      const conflict = expected.conflict
      const current = await waitForValue(
        async () => {
          if (task.deliveries.length <= round) return { turns: task.deliveries.length }
          const { task: runtime } = await call('runtime.tasks.get', { taskId: task.id })
          return {
            running: runtime.running,
            status: runtime.status,
            threadId: runtime.threadId,
            turns: task.deliveries.length,
            previous: receipt(task, round - 1),
            next: receipt(task, round),
          }
        },
        value =>
          value.turns >= round + 1 &&
          !value.running &&
          value.status === 'done' &&
          value.previous?.status === 'delivered' &&
          (conflict || value.next?.status === 'armed'),
        `Expected ${task.id} delivery ${round} for ${JSON.stringify(expected)}`,
        modelResponseTimeoutMs
      )
      assert.equal(current.turns, round + 1)
      assert.ok(current.previous.operationId)
      assert.equal(current.threadId, current.previous.sessionId)
      if (!conflict) assert.equal(current.threadId, current.next.sessionId)
      const { eventType, payload } = task.deliveries[round]
      if (expected.review) {
        assert.equal(eventType, 'tracked.review_feedback')
        assert.equal(payload.body, 'Please check this change.')
        return
      }
      assert.equal(eventType, 'tracked.status')
      assert.equal(payload.headRefOid, expected.head)
      assert.equal(payload.statusCheckRollup.state, expected.state)
      if (conflict) assert.equal(payload.mergeable, 'CONFLICTING')
      else if (expected.state === 'FAILURE') {
        assert.match(payload.ciFailureIdentity, /^[0-9a-f]{64}$/)
        assert.equal(rows(task).failure?.digest, payload.ciFailureIdentity)
      } else assert.equal(rows(task).failure, undefined)
      return payload.ciFailureIdentity
    }

    async function start(task) {
      const prompt = task.id + ' Watch the selected pull request.'
      const created = await call('runtime.tasks.create', {
        taskId: task.id,
        workspacePath,
        runtime: 'codex',
        message: prompt,
        modelSelection: {
          modelName: DEFAULT_MODEL_ID,
          modelType: 'runtime',
          options: { codexProviderId: MODEL_PROVIDER_ID, codexProviderType: 'custom' },
        },
        executionRequest: {
          task_id: task.id,
          subtask_id: task.id + '-initial',
          user_id: 9001,
          prompt,
          new_session: true,
          bot: [{ shell_type: 'Codex' }],
          model_config: { model_id: DEFAULT_MODEL_ID, model_provider: MODEL_PROVIDER_ID },
        },
      })
      assert.equal(created.accepted, true)
    }

    const [first, second] = tasks
    await start(first)
    const digest = await delivered(first, 1, initial)
    const baseline = first.requests
    await start(second)
    // The shared collector keeps its existing deadline. Only a sample taken after
    // the second activation can wake it. Refresh through the still-armed first wait.
    await waitForValue(
      async () => {
        if (!second.deliveries.length) return null
        const { task } = await call('runtime.tasks.get', { taskId: second.id })
        return { running: task.running, status: task.status }
      },
      task => task && !task.running && task.status === 'done',
      'Second conversation must finish subscribing to the shared PR',
      modelResponseTimeoutMs
    )
    const shared = receipt(first, 1).observationId
    assert.ok(shared)
    assert.equal(receipt(second, 0).observationId, shared)
    const sample = await refresh(first)
    assert.equal(sample.subscription.error_code, null)
    assert.equal(sample.subscription.status, 'armed')
    assert.equal(sample.subscription.resource_states[0].data.ciFailureIdentity, digest)
    assert.equal(await delivered(second, 1, initial), digest)
    assert.notEqual(receipt(first, 1).sessionId, receipt(second, 1).sessionId)
    for (const task of tasks) {
      const before = task.requests
      const cursor = receipt(task, 1).afterSequence
      const { subscription } = await refresh(task)
      assert.equal(subscription.error_code, null)
      assert.equal(subscription.resource_states[0].data.ciFailureIdentity, digest)
      const sampled = await waitForValue(
        () => receipt(task, 1),
        value => value?.afterSequence > cursor,
        'Renewed wait must consume the repeated failure',
        uiTimeoutMs
      )
      assert.equal(sampled.status, 'armed')
      assert.equal(task.requests, before)
      assert.equal(rows(task).waits, 1)
      assert.equal(rows(task).failure.active, 1)
    }
    const startCancel = Date.now()
    await call('runtime.connections.subscriptions.cancel', address(second))
    const endCancel = Date.now()
    assert.equal(receipt(second, 1).status, 'cancelled')
    const idle = rows(second)
    assert.equal(idle.waits, 0)
    assert.equal(idle.failure.active, 0)
    const releasedAt = idle.failure.expires - 7 * 86400000
    assert.ok(
      releasedAt >= startCancel && releasedAt <= endCancel,
      'Idle receipt must expire seven days from cancellation'
    )
    assert.equal((await call('runtime.tasks.archive', { taskId: second.id })).accepted, true)
    assert.deepEqual(rows(second), idle)
    assert.equal(
      (await call('runtime.archived_conversations.delete', { taskId: second.id })).deleted,
      true
    )
    await waitForValue(
      () => rows(second),
      value => !value.failure && value.waits === 0,
      'Deleted conversation retained a merge receipt',
      uiTimeoutMs
    )
    assert.equal(rows(first).failure.active, 1)
    assert.equal(first.requests, baseline)

    // A background collection can deliver a one-shot wait as soon as the PR changes.
    // Refresh the shared source through a lease that survives those deliveries.
    const lease = { consumerKey: marker, generation: randomUUID(), source }
    const observe = operation => call(`runtime.connections.observers.${operation}`, lease)
    async function change(expected) {
      const round = first.deliveries.length
      assert.equal(receipt(first, round - 1).status, 'armed')
      if (expected.review) github.addReview()
      else github.setStatus(expected)
      const { observation } = await observe('refresh')
      assert.equal(observation.id, shared)
      assert.equal(observation.errorCode, null)
      return delivered(first, round, expected)
    }
    let failure
    try {
      const started = await observe('start')
      assert.equal(started.observation.id, shared)
      const changed = { ...initial, checkId: 'check-two' }
      const next = { ...changed, head: 'b'.repeat(40) }
      const checkDigest = await change(changed)
      assert.notEqual(checkDigest, digest)
      const headDigest = await change(next)
      assert.notEqual(headDigest, checkDigest)
      await change({ review: true })
      await change({ ...next, state: 'PENDING' })
      assert.equal(await change(next), headDigest)
      await change({ ...next, state: 'SUCCESS' })
      assert.equal(await change(next), headDigest)
      await change({ ...next, conflict: true })
      return tasks.map(task => task.deliveries.length - 1)
    } catch (error) {
      failure = error
      throw error
    } finally {
      await observe('stop').catch(error => {
        if (failure) throw new AggregateError([failure, error], 'PR observation and cleanup failed')
        throw error
      })
    }
  }

  return { prepareApp: github.prepareApp, cleanup: github.cleanup, respond, verify }
}
