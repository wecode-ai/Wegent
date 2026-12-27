// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { testId } from './plugin-regression-fixture.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { isNativeApprovalReviewRequest } from './native-approval-model.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { prepareStandInOnboardingFixture } from './stand-in-onboarding-fixture.mjs'
import { selectE2EModel } from './shared.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const prompt = '用刚才安装的 Math 连接器计算 19 加 23。'
const answer = result => `Math 连接器的计算结果是 ${result}。`
const list = 'assistant-connector-discover'
const call = 'assistant-connector-run'

// Only the model is scripted. Neither the installation slug nor the result is
// supplied to the assistant by the test driver.
export function assistantConnectorReply(body, response, sequence) {
  if (
    !Array.isArray(body.input) ||
    !modelMessageText(body.input.findLast(message => message.role === 'user')).includes(prompt) ||
    isReplyPredictionRequest(body) ||
    isNativeApprovalReviewRequest(body)
  )
    return false
  const invoke = (toolCallId, toolName, argumentsValue) =>
    mcpToolRequestEvents(body, {
      toolName,
      argumentsValue,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      searchCallId: toolCallId + '-search',
      toolCallId,
    }).events
  let events
  if (requestContainsToolOutput(body, call)) {
    const result = readMcpToolOutput(body, call).trim()
    assert.equal(result, '42', 'The real private tool must return the sum')
    events = [assistantMessage(answer(result))]
  } else if (requestContainsToolOutput(body, list)) {
    const { tools } = JSON.parse(readMcpToolOutput(body, list))
    assert.deepEqual(tools.map(t => t._meta.rawToolName).sort(), ['addition_math', 'get_issue_ai'])
    const add = tools.find(t => t._meta.rawToolName === 'addition_math')
    events = invoke(call, 'call_assistant_connector_tool', {
      name: add.name,
      arguments: { first_number: 19, second_number: 23 },
    })
  } else {
    events = invoke(list, 'list_assistant_connector_tools', {})
  }
  const id = `assistant-connector-${sequence}`
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  return true
}

function marketplaceControls(control, uiTimeoutMs, captureScreenshot) {
  const click = id => control.command('clickWhenEnabled', testId(id), { timeoutMs: uiTimeoutMs })
  const wait = (id, visible = true) =>
    control.command('waitFor', testId(id), { visible, timeoutMs: uiTimeoutMs })
  const fill = (id, value) => control.command('fill', testId(id), { value, timeoutMs: uiTimeoutMs })
  const openConnections = async () => {
    await openStandInSettings(control)
    await click('stand-in-primary-connections-open')
  }
  const install = async (piece, action) => {
    await fill('assistant-market-search', piece)
    await click('assistant-market-choose-' + piece)
    await click(`assistant-market-tool-${piece}-${action}`)
    await captureScreenshot(control, 'assistant-market-choose-' + piece + '.png')
    await click('assistant-market-install-' + piece)
    await wait('assistant-market-app-' + piece)
  }
  return { openConnections, install, click, wait, fill }
}

async function askAssistant(control, modelResponseTimeoutMs, captureScreenshot) {
  const chat =
    '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-conversation"]'
  await selectE2EModel(control, undefined, undefined, chat)
  await control.command('fill', chat + ' ' + testId('chat-message-input'), { value: prompt })
  await control.command('clickWhenEnabled', chat + ' ' + testId('send-message-button'))
  await control.command('waitFor', chat, { text: answer(42), timeoutMs: modelResponseTimeoutMs })
  await captureScreenshot(control, 'assistant-market-conversation.png')
}

export async function verifyAssistantConnectors({
  control,
  backend,
  api,
  authToken,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
}) {
  const member = await api('/api/users/me', { authToken })
  assert.equal(member.role, 'user')
  const { openConnections, install, click, wait, fill } = marketplaceControls(
    control,
    uiTimeoutMs,
    captureScreenshot
  )
  const tools = async () =>
    (
      await api('/api/assistant-connectors/tools', {
        method: 'POST',
        authToken,
        body: { user_id: member.id, assistant_id: '@primary' },
      })
    ).tools
      .map(tool => tool.raw_tool_name)
      .sort()
  await prepareStandInOnboardingFixture(control, backend, uiTimeoutMs, authToken)
  await control.command('navigate', 'body', { value: '/stand-in' })
  await click('stand-in-primary-open')
  await openConnections()
  await click('stand-in-add-marketplace-connection')
  await wait('assistant-market-search')
  await install('math-helper', 'addition_math')
  await click('assistant-market-all')
  await install('github', 'get_issue_ai')
  assert.deepEqual(await tools(), ['addition_math'])
  await click('assistant-market-credentials-github')
  await wait('connector-credential-token')
  await captureScreenshot(control, 'assistant-market-authorization.png')
  // The credential is local to this grant. We never call an external account.
  await fill('connector-credential-token', randomBytes(24).toString('hex'))
  await click('save-connector-credentials')
  await wait('assistant-market-disconnect-github')
  await click('assistant-watch-open-github')
  await wait('assistant-watch-field-github-issue_number')
  await captureScreenshot(control, 'assistant-market-watch.png')
  await click('assistant-watch-cancel-github')
  await click('stand-in-primary-profile-close')
  await askAssistant(control, modelResponseTimeoutMs, captureScreenshot)
  await openConnections()
  await wait('assistant-market-summary')
  await wait('assistant-market-app-math-helper')
  await wait('assistant-market-disconnect-github')
  await captureScreenshot(control, 'assistant-market-summary.png')
  await click('assistant-market-disconnect-github')
  await click('assistant-market-confirm-disconnect')
  await wait('assistant-market-disconnect-github', false)
  assert.deepEqual(await tools(), ['addition_math'])
  for (const piece of ['github', 'math-helper']) {
    await click('assistant-market-remove-' + piece)
    await click('assistant-market-confirm-remove')
    await wait('assistant-market-app-' + piece, false)
  }
  assert.deepEqual(await tools(), [])
}
