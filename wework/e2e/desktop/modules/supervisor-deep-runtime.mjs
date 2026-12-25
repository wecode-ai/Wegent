import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { requestExecutor } from './executor-rpc.mjs'
import { programmaticSelection } from './model-tool-catalog.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import { responseCompleted, responseCreated } from './response-protocol.mjs'
import { waitForValue, withTimeout } from './wait.mjs'

// The existing CI variants exercise one real CLI each against the scenario's model server.
export function createDeepSupervisorReview({
  workspacePath,
  useCodex,
  sse,
  writeText,
  writeToolCall,
}) {
  const runtime = useCodex ? 'codex' : 'claude_code'
  const marker = 'review-' + randomUUID()
  const cancelled = 'cancel-' + randomUUID()
  const callId = 'read-' + randomUUID()
  const path = marker + '.txt'
  const proof = randomUUID()
  const correction = 'correction-' + randomUUID()
  const ack = 'received-' + randomUUID()
  const dispatched = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let deliveries = 0
  const blocked = Promise.withResolvers()
  const release = Promise.withResolvers()
  let readRequested = false
  let readConfirmed = false

  async function handleModel(body, response, input) {
    if (input.includes(correction)) {
      deliveries++
      dispatched.resolve()
      await resume.promise
      if (!response.destroyed) writeText(response, ack, ack)
      return true
    }
    if (input.includes(cancelled)) {
      blocked.resolve()
      await release.promise
      if (!response.destroyed)
        writeText(response, cancelled, JSON.stringify({ correction: cancelled, rationale: null }))
      return true
    }
    if (!input.includes(marker) && !input.includes(callId)) return false
    if (readRequested) {
      assert.ok(input.includes(proof), runtime + ' did not return the MCP file content')
      readConfirmed = true
      writeText(response, marker, JSON.stringify({ correction, rationale: proof }))
      return true
    }
    // The nonce cannot enter the initial prompt via the workspace diff.
    await writeFile(join(workspacePath, path), proof, { flag: 'wx' })
    readRequested = true
    const name = 'wework_review_readonly__read_file'
    if (useCodex) {
      const selection = programmaticSelection(body, name, { path })
      sse(response, [
        responseCreated(callId),
        ...selectedToolCall(callId, selection),
        responseCompleted(callId),
      ])
    } else {
      const tool = body.tools.find(tool => tool.name === 'mcp__' + name)
      assert.ok(tool, 'Claude Code must expose the isolated review MCP reader')
      writeToolCall(response, marker + '-tool', callId, tool.name, { path })
    }
    return true
  }

  async function verify(control, taskId, modelConfig, timeoutMs) {
    const rpc = (action, params = {}) =>
      requestExecutor(
        control,
        'runtime.tasks.supervisor.' + action,
        { taskId, ...params },
        timeoutMs
      )
    if (useCodex) {
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, timeoutMs)
      const model = catalog.models.find(item => item.runtime === runtime && item.is_default)
      assert.ok(model, 'The paired scenario requires the configured Codex provider')
      modelConfig = {
        model_id: model.local_model_id,
        model_provider: model.provider,
        wework_model_kind: 'codex-provider',
        runtime_config: { codex: { use_user_config: true, configured: true } },
      }
    }
    const start = async instructions => {
      const { supervisor } = await rpc('set', {
        instructions,
        mode: 'suggest',
        triggerMode: 'manual',
        reviewMode: 'deep',
        reviewTargets: { includeUntracked: true },
        dataEgressAcknowledged: true,
        modelSelection: {
          modelName: runtime + ':' + modelConfig.model_id,
          modelType: 'runtime',
          options: { runnerModelRuntime: runtime },
        },
        modelConfig,
      })
      assert.equal(supervisor.triggerMode, 'manual')
      assert.equal(supervisor.reviewMode, 'deep')
      assert.equal((await rpc('run_now')).accepted, true)
    }
    try {
      await start(cancelled)
      await withTimeout(blocked.promise, timeoutMs, runtime + ' review never reached the model')
      assert.equal((await rpc('get')).supervisor.status, 'checking')
      assert.equal((await rpc('clear')).supervisor, null)
      release.resolve()
      await start(marker)
      const { supervisor } = await waitForValue(
        () => rpc('get'),
        result =>
          Boolean(result.supervisor?.lastError) || result.supervisor?.suggestions?.length > 0,
        runtime + ' did not publish the Deep review',
        timeoutMs
      )
      assert.ok(!supervisor.lastError, supervisor.lastError)
      assert.ok(readConfirmed)
      assert.deepEqual(
        supervisor.suggestions.map(item => [item.message, item.rationale, item.status]),
        [[correction, proof, 'pending']]
      )
      await control.command('waitFor', '[data-testid="task-supervisor-suggestion"]', {
        visible: true,
        text: correction,
        timeoutMs,
      })
      const suggestionId = supervisor.suggestions[0].id
      await control.command('click', '[data-testid="task-supervisor-accept-suggestion"]')
      await withTimeout(
        dispatched.promise,
        timeoutMs,
        'Accepted suggestion did not reach the task model'
      )
      const accept = {
        suggestionId,
        status: 'accepted',
        send: true,
        clientUserMessageId: 'supervisor-accept-' + suggestionId,
      }
      const [replay] = await Promise.all([
        rpc('resolve', accept),
        assert.rejects(
          rpc('resolve', { suggestionId, status: 'dismissed' }),
          error => error.rpcCode === 'invalid_state'
        ),
      ])
      assert.equal(replay.replayed, true)
      assert.equal(replay.sendReceipt.accepted, true)
      resume.resolve()
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        visible: true,
        text: ack,
        timeoutMs,
      })
      const settled = await rpc('resolve', accept)
      assert.deepEqual(settled.sendReceipt, replay.sendReceipt)
      assert.equal(
        settled.supervisor.suggestions.find(item => item.id === suggestionId)?.status,
        'accepted'
      )
      assert.equal(deliveries, 1)
    } finally {
      resume.resolve()
      release.resolve()
      try {
        await rpc('clear')
      } finally {
        if (readRequested) await rm(join(workspacePath, path), { force: true })
      }
    }
  }
  return { handleModel, verify }
}
