import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { selectDesktopView } from './workbench-navigation.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { sendPrompt } from './conversation-navigation.mjs'
import { startEmptyCommandHttpMcp } from './empty-command-http-mcp.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { waitForBlankConversation } from './memory-tool-flows.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import { readNativeMcpCallId } from './native-tool-call-id.mjs'
import { returnToPluginCatalog, testId } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  selectE2EModel,
} from './shared.mjs'
import {
  captureVerificationScreenshot,
  currentRuntimeTaskFromDebugSnapshot,
} from './workspace-flows.mjs'

const name = 'desktop_custom_mcp'
const server = fileURLToPath(new URL('../../utils/mcp-app-server.mjs', import.meta.url))
const toggle = testId(`plugin-mcp-toggle-${name}`)
const bearer = testId('plugin-mcp-bearer_token_env_var')
const header = testId('plugin-mcp-http_headers-0')
const headerValue = 'synthetic-mcp-secret-1'
const click = (control, id) => control.command('clickWhenEnabled', testId(id), { visible: true })
const waitForEnabled = (control, enabled) =>
  control.command('waitFor', `${toggle}:enabled[aria-checked="${enabled}"]`, { visible: true })

async function savedServer(control) {
  const { layers } = await requestExecutor(
    control,
    'runtime.codex.app_server.request',
    { method: 'config/read', params: { includeLayers: true, cwd: null } },
    DEFAULT_STEP_TIMEOUT_MS
  )
  const user = layers.find(layer => layer.name.type === 'user' && layer.name.profile == null)
  assert.ok(user, 'Custom MCP changes must be stored in the isolated user config')
  return user.config.mcp_servers?.[name]
}

async function saveServer(control, enabled) {
  await click(control, 'plugin-mcp-save')
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('plugin-mcp-editor'),
    'The custom MCP editor did not close after saving'
  )
  await waitForEnabled(control, enabled)
  const saved = await savedServer(control)
  assert.ok(saved, 'The custom MCP server was not persisted')
  return saved
}

async function addFromMarketplace(control) {
  await click(control, 'plugins-create-button')
  await click(control, 'plugins-add-mcp-option')
  await control.command('waitFor', testId('plugin-mcp-editor'))
  await control.command('waitFor', `${testId('plugin-mcp-save')}:disabled`)
  await control.command('fill', testId('plugin-mcp-name'), { value: 'wework_control' })
  await control.command('fill', testId('plugin-mcp-command'), { value: 'node' })
  await control.command('waitFor', testId('plugin-mcp-args-0'), { enabled: true })
  await control.command('fill', testId('plugin-mcp-args-0'), { value: server })
  await click(control, 'plugin-mcp-save')
  await control.command('waitFor', testId('plugin-mcp-error'))
  await control.command('waitFor', `${testId('plugin-mcp-name')}[aria-invalid="true"]`, {
    enabled: true,
  })
  assert.equal(await control.command('getActiveElementTestId', 'body'), 'plugin-mcp-name')
  await control.command('fill', testId('plugin-mcp-command'), { value: process.execPath })
  await control.command(
    'waitFor',
    `${testId('plugin-mcp-editor')}:not(:has(${testId('plugin-mcp-error')}))`
  )
  assert.equal(await control.command('getActiveElementTestId', 'body'), 'plugin-mcp-command')
  await control.command('fill', testId('plugin-mcp-name'), { value: name })
  await captureVerificationScreenshot(control, 'custom-mcp-stdio.png')
  const added = await saveServer(control, true)
  assert.equal(added.command, process.execPath)
  assert.deepEqual(added.args, [server], 'Correcting a reserved name discarded the MCP arguments')
}

async function verifyToggle(control, enabled) {
  await control.command('clickWhenEnabled', toggle, { visible: true })
  await waitForEnabled(control, enabled)
  assert.equal((await savedServer(control)).enabled, enabled)
}

async function changeTransport(control, url) {
  await click(control, `plugin-mcp-edit-${name}`)
  await control.command('waitFor', testId('plugin-mcp-args-0'))
  assert.equal(await control.command('getValue', testId('plugin-mcp-args-0')), server)
  await click(control, 'plugin-mcp-transport-http')
  await control.command('waitFor', testId('plugin-mcp-url'), { enabled: true, visible: true })
  await control.command('fill', testId('plugin-mcp-url'), { value: url })
  const token = 'DESKTOP_E2E_MCP_TOKEN'
  await control.command('fill', bearer, { value: token })
  await control.command('fill', header, { value: 'authorization' })
  await control.command('waitFor', `${header}[aria-invalid="true"]`)
  await control.command('waitFor', `${testId('plugin-mcp-save')}:disabled`)
  await captureVerificationScreenshot(control, 'custom-mcp-http-validation.png')
  await click(control, 'plugin-mcp-http_headers-0-remove')
  const edited = await saveServer(control, false)
  assert.equal(edited.enabled, false)
  assert.equal(edited.url, url)
  assert.equal(edited.bearer_token_env_var, token)
  assert.equal(edited.command, undefined)
  assert.equal(edited.args, undefined)

  await click(control, `plugin-mcp-edit-${name}`)
  await control.command('waitFor', bearer, { enabled: true, visible: true })
  assert.equal(await control.command('getValue', bearer), token)
  await control.command('fill', bearer, { value: '' })
  await control.command('fill', header, { value: 'X-Test-Token' })
  await control.command('fill', testId('plugin-mcp-http_headers-0-value'), { value: headerValue })
  const configured = await saveServer(control, false)
  assert.equal(configured.bearer_token_env_var, undefined)
  assert.equal(configured.http_headers['X-Test-Token'], headerValue)
}

