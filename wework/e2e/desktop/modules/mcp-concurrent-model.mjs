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
  selectMcpTool,
  selectProgrammaticExec,
  selectTool,
  selectToolSearch,
  toolSearchResponseEvents,
  toolOutputText,
} from './response-protocol.mjs'

export const CONCURRENT_CASES = ['accept', 'cancel', 'ordinary_first', 'timeout']
export const CONCURRENT_REQUESTS_PER_CASE = 5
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
  const action = CONCURRENT_CASES[Math.floor((count - 1) / CONCURRENT_REQUESTS_PER_CASE)]
  assert.ok(action, 'Unexpected concurrent elicitation model request')
  const stage = (count - 1) % CONCURRENT_REQUESTS_PER_CASE
  const scenario = `concurrent_${action}`
  const questionId = `ordinary-${scenario}`
  const mcpId = `mcp-${scenario}`
  const signal = control.concurrentMcpSignal
  assert.ok(JSON.stringify(body).includes(concurrentPrompt(action)))
  const send = (id, tool) =>
    control.writeSse(response, [
      responseCreated(responseId),
      ...selectedToolCall(id, tool),
      responseCompleted(responseId),
    ])
  // A yielded wait is still part of the fourth request. Count only the verified
  // terminal result as the fifth, which releases the UI's waiting-state checks.
  if (stage < 4) control.recordScenarioRequest(CONCURRENT_SCENARIO, modelRequest)
  if (stage === 0) {
    // Discover only MCP. The executor must expose message_user directly
    // without a deferred-tool search for the ordinary question.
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
    send(mcpId, {
      codeMode: selectProgrammaticExec(
        body,
        `// @exec: {"yield_time_ms": 1}\ntext(await tools[${JSON.stringify(toolName)}](${JSON.stringify(mcp.arguments)}))`
      ),
    })
    return
  }
  if (stage === 2) {
    const output = toolOutputText(body, mcpId)
    const cell = output?.match(/Script running with cell ID (\S+)/)?.[1]
    assert.ok(cell, `The native MCP cell did not yield: ${output}`)
    control.concurrentMcpCell = cell
    await waitForConcurrentMcpEntered(scenario, signal)
    if (action === 'ordinary_first') await control.concurrentOrdinaryReady
    if (signal?.aborted) {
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
    assert.ok(
      !ordinary.codeMode,
      'The ordinary question must be a direct tool while MCP is pending'
    )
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
  if (stage === 3 && action === 'ordinary_first') await control.concurrentMcpReady
  if (!signal || signal.aborted) {
    response.end()
    return
  }
  if (stage === 3) {
    control.concurrentMcpWait = {
      deadline: performance.now() + DEFAULT_STEP_TIMEOUT_MS,
      sequence: 0,
    }
  }
  const pending = control.concurrentMcpWait
  const remaining = Math.floor(pending.deadline - performance.now())
  assert.ok(
    remaining > 0,
    `Timed out waiting for ${scenario} MCP cell ${control.concurrentMcpCell}`
  )
  const output = stage === 4 ? toolOutputText(body, `wait-${scenario}-${pending.sequence}`) : null
  const running = output?.match(/^Script running with cell ID (\S+)/)?.[1]
  if (stage === 3 || running) {
    if (running) {
      assert.equal(running, control.concurrentMcpCell, 'MCP wait returned a different cell')
    }
    const wait = selectTool(body, 'wait', {
      cell_id: control.concurrentMcpCell,
      yield_time_ms: Math.min(1000, remaining),
    })
    send(`wait-${scenario}-${++pending.sequence}`, wait)
    return
  }
  assert.ok(output, 'The real MCP output never reached Codex')
  const expected = ['cancel', 'timeout'].includes(action) ? 'cancel' : 'accept'
  const marker = `E2E_MCP_ELICITATION_CONCURRENT:${scenario}:${expected}`
  assert.ok(output.includes(marker), `Missing concurrent MCP result ${marker}`)
  const held = control.heldScenarioResponses.get(CONCURRENT_SCENARIO)
  assert.ok(held, 'Final model response must stay held while checking cleared waiting state')
  control.recordScenarioRequest(CONCURRENT_SCENARIO, modelRequest)
  await held.promise
  control.writeSse(response, [
    responseCreated(responseId),
    assistantMessage(concurrentCompletion(action)),
    responseCompleted(responseId),
  ])
}
