import { programmaticInput } from './model-tool-catalog.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import { MCP_ELICITATION_NAMESPACE, MCP_ELICITATION_TOOL_NAME, assert } from './shared.mjs'
import {
  assistantMessage,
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

function questionTool(body, action) {
  return selectTool(body, 'request_user_input', {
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
}

function runningCell(output) {
  return output?.match(/^Script running with cell ID (\S+)/)?.[1]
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

  // Start the question that must be visible first. Never hold an unstarted
  // elicitation inside a tools/call while waiting for another native tool.
  const [first, second] = action === 'ordinary_first' ? [mcpId, questionId] : [questionId, mcpId]
  const send = (id, tool) =>
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(id, tool),
      responseCompleted(responseId),
    ])
  const wait = (id, cell) =>
    send(id, selectTool(body, 'wait', { cell_id: cell, yield_time_ms: 1000 }))
  const waitCount = control.concurrentWaitCount ?? 0
  const secondOutput = () =>
    toolOutputText(body, waitCount ? 'wait-' + second + '-' + waitCount : second)
  if (stage === 3) {
    await control.concurrentMcpReady
    const cell = runningCell(secondOutput())
    if (cell) {
      control.concurrentWaitCount = waitCount + 1
      return wait('wait-' + second + '-' + control.concurrentWaitCount, cell)
    }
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

  if (stage === 1 || stage === 2) {
    if (stage === 1) control.concurrentWaitCount = 0
    else {
      const output = toolOutputText(body, first)
      assert.ok(runningCell(output), 'First native cell did not yield: ' + output)
      if (!(await control.concurrentFirstVisible)) return response.end()
    }
    const id = stage === 1 ? first : second
    const tool =
      id === questionId
        ? questionTool(body, action)
        : selectMcpTool(body, MCP_ELICITATION_NAMESPACE, MCP_ELICITATION_TOOL_NAME, { scenario })
    if (stage === 2) return send(id, tool)
    const name =
      tool.codeMode?.targetName ?? (tool.namespace ? tool.namespace + '__' + tool.name : tool.name)
    // Yield from inside the isolate before entering the blocking native call.
    // A timer can expire while the isolate is still starting.
    const input = 'await yield_control()\n' + programmaticInput(name, tool.arguments)
    return send(id, { codeMode: selectProgrammaticExec(body, input) })
  }
  if (stage === 3) return wait('wait-' + first, runningCell(toolOutputText(body, first)))
  const firstOutput = toolOutputText(body, 'wait-' + first)
  const ordinaryAnswer = first === questionId ? firstOutput : secondOutput()
  const mcpOutput = first === mcpId ? firstOutput : secondOutput()
  assert.deepEqual(
    JSON.parse(ordinaryAnswer),
    {
      answers: { [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] } },
    },
    'The native ordinary question did not receive the explicit answer'
  )
  const expected = ['cancel', 'timeout'].includes(action) ? 'cancel' : 'accept'
  assert.ok(mcpOutput?.includes(`E2E_MCP_ELICITATION_CONCURRENT:${scenario}:${expected}`))
  const held = control.heldScenarioResponses.get(CONCURRENT_SCENARIO)
  assert.ok(held, 'Final model response must stay held while checking cleared waiting state')
  await held.promise
  control.writeSse(response, [
    responseCreated(responseId),
    assistantMessage(concurrentCompletion(action)),
    responseCompleted(responseId),
  ])
}
