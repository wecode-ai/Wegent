// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { requestExecutor } from './executor-rpc.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { isNativeApprovalReviewRequest } from './native-approval-model.mjs'
import { configureAssistantModel, openStandInSettings } from './stand-in-profile-navigation.mjs'
import { prepareStandInOnboardingFixture } from './stand-in-onboarding-fixture.mjs'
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

function marketplaceControls(control, uiTimeoutMs, capture) {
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
    await capture('choose-' + piece)
    await click('assistant-market-install-' + piece)
    await wait('assistant-market-app-' + piece)
  }
  return { openConnections, install, click, wait, fill }
}

async function askAssistant(control, uiTimeoutMs, modelResponseTimeoutMs, capture) {
  const chat =
    '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-conversation"]'
  await configureAssistantModel(control, { chat, timeoutMs: uiTimeoutMs })
  await control.command('fill', chat + ' ' + testId('chat-message-input'), { value: prompt })
  await control.command('clickWhenEnabled', chat + ' ' + testId('send-message-button'))
  await control.command('waitFor', chat, { text: answer(42), timeoutMs: modelResponseTimeoutMs })
  await capture('conversation')
}

// Saving just the marketplace scope must not commit or erase an unrelated edit.
async function verifySavedWatch({ control, userId, uiTimeoutMs, capture, post }) {
  const { click, fill, install, wait } = marketplaceControls(control, uiTimeoutMs, capture)
  const piece = 'local-records'
  const action = 'convert_text_to_json'
  const records = [{ id: 42 }]
  const text = JSON.stringify({ records })
  const preferences = testId('stand-in-preferences')
  const readProfile = async () =>
    (await requestExecutor(control, 'runtime.stand_in.personal.get', { userId }, uiTimeoutMs))
      .primary
  const save = async () => {
    await click('stand-in-primary-save')
    await wait('stand-in-primary-save', false)
    return readProfile()
  }
  await click('stand-in-primary-back-to-settings')
  await wait('stand-in-preferences')
  const original = await control.command('getValue', preferences)
  const draft = original + ' Unsaved preference'
  const before = await readProfile()
  await fill('stand-in-preferences', draft)
  await click('stand-in-primary-connections-open')
  await click('stand-in-add-marketplace-connection')
  await wait('assistant-market-search')
  await install(piece, action)
  await click('assistant-watch-open-' + piece)
  await fill('assistant-watch-field-' + piece + '-text', text)
  await click('assistant-watch-add-' + piece)
  await wait('assistant-watch-targets-' + piece)
  const saved = await save()
  const watch = saved.connections.find(source => source.kind === action)
  assert.deepEqual(watch?.arguments, { text })
  assert.equal(saved.preferences ?? '', before?.preferences ?? '')
  await click('stand-in-connections-back')
  await click('stand-in-primary-back-to-settings')
  await wait('stand-in-preferences')
  assert.equal(await control.command('getValue', preferences), draft)
  await click('stand-in-primary-profile-close')
  await click('stand-in-primary-discard')
  await wait('stand-in-profile-panel', false)
  await openStandInSettings(control)
  await wait('stand-in-preferences')
  assert.equal(await control.command('getValue', preferences), original)
  await click('stand-in-primary-connections-open')
  await click('assistant-market-manage-' + piece)
  await control.command('waitFor', testId('assistant-watch-targets-' + piece), { text })
  await capture('saved-watch')
  // Query the saved target directly. CI need not wait for the scheduler's next cycle.
  const query = { name: watch.profile + '__' + watch.kind, arguments: watch.arguments }
  const result = await post('call', query)
  assert.equal(result.is_error, false)
  assert.deepEqual(JSON.parse(result.content[0].text), { records })
  const snapshot = await post('observe', query)
  assert.equal(Object.keys(snapshot.items).length, records.length)
  await click('assistant-watch-remove-' + watch.id)
  const cleared = await save()
  assert.ok(!cleared.connections?.some(source => source.id === watch.id))
  await click('assistant-market-remove-' + piece)
  await click('assistant-market-confirm-remove')
  await wait('assistant-market-app-' + piece, false)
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
  // Personal settings and conversations must stay out of uploaded CI artifacts.
  const capture = name => {
    if (
      !process.env.CI &&
      !process.env.GITHUB_ACTIONS &&
      process.env.WEWORK_E2E_SCREENSHOTS === 'all'
    ) {
      return captureScreenshot(control, 'assistant-market-' + name + '.png')
    }
  }
  const member = await api('/api/users/me', { authToken })
  assert.equal(member.role, 'user')
  const { openConnections, install, click, wait, fill } = marketplaceControls(
    control,
    uiTimeoutMs,
    capture
  )
  const post = (operation, query = {}) =>
    api('/api/assistant-connectors/' + operation, {
      method: 'POST',
      authToken,
      body: { user_id: member.id, assistant_id: '@primary', ...query },
    })
  const tools = async () => (await post('tools')).tools.map(tool => tool.raw_tool_name).sort()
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
  await capture('authorization')
  // The credential is local to this grant. We never call an external account.
  await fill('connector-credential-token', randomBytes(24).toString('hex'))
  await click('save-connector-credentials')
  await wait('assistant-market-disconnect-github')
  await click('assistant-watch-open-github')
  await wait('assistant-watch-field-github-issue_number')
  await capture('watch')
  await click('assistant-watch-cancel-github')
  await click('stand-in-primary-profile-close')
  await askAssistant(control, uiTimeoutMs, modelResponseTimeoutMs, capture)
  await openConnections()
  await wait('assistant-market-summary')
  await wait('assistant-market-app-math-helper')
  await wait('assistant-market-disconnect-github')
  await capture('summary')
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
  await verifySavedWatch({ control, userId: member.id, uiTimeoutMs, capture, post })
  assert.deepEqual(await tools(), [])
}
