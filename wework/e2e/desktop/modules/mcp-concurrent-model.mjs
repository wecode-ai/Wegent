import { access } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { selectedToolCall } from './model-tool-calls.mjs'
import {
  DEFAULT_STEP_TIMEOUT_MS,
  MCP_ELICITATION_NAMESPACE,
  MCP_ELICITATION_TOOL_NAME,
  assert,
  join,
  resultDir,
} from './shared.mjs'
import {
  assistantMessage,
  responseCompleted,
  responseCreated,
  selectProgrammaticExec,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'

export const CONCURRENT_CASES = ['accept', 'cancel', 'ordinary_first', 'timeout']
export const CONCURRENT_SCENARIO = 'mcp_concurrent'
export const CONCURRENT_QUESTION_ID = 'concurrent_direction'
export const CONCURRENT_EVIDENCE_FILENAME = 'mcp-elicitation-result.jsonl.concurrent'
export const concurrentPrompt = action => `E2E_CONCURRENT_MCP_INPUT:${action}`
export const concurrentCompletion = action => `E2E_CONCURRENT_MCP_COMPLETE:${action}`

async function waitForConcurrentMcpEntered(scenario, signal) {
  const enteredPath = join(resultDir, `${CONCURRENT_EVIDENCE_FILENAME}.${scenario}.entered`)
  const deadline = performance.now() + DEFAULT_STEP_TIMEOUT_MS
  while (!signal?.aborted) {
    try {
      await access(enteredPath)
      return
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (performance.now() >= deadline) {
        throw new Error(
          `Timed out waiting for ${scenario} to finish approval review and enter the MCP server`
        )
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

export async function respondToConcurrentMcpInput(
  control,
  body,
  response,
  responseId,
  modelRequest
) {
  const count = (control.scenarioRequests.get(CONCURRENT_SCENARIO)?.length ?? 0) + 1
  assert.ok(count <= CONCURRENT_CASES.length * 5, 'Unexpected concurrent elicitation model request')
  const action = CONCURRENT_CASES[Math.floor((count - 1) / 5)]
  const stage = (count - 1) % 5
  const scenario = `concurrent_${action}`
  const questionId = `ordinary-${scenario}`
  const mcpId = `mcp-${scenario}`
  assert.ok(JSON.stringify(body).includes(concurrentPrompt(action)))
  const send = (id, tool) =>
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(id, tool),
      responseCompleted(responseId),
    ])
  const waitForCell = (cell, attempt) =>
    send(
      `wait-${scenario}-${attempt}`,
      selectTool(body, 'wait', {
        cell_id: cell,
        yield_time_ms: 1000,
      })
    )
  const output = toolOutputText(body, `wait-${scenario}-${control.concurrentWaitCount}`)
  const running = output?.match(/^Script running with cell ID (\S+)/)?.[1]
  if (stage === 4 && running) {
    waitForCell(running, ++control.concurrentWaitCount)
    return
  }
  control.recordScenarioRequest(CONCURRENT_SCENARIO, modelRequest)
  if (stage === 0) {
    // Nested Code Mode calls share an exclusive dispatch lock. Discover the
    // ordinary question on the model's native tool surface so it can run
    // while the MCP cell is pending.
    send(
      `search-${scenario}`,
      selectTool(body, 'search_deferred_tools', { query: 'message_user request_user_input' })
    )
    return
  }
  if (stage === 1) {
    const toolName = `${MCP_ELICITATION_NAMESPACE}__${MCP_ELICITATION_TOOL_NAME}`
    const input = `// @exec: {"yield_time_ms": 1}
const tool = ALL_TOOLS.find(entry => entry.name === ${JSON.stringify(toolName)})
if (!tool) throw new Error('MCP elicitation tool unavailable')
text(await tools[tool.name](${JSON.stringify({ scenario })}))`
    send(mcpId, { codeMode: selectProgrammaticExec(body, input) })
    return
  }
  if (stage === 2) {
    const output = toolOutputText(body, mcpId)
    const cell = output?.match(/Script running with cell ID (\S+)/)?.[1]
    assert.ok(cell, `The native MCP cell did not yield: ${output}`)
    control.concurrentMcpCell = cell
    control.concurrentWaitCount = 0
    if (action === 'ordinary_first') {
      await control.concurrentOrdinaryReady
    } else {
      // Wait for Codex to finish Guardian AI review and enter the real MCP
      // tools/call before returning the concurrent ordinary request_user_input
      // call, avoiding an overlapping approval-review race inside Codex.
      await waitForConcurrentMcpEntered(scenario, control.concurrentMcpSignal)
    }
    if (control.concurrentMcpSignal?.aborted) {
      response.end()
      return
    }
    const ordinary = selectTool(body, 'message_user__request_user_input', {
      questions: [
        {
          id: CONCURRENT_QUESTION_ID,
          header: 'Direction',
          question: `Keep this ordinary question pending: ${action}?`,
          options: [
            { label: 'Continue', description: 'Continue after both questions settle.' },
            { label: 'Stop', description: 'Choose another direction.' },
          ],
        },
      ],
    })
    assert.ok(!ordinary.codeMode, 'Expected the native blocking question after tool search')
    send(questionId, ordinary)
    return
  }
  assert.deepEqual(
    JSON.parse(toolOutputText(body, questionId)),
    {
      answers: { [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] } },
    },
    'The native ordinary question did not receive the explicit answer'
  )
  if (stage === 3) {
    // Keep only the model response held while the UI verifies the remaining
    // MCP request. Reading the cell earlier would legitimately yield again.
    if (action === 'ordinary_first') await control.concurrentMcpReady
    waitForCell(control.concurrentMcpCell, 0)
    return
  }
  assert.ok(output, 'The real MCP output never reached Codex')
  const expected = ['cancel', 'timeout'].includes(action) ? 'cancel' : 'accept'
  assert.ok(output.includes(`E2E_MCP_ELICITATION_CONCURRENT:${scenario}:${expected}`))
  const held = control.heldScenarioResponses.get(CONCURRENT_SCENARIO)
  assert.ok(held, 'Final model response must stay held while checking cleared waiting state')
  await held.promise
  control.writeSse(response, [
    responseCreated(responseId),
    assistantMessage(concurrentCompletion(action)),
    responseCompleted(responseId),
  ])
}
