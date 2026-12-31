import assert from 'node:assert/strict'
import {
  isCollaborationSubagentRequest,
  nativeSubagentCompletionPayload,
} from './subagent-request.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import { runtimeTranscriptBlocks } from './runtime-transcript-evidence.mjs'
import {
  assistantMessage,
  createSse,
  delegatedTaskResultEvents,
  handleModelMaintenanceRequest,
  isReplyPredictionRequest,
  readRequestBody,
  responseCompleted,
  responseCreated,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'

export function assertPrivateCommentary(transcript, text, publicComments) {
  assert.ok(
    runtimeTranscriptBlocks(transcript).some(
      block => block.type === 'text' && block.content === text
    ),
    'The assistant commentary must remain in the original conversation'
  )
  assert.ok(!JSON.stringify(publicComments).includes(text), 'Commentary must stay private')
}

export function createIssueDelegationModel({
  marker,
  acknowledgment,
  result,
  privateEvidence,
  simple,
  answer,
  holdChild = false,
  runWorker,
}) {
  const state = { spawned: false, childRan: false, completed: false }
  const waitOutputs = []
  let waitId, childName
  let childResponse
  let sequence = 0
  const spawnId = `${marker}-spawn`
  const reply = (response, events) => {
    const id = `${marker}-${++sequence}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  }
  return {
    state,
    waitOutputs,
    get waitingForChild() {
      return Boolean(childResponse && waitId)
    },
    releaseChild() {
      assert.ok(childResponse, 'Release the actual native worker after observing acceptance')
      reply(childResponse, [assistantMessage(privateEvidence)])
      childResponse = undefined
    },
    cleanup() {
      childResponse?.destroy()
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (handleModelMaintenanceRequest(body, response)) return true
      if (isReplyPredictionRequest(body)) return false
      const resultEvents = delegatedTaskResultEvents(body)
      if (resultEvents) {
        reply(response, resultEvents)
        return true
      }
      const input = JSON.stringify(body.input)
      if (!input.includes(marker)) return false
      if (isCollaborationSubagentRequest(req.headers)) {
        const workerEvents = runWorker?.(body)
        if (workerEvents) {
          reply(response, workerEvents)
          return true
        }
        assert.equal(state.childRan, false, 'Run one real native worker')
        state.childRan = true
        if (holdChild) childResponse = response
        else reply(response, [assistantMessage(privateEvidence)])
        return true
      }
      assert.ok(
        input.includes('without requiring the user to request delegation'),
        'The real native context must allow host-directed delegation'
      )
      assert.ok(input.includes('Keep routine execution progress internal'))
      assert.ok(
        !input.includes(
          'Any earlier instruction enabling proactive multi-agent delegation no longer applies'
        ),
        'The native default restriction must not override Issue delegation'
      )
      if (simple && input.includes(simple)) {
        reply(response, [assistantMessage(answer)])
      } else if (!state.spawned) {
        state.spawned = true
        const ack = assistantMessage(acknowledgment)
        ack.item.phase = 'commentary'
        reply(response, [
          ack,
          ...selectedToolCall(
            spawnId,
            selectTool(body, 'spawn_agent', {
              task_name: 'assigned_issue_worker',
              message: `Inspect the assigned Issue ${marker} and return ${privateEvidence} to the parent. Do not publish Issue comments or perform external writes.`,
              fork_turns: 'none',
            })
          ),
        ])
      } else {
        if (waitId) {
          const output = toolOutputText(body, waitId)
          assert.ok(output, 'Each wait must return through a real native tool call')
          waitOutputs.push(output)
          const waited = JSON.parse(output)
          assert.equal(typeof waited.message, 'string')
          assert.equal(typeof waited.timed_out, 'boolean')
        }
        childName ??= JSON.parse(toolOutputText(body, spawnId)).task_name
        assert.ok(childName, 'Use the real native child task name')
        const completion = nativeSubagentCompletionPayload(body, childName)
        if (completion !== undefined) {
          const developerMessages = body.input.filter(
            item =>
              item.type === 'message' &&
              item.role === 'developer' &&
              Object.keys(item).every(field => ['content', 'type', 'role'].includes(field))
          )
          assert.equal(
            nativeSubagentCompletionPayload({ input: developerMessages }, childName),
            completion,
            'The Responses model must receive the worker completion as a developer message'
          )
          assert.equal(completion, privateEvidence, 'Verify the actual native completion envelope')
          assert.ok(state.childRan)
          assert.ok(!childResponse, 'A result cannot be published before the child finishes')
          state.completed = true
          reply(response, [assistantMessage(result)])
        } else {
          waitId = `${marker}-wait-${++sequence}`
          reply(
            response,
            selectedToolCall(
              waitId,
              selectTool(body, 'wait_agent', {
                timeout_ms: 60000,
              })
            )
          )
        }
      }
      return true
    },
  }
}
