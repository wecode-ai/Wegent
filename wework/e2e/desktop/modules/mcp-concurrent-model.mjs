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
  const mcpFirst = action === 'ordinary_first'
  const firstId = mcpFirst ? mcpId : questionId
  const secondId = mcpFirst ? questionId : mcpId
  const send = (id, tool) =>
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(id, tool),
      responseCompleted(responseId),
    ])
  // A yielded cell can still be finishing after its answer was persisted.
  const waits = control.concurrentWaitCount ?? 0
  const secondOutput = toolOutputText(body, waits ? 'wait-' + secondId + '-' + waits : secondId)
  const secondCell = secondOutput?.match(/^Script running with cell ID (\S+)/)?.[1]
  if (stage === 3 && secondCell) {
    await control.concurrentMcpReady
    control.concurrentWaitCount = waits + 1
    send(
      'wait-' + secondId + '-' + control.concurrentWaitCount,
      selectTool(body, 'wait', { cell_id: secondCell, yield_time_ms: 1000 })
    )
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
  if (stage === 1 || stage === 2) {
    if (stage === 1) control.concurrentWaitCount = 0
    else {
      const output = toolOutputText(body, firstId)
      const cell = output?.match(/^Script running with cell ID (\S+)/)?.[1]
      assert.ok(cell, 'The first native question cell did not yield: ' + output)
      control.concurrentFirstCell = cell
      await control.concurrentFirstVisible
      if (response.destroyed) return
    }
    // Start each tool in display order. Never hold a live MCP call behind
    // a question that still needs to be dispatched by the same runtime.
    if ((stage === 1) === mcpFirst) {
      const mcp = selectMcpTool(body, MCP_ELICITATION_NAMESPACE, MCP_ELICITATION_TOOL_NAME, {
        scenario,
      })
      const toolName = mcp.codeMode?.targetName ?? `${mcp.namespace}__${mcp.name}`
      send(mcpId, {
        codeMode: selectProgrammaticExec(
          body,
          `// @exec: {"yield_time_ms": 1}\ntext(await tools[${JSON.stringify(toolName)}](${JSON.stringify(mcp.arguments)}))`
        ),
      })
      return
    }
    const input = programmaticInput('request_user_input', {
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
    send(questionId, {
      codeMode: selectProgrammaticExec(body, `// @exec: {"yield_time_ms": 1}\n${input}`),
    })
    return
  }
  if (stage === 3) {
    await control.concurrentMcpReady
    send(
      'wait-' + firstId,
      selectTool(body, 'wait', { cell_id: control.concurrentFirstCell, yield_time_ms: 1000 })
    )
    return
  }
  const firstOutput = toolOutputText(body, 'wait-' + firstId)
  const ordinaryAnswer = mcpFirst ? secondOutput : firstOutput
  const mcpAnswer = mcpFirst ? firstOutput : secondOutput
  assert.deepEqual(
    JSON.parse(ordinaryAnswer),
    {
      answers: { [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] } },
    },
    'The native ordinary question did not receive the explicit answer'
  )
  assert.ok(mcpAnswer, 'The real MCP output never reached Codex')
  const expected = ['cancel', 'timeout'].includes(action) ? 'cancel' : 'accept'
  assert.ok(mcpAnswer.includes(`E2E_MCP_ELICITATION_CONCURRENT:${scenario}:${expected}`))
  const held = control.heldScenarioResponses.get(CONCURRENT_SCENARIO)
  assert.ok(held, 'Final model response must stay held while checking cleared waiting state')
  await held.promise
  control.writeSse(response, [
    responseCreated(responseId),
    assistantMessage(concurrentCompletion(action)),
    responseCompleted(responseId),
  ])
}
