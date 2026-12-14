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
  functionCall,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectMcpTool,
  selectProgrammaticExec,
  selectTool,
  selectToolSearch,
  toolSearchResponseEvents,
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
  const waitCount = control.concurrentOrdinaryWaitCount ?? 0
  const ordinaryOutputId = waitCount ? `wait-${questionId}-${waitCount}` : questionId
  const ordinaryAnswer = toolOutputText(body, ordinaryOutputId)
  const ordinaryCell = ordinaryAnswer?.match(/^Script running with cell ID (\S+)/)?.[1]
  if (stage === 3 && ordinaryCell) {
    // Answer persistence can precede cell completion. Follow the latest wait
    // result without advancing the scenario until the answer is available.
    await control.concurrentMcpReady
    const wait = selectTool(body, 'wait', { cell_id: ordinaryCell, yield_time_ms: 1000 })
    control.concurrentOrdinaryWaitCount = waitCount + 1
    const waitId = `wait-${questionId}-${control.concurrentOrdinaryWaitCount}`
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(waitId, wait),
      responseCompleted(responseId),
    ])
    return
  }
  control.recordScenarioRequest(CONCURRENT_SCENARIO, modelRequest)
  if (stage === 0) {
    const search = selectToolSearch(body, MCP_ELICITATION_TOOL_NAME)
    control.writeSse(response, [
      responseCreated(responseId),
      ...toolSearchResponseEvents(`search-${scenario}`, search),
      responseCompleted(responseId),
    ])
    return
  }
  if (stage === 1) {
    const mcp = selectMcpTool(body, MCP_ELICITATION_NAMESPACE, MCP_ELICITATION_TOOL_NAME, {
      scenario,
    })
    const toolName = mcp.codeMode?.targetName ?? `${mcp.namespace}__${mcp.name}`
    // The real MCP call stays open behind a fixture gate while the native cell
    // yields. A subsequent step can then ask an ordinary blocking question.
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(mcpId, {
        codeMode: selectProgrammaticExec(
          body,
          `// @exec: {"yield_time_ms": 1}\ntext(await tools[${JSON.stringify(toolName)}](${JSON.stringify(mcp.arguments)}))`
        ),
      }),
      responseCompleted(responseId),
    ])
    return
  }
  if (stage === 2) {
    const output = toolOutputText(body, mcpId)
    const cell = output?.match(/Script running with cell ID (\S+)/)?.[1]
    assert.ok(cell, `The native MCP cell did not yield: ${output}`)
    control.concurrentMcpCell = cell
    control.concurrentOrdinaryWaitCount = 0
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
    const ordinary = selectTool(body, 'request_user_input', {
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
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(questionId, ordinary),
      responseCompleted(responseId),
    ])
    return
  }
  assert.deepEqual(
    JSON.parse(ordinaryAnswer),
    {
      answers: { [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] } },
    },
    'The native ordinary question did not receive the explicit answer'
  )
  if (stage === 3) {
    // Keep only the model response held while the UI verifies the remaining
    // MCP request. Reading the cell earlier would legitimately yield again.
    if (action === 'ordinary_first') await control.concurrentMcpReady
    const wait = selectTool(body, 'wait', {
      cell_id: control.concurrentMcpCell,
      yield_time_ms: 1000,
    })
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(`wait-${scenario}`, wait),
      responseCompleted(responseId),
    ])
    return
  }
  assert.ok(
    requestContainsToolOutput(body, `wait-${scenario}`),
    'The real MCP output never reached Codex'
  )
  const expected = ['cancel', 'timeout'].includes(action) ? 'cancel' : 'accept'
  assert.ok(JSON.stringify(body).includes(`E2E_MCP_ELICITATION_CONCURRENT:${scenario}:${expected}`))
  const held = control.heldScenarioResponses.get(CONCURRENT_SCENARIO)
  assert.ok(held, 'Final model response must stay held while checking cleared waiting state')
  await held.promise
  control.writeSse(response, [
    responseCreated(responseId),
    assistantMessage(concurrentCompletion(action)),
    responseCompleted(responseId),
  ])
}
