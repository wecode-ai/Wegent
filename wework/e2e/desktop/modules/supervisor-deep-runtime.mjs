import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { requestExecutor } from './executor-rpc.mjs'
import { programmaticInput } from './model-tool-catalog.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import { wireDeclarations } from './model-wire-contract.mjs'
import {
  responseCompleted,
  responseCreated,
  selectProgrammaticExec,
  toolOutputText,
} from './response-protocol.mjs'
import { LOCAL_VISION_SIDECAR_CASE, MODEL_REQUEST_TIMEOUT_MS } from './shared.mjs'
import { waitForValue, withTimeout } from './wait.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

const REVIEW_TOOLS = ['list_files', 'read_diff', 'read_file', 'search_code'].map(
  name => 'wework_review_readonly__' + name
)
const CODE_MODE_PROTOCOL = new Set(['exec', 'wait', 'tool_search', 'search_deferred_tools'])

function codexReviewRead(body, name, path) {
  for (const tool of wireDeclarations(body, 'responses')) {
    const local = tool.name?.replace(/^functions__/, '') ?? tool.type
    assert.ok(
      (!tool.namespace || tool.namespace === 'functions') && CODE_MODE_PROTOCOL.has(local),
      'Unexpected direct Codex review tool: ' + (tool.namespace ?? '') + '.' + local
    )
  }
  // Inspect the live catalog in the same Code Mode execution that reads the nonce.
  const script = [
    `const expected = ${JSON.stringify(REVIEW_TOOLS)}`,
    'const actual = ALL_TOOLS.map(tool => tool.name.replace(/^mcp__/, "")).sort()',
    'if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Unexpected Codex review tools: " + JSON.stringify(actual))',
    programmaticInput(name, { path }),
  ].join('\n')
  return { codeMode: selectProgrammaticExec(body, script) }
}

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
  // Exercise the shared scheduler once in the paired Linux checkpoint.
  const checkTurns = useCodex && process.platform === 'linux'
  const afterTurn = 'after-turn-' + randomUUID()
  const followUp = 'follow-up-' + randomUUID()
  const followUpAck = 'received-' + randomUUID()
  const finalSuggestion = 'final-' + randomUUID()
  const reviews = []

  async function handleModel(body, response, input) {
    // Review prompts include the previous correction, and the follow-up carries its history.
    if (checkTurns && input.includes(afterTurn)) {
      assert.equal(body.model, LOCAL_VISION_SIDECAR_CASE.mainModelId)
      assert.deepEqual(body.tools, [])
      const { task, latestAiContent } = JSON.parse(body.input[0].content.split('\n').at(-1))
      const { content, turnId } = JSON.parse(latestAiContent)
      reviews.push({ task, content, turnId })
      const message = content === ack ? followUp : finalSuggestion
      writeText(response, message, JSON.stringify({ correction: message, rationale: content }))
      return true
    }
    if (checkTurns && input.includes(followUp)) {
      writeText(response, followUpAck, followUpAck)
      return true
    }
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
      if (useCodex)
        assert.doesNotMatch(toolOutputText(body, callId), /Unexpected Codex review tools/)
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
      const selection = codexReviewRead(body, name, path)
      sse(response, [
        responseCreated(callId),
        ...selectedToolCall(callId, selection),
        responseCompleted(callId),
      ])
    } else {
      assert.deepEqual(
        body.tools.map(tool => tool.name).sort(),
        REVIEW_TOOLS.map(tool => 'mcp__' + tool),
        'Claude Code must expose exactly the four read-only review tools'
      )
      const tool = body.tools.find(tool => tool.name === 'mcp__' + name)
      assert.ok(tool, 'Claude Code must expose the isolated review MCP reader')
      writeToolCall(response, marker + '-tool', callId, tool.name, { path })
    }
    return true
  }

  async function enableTurnReviews(control, taskId, rpc) {
    const { mainOptionId, mainModelId } = LOCAL_VISION_SIDECAR_CASE
    const { supervisor } = await rpc('set', {
      instructions: afterTurn,
      mode: 'suggest',
      triggerMode: 'on_turn_complete',
      reviewMode: 'fast',
      modelSelection: { modelType: 'runtime', modelName: mainOptionId },
      modelConfig: {
        wework_model_kind: 'model-interface',
        upstream_api_format: 'openai-responses',
        model_id: mainModelId,
        base_url: control.url + '/v1',
      },
    })
    assert.equal(supervisor.triggerMode, 'on_turn_complete')
    assert.equal(supervisor.reviewMode, 'fast')
    await waitForWorkbenchDebugState(
      control,
      snapshot =>
        snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
        snapshot.pane?.status?.isBusy === true,
      'The accepted correction must still be running before the model is released'
    )
    const held = (await rpc('get')).supervisor
    assert.equal(held.status, 'active')
    assert.equal(held.lastEvaluatedAt, null)
    assert.equal(reviews.length, 0, 'The supervisor reviewed an unfinished turn')
  }

  async function verifyTurnReviews(control, rpc) {
    for (const [index, message] of [followUp, finalSuggestion].entries()) {
      await control.command('waitFor', '[data-testid="task-supervisor-suggestion"]', {
        visible: true,
        text: message,
      })
      const { supervisor } = await rpc('get')
      assert.equal(reviews.length, index + 1, 'Expected one review per completed turn')
      const { task, content, turnId } = reviews[index]
      assert.equal(task.running, false)
      assert.equal(task.status, 'done')
      assert.equal(content, index === 0 ? ack : followUpAck)
      assert.equal(supervisor.completionReview.completionId, 'turn:' + turnId)
      assert.deepEqual(
        supervisor.suggestions.filter(item => item.status === 'pending').map(item => item.message),
        [message]
      )
      if (index === 0) {
        await control.command(
          'clickWhenEnabled',
          '[data-testid="task-supervisor-accept-suggestion"]'
        )
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          visible: true,
          text: followUpAck,
          timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
        })
      }
    }
    assert.notEqual(reviews[0].turnId, reviews[1].turnId)
  }

  async function verify(control, taskId, modelConfig, timeoutMs) {
    const rpc = (action, params = {}, options) =>
      requestExecutor(
        control,
        'runtime.tasks.supervisor.' + action,
        { taskId, ...params },
        timeoutMs,
        options
      )
    // These setup calls are ordered by RPC completion and the blocked model.
    // Keep normal input pacing for polling, UI actions and suggestion resolution.
    const setup = { runtimeBurst: Symbol() }
    const setupRpc = (action, params) => rpc(action, params, setup)
    if (useCodex) {
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, timeoutMs, setup)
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
      const { supervisor } = await setupRpc('set', {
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
      assert.equal((await setupRpc('run_now')).accepted, true)
    }
    try {
      await start(cancelled)
      await withTimeout(blocked.promise, timeoutMs, runtime + ' review never reached the model')
      assert.equal((await setupRpc('get')).supervisor.status, 'checking')
      assert.equal((await setupRpc('clear')).supervisor, null)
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
      if (checkTurns) await enableTurnReviews(control, taskId, setupRpc)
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
      if (checkTurns) await verifyTurnReviews(control, rpc)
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