async function removeServer(control) {
  await click(control, `plugin-mcp-remove-${name}`)
  await click(control, 'plugin-mcp-confirm-remove')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('plugin-mcp-add') &&
      !snapshot.testIds.includes(`plugin-mcp-row-${name}`) &&
      !snapshot.testIds.includes('plugin-mcp-confirm-remove'),
    'The removed MCP server remained in plugin management'
  )
  assert.equal(await savedServer(control), undefined)
  await click(control, 'plugin-mcp-add')
  await control.command('waitFor', testId('plugin-mcp-editor'))
  await click(control, 'plugin-mcp-cancel')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('plugin-mcp-add') &&
      !snapshot.testIds.includes('plugin-mcp-editor'),
    'Cancel did not return to the MCP list'
  )
  await click(control, 'plugin-management-back-button')
  await control.command('waitFor', testId('plugins-create-button'), { enabled: true })
}

// Only the model is scripted. Require the real tool's result in its next request.
function invocationModel(toolName, prompt, completion, verifyOutput) {
  const callId = `${name}_${toolName}`
  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (!modelRequestTexts(body, 'user').includes(prompt)) return false
      const completed = requestContainsToolOutput(body, callId)
      if (completed) verifyOutput(readMcpToolOutput(body, callId))
      const events = completed
        ? [assistantMessage(completion)]
        : mcpToolRequestEvents(body, {
            toolName,
            argumentsValue: {},
            directToolName: `mcp__${name}__${toolName}`,
            searchCallId: `${callId}_search`,
            toolCallId: callId,
          }).events
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(callId), ...events, responseCompleted(callId)]))
      return true
    },
  }
}

async function verifyInvocation(control, toolName, verifyOutput) {
  const prompt = `WEWORK_CUSTOM_MCP_${toolName}`
  const completion = `${prompt}_COMPLETE`
  await returnToPluginCatalog(control)
  await selectDesktopView(control, 'task', DEFAULT_STEP_TIMEOUT_MS)
  await click(control, 'new-chat-button')
  await waitForBlankConversation(control, ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control)
  const previous = control.desktopScenario
  let taskId
  control.setDesktopScenario(invocationModel(toolName, prompt, completion, verifyOutput))
  try {
    await sendPrompt(control, ACTIVE_COMPOSER_SELECTOR, prompt)
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} ${testId('message-assistant')}`,
      {
        text: completion,
        timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
      }
    )
    const snapshot = JSON.parse(
      await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
    )
    const address = currentRuntimeTaskFromDebugSnapshot(snapshot)
    assert.ok(address?.taskId, 'Custom MCP invocation has no active task')
    taskId = address.taskId
    await readNativeMcpCallId(control, address, name, toolName, DEFAULT_STEP_TIMEOUT_MS)
    console.log(`[custom-mcp] Verified native invocation and model result for ${name}.${toolName}`)
  } finally {
    control.setDesktopScenario(previous)
  }
  await click(control, 'plugins-button')
  await click(control, 'plugins-manage-button')
  await click(control, 'plugin-management-surface-mcp')
  await waitForEnabled(control, true)
  return taskId
}

export async function verifyCustomMcpManagement(control, executorHome) {
  await addFromMarketplace(control)
  await captureVerificationScreenshot(control, 'custom-mcp-management.png')
  const stdioTaskId = await verifyInvocation(control, 'model_only', output => {
    assert.deepEqual(JSON.parse(output.split('Output:\n').at(-1)), { count: 0 })
  })
  for (const enabled of [false, true, false]) await verifyToggle(control, enabled)

  const probe = await startEmptyCommandHttpMcp(join(executorHome, 'custom-mcp-probe.json'), {
    recordReceipts: true,
  })
  try {
    await changeTransport(control, probe.config.url)
    await verifyToggle(control, true)
    const httpTaskId = await verifyInvocation(control, 'probe_environment', output => {
      assert.equal(probe.receipts.length, 1, 'Expected a single HTTP MCP invocation')
      const [{ receipt, token }] = probe.receipts
      assert.equal(token, headerValue)
      assert.ok(
        output.includes(`MCP_RECEIPT:${receipt}`),
        'Model did not receive the HTTP MCP result'
      )
    })
    assert.notEqual(httpTaskId, stdioTaskId, 'The HTTP invocation must use a new conversation')
    await removeServer(control)
    return [stdioTaskId, httpTaskId]
  } finally {
    await probe.close()
  }
}
