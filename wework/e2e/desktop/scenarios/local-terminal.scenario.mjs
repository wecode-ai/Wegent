import { readRequestBody as readJsonBody } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { verifyRuntimeRequestSecurity } from '../modules/runtime-security.mjs'
import { waitForLogPattern } from '../modules/shared.mjs'
import { chooseTaskHarness, TASK_PICKER } from '../modules/composer-picker.mjs'
import {
  openLegacyHarnessSession,
  prepareLegacyKimi,
  resolveHarnessExecutables,
  restoreLegacyHarnessSessions,
  waitForHarnessExit,
} from '../modules/legacy-harness-sessions.mjs'
import {
  assertKimiHistory,
  handleKimiModel,
  prepareKimiModel,
  verifyKimiConversation,
} from '../modules/kimi-conversation.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { testId } from '../modules/plugin-regression-fixture.mjs'
import { readHarnessToolResultOrder } from '../modules/harness-tool-result-order.mjs'
import {
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const CENTRAL_HARNESS_SELECTOR = '[data-testid="central-harness-terminal"]'
const OPEN_CODE_PROMPT = 'Inspect the current project'
const KIMI_PROMPT = 'Inspect the project with Kimi'
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const HARNESS_BIN_DIR = join(REPOSITORY_ROOT, '.github', 'claude-code-cli', 'node_modules', '.bin')
const CLAUDE_PARALLEL_TOOL_PROMPT = 'Run the parallel Claude tool regression'
const CLAUDE_PARALLEL_TOOL_COMPLETION = 'Parallel Claude tools completed'
const CLAUDE_PARALLEL_TOOL_CALLS = [
  {
    id: 'call_00_wework_parallel',
    command: 'true',
    description: 'Complete the first parallel tool immediately',
  },
  {
    id: 'call_01_wework_parallel',
    command: 'sleep 0.4',
    description: 'Complete the second parallel tool last',
  },
  {
    id: 'call_02_wework_parallel',
    command: 'sleep 0.15',
    description: 'Complete the third parallel tool second',
  },
]
const CLAUDE_PARALLEL_TOOL_IDS = CLAUDE_PARALLEL_TOOL_CALLS.map(call => call.id)
const CLAUDE_PARALLEL_INPUT_PATTERN = new RegExp(
  'harness protocol input tool results tool_result_order=' +
    CLAUDE_PARALLEL_TOOL_IDS.map(id => `(?=[^\\n]*${id})`).join('') +
    '[^\\n]*\\n',
  'u'
)
const HARNESS_PROMPT_MATCHERS = [
  { prompt: OPEN_CODE_PROMPT },
  { prompt: CLAUDE_PARALLEL_TOOL_PROMPT },
  { prompt: KIMI_PROMPT, verifyHistory: assertKimiHistory },
]

async function waitForRequests(requests, validate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      validate(requests)
      return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw lastError ?? new Error('Timed out waiting for real harness CLI requests')
}

function assertPromptRequest(requests, prompt, model, protocol) {
  assert.ok(
    requests.some(
      request =>
        request.prompt === prompt && request.model === model && request.protocol === protocol
    ),
    `No real ${model} ${protocol} request contained ${JSON.stringify(prompt)}: ${JSON.stringify(requests)}`
  )
}

function responsesToolOutputIds(body) {
  return (body.input ?? [])
    .filter(item => item?.type === 'function_call_output')
    .map(item => item.call_id)
}

function assertClaudeParallelToolOutputs(body, receivedOrder) {
  const outputIds = responsesToolOutputIds(body)
  assert.deepEqual(
    outputIds,
    receivedOrder,
    'The protocol adapter changed the original Claude tool-result receipt order'
  )
  for (const call of CLAUDE_PARALLEL_TOOL_CALLS) {
    assert.equal(
      outputIds.filter(callId => callId === call.id).length,
      1,
      `${call.id} did not have exactly one Responses tool output`
    )
  }
  assert.equal(
    (body.input ?? []).some(
      item =>
        item?.type === 'function_call_output' &&
        item?.output === 'Tool execution failed before producing a result.'
    ),
    false,
    'Claude Code parallel tool history contained a synthetic failure result'
  )
}

function writeResponsesParallelToolCalls(response) {
  const responseId = 'claude-parallel-tools'
  const events = [responseCreated(responseId)]
  CLAUDE_PARALLEL_TOOL_CALLS.forEach((call, outputIndex) => {
    const itemId = `${responseId}-${outputIndex}`
    const argumentsText = JSON.stringify({
      command: call.command,
      description: call.description,
    })
    events.push(
      {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: {
          id: itemId,
          type: 'function_call',
          call_id: call.id,
          name: 'Bash',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        output_index: outputIndex,
        item_id: itemId,
        delta: argumentsText,
      },
      {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: {
          id: itemId,
          type: 'function_call',
          call_id: call.id,
          name: 'Bash',
          arguments: argumentsText,
        },
      }
    )
  })
  events.push(responseCompleted(responseId))
  writeSse(
    response,
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  )
}

async function waitForSnapshot(control, validate, message, timeoutMs) {
  const startedAt = Date.now()
  let lastSnapshot = null
  while (Date.now() - startedAt < timeoutMs) {
    lastSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
    if (validate(lastSnapshot)) return lastSnapshot
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`${message}: ${JSON.stringify(lastSnapshot)}`)
}

function writeSse(response, events) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  })
  response.end(events.join(''))
}

function writeResponsesText(response, text) {
  const stream = streamingTextEvents('harness-responses', text)
  const events = [
    ...stream.start,
    ...stream.chunks.map((delta, index) => ({
      type: 'response.output_text.delta',
      item_id: stream.itemId,
      output_index: 0,
      content_index: 0,
      delta,
      offset: stream.chunks.slice(0, index).join('').length,
    })),
    ...stream.finish,
  ]
  writeSse(
    response,
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  )
}

async function createLocalProject(control, workspacePath, timeoutMs) {
  await control.command('waitFor', '[data-testid="project-work-button"]', { timeoutMs })
  await control.command('click', '[data-testid="project-work-button"]')
  await control.command('click', '[data-testid="add-local-project-option"]')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', { timeoutMs })
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="local-project-create-dialog"]', { timeoutMs })
  await control.command('fill', '[data-testid="local-project-create-name-input"]', {
    value: 'local-terminal-e2e',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirm-local-project-create-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="project-work-button"]', {
    text: 'local-terminal-e2e',
    timeoutMs,
  })
}

async function configureHarnesses(control, executables, timeoutMs, capturePage) {
  await ensureExperimentalFeaturesEnabled(control)
  await control.command('clickWhenEnabled', testId('settings-button'))
  await control.command('clickWhenEnabled', testId('settings-menu-button'))
  await control.command('clickWhenEnabled', testId('settings-nav-harnesses'))
  await control.command('waitFor', '[data-testid="harness-settings-page"]', { timeoutMs })
  const collapsedSettingsSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.match(collapsedSettingsSnapshot.text, /编码工具/)
  assert.equal(
    collapsedSettingsSnapshot.testIds.some(testId => testId.startsWith('harness-settings-panel-')),
    false,
    'Coding tool settings should start collapsed'
  )
  // A fresh device discovers both conversation and terminal tools without writing overrides.
  await control.command(
    'waitFor',
    '[data-testid="conversation-provider-status-codex"][data-installed="true"]'
  )
  const { localHarnesses } = JSON.parse(await control.command('getAppPreferences', 'body'))
  for (const [id, version] of [
    ['claude_code', executables.claudeCodeVersion],
    ['opencode', executables.openCodeVersion],
    ['kimi_code', executables.kimiCodeVersion],
  ]) {
    assert.equal(localHarnesses.find(item => item.id === id)?.executablePath, null)
    await control.command('waitFor', `[data-testid="harness-settings-${id}"]`, {
      text: version,
      timeoutMs: 18_000,
    })
  }
  await capturePage(control, 'local-harness-01-settings-open.png')
  await control.command('setLocalHarnessExecutablePaths', 'body', {
    value: JSON.stringify({
      opencode: executables.openCodeExecutable,
      claude_code: executables.claudeCodeExecutable,
      kimi_code: executables.kimiCodeExecutable,
    }),
  })
  await control.command('click', '[data-testid="harness-settings-toggle-opencode"]')
  await control.command('waitFor', '[data-testid="harness-executable-path-opencode"]', {
    text: executables.openCodeExecutable,
    timeoutMs,
  })
  assert.equal(
    JSON.parse(await control.command('snapshot', 'body')).testIds.includes(
      'harness-executable-opencode'
    ),
    false,
    'Executable configuration must not expose a command-name text input'
  )
  await control.command('fill', '[data-testid="harness-args-opencode"]', {
    value: `--prompt\n${OPEN_CODE_PROMPT}`,
  })
  await control.command('click', '[data-testid="harness-settings-toggle-claude_code"]')
  await control.command('waitFor', '[data-testid="harness-settings-panel-claude_code"]', {
    timeoutMs,
  })
  await control.command('select', '[data-testid="harness-permission-mode-claude_code"]', {
    value: 'plan',
  })
  await control.command('fill', '[data-testid="harness-args-claude_code"]', {
    value: '--verbose',
  })
  await control.command('fill', '[data-testid="harness-env-claude_code"]', {
    value: 'WEWORK_HARNESS_E2E=claude-settings',
  })
  await capturePage(control, 'local-harness-02-claude-settings.png')
  await control.command('select', '[data-testid="harness-permission-mode-claude_code"]', {
    value: 'default',
  })
  await control.command('click', '[data-testid="harness-settings-toggle-kimi_code"]')
  const kimiSettingsSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.equal(
    kimiSettingsSnapshot.testIds.includes('harness-permission-mode-claude_code'),
    false,
    'Kimi Code must not inherit Claude Code-specific settings'
  )
  assert.ok(
    kimiSettingsSnapshot.testIds.includes('harness-executable-select-kimi_code'),
    'Expanded coding tools should expose the executable file picker'
  )
  await control.command('fill', '[data-testid="harness-args-kimi_code"]', {
    value: `--prompt\n${KIMI_PROMPT}`,
  })
  await control.command('waitFor', '[data-testid="harness-settings-status"]', {
    text: '编码工具设置已自动保存',
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="harness-settings-opencode"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="harness-settings-claude_code"]', {
    text: executables.claudeCodeVersion,
    timeoutMs,
  })
  const startedAt = Date.now()
  let kimiSettingsText = ''
  let kimiExecutablePathText = ''
  const installedHint = /(?:已安装|Installed)/i
  const hasKimiCodeConfigured = () => {
    return (
      kimiSettingsText.includes(executables.kimiCodeVersion) ||
      kimiSettingsText.includes(executables.kimiCodeExecutable) ||
      /\bkimi\b/i.test(kimiExecutablePathText) ||
      /\bkimi\b/i.test(kimiSettingsText) ||
      installedHint.test(kimiSettingsText) ||
      installedHint.test(kimiExecutablePathText)
    )
  }
  while (Date.now() - startedAt < timeoutMs) {
    try {
      kimiSettingsText = await control.command(
        'getText',
        '[data-testid="harness-settings-kimi_code"]'
      )
    } catch {
      kimiSettingsText = ''
    }
    try {
      kimiExecutablePathText = await control.command(
        'getText',
        '[data-testid="harness-executable-path-kimi_code"]'
      )
    } catch {
      if (!kimiExecutablePathText) kimiExecutablePathText = ''
    }
    if (hasKimiCodeConfigured()) {
      break
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  if (!hasKimiCodeConfigured()) {
    throw new Error(
      `Timed out waiting for selector "[data-testid=\"harness-settings-kimi_code\"]" containing version "${executables.kimiCodeVersion}" or path "${executables.kimiCodeExecutable}"`
    )
  }
  await capturePage(control, 'local-harness-03-settings-detected.png')
  await control.command('click', '[data-testid="settings-back-button"]')
  await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]', { timeoutMs })
}

async function openCodingConversation(control, side, capturePage) {
  const right = side === 'right'
  const active = ACTIVE_WORKBENCH_SELECTOR + ' '
  const toggle = testId('toggle-' + side + '-workspace-panel-button')
  await control.command('waitFor', toggle, { visible: true })
  if ((await control.command('getAttribute', toggle, { value: 'aria-pressed' })) === 'false') {
    await control.command('clickWhenEnabled', toggle)
  }
  if (!right) {
    await control.command('clickWhenEnabled', active + testId('workspace-terminal-new-tab-button'))
  }
  const menu = testId(right ? 'right-workspace-launcher' : 'workspace-terminal-new-tab-menu') + ' '
  await control.command(
    'waitFor',
    menu + testId(right ? 'right-workspace-terminal-option' : 'workspace-add-terminal-option'),
    { visible: true }
  )
  await capturePage(
    control,
    right ? 'local-harness-22b-right-menu.png' : 'local-harness-18b-bottom-menu.png'
  )
  await control.command('clickWhenEnabled', menu + testId('workspace-add-harness-option'))
  const empty = active + testId('desktop-empty-composer-frame') + ' '
  await control.command('waitFor', empty + testId('chat-message-input'), { visible: true })
  await control.command('waitFor', empty + TASK_PICKER, { visible: true })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        testId('harness-session-picker') + ', ' + active + CENTRAL_HARNESS_SELECTOR
      )
    ),
    0,
    'A new coding conversation must open the shared chat composer'
  )
  if (right) {
    const split = testId('workbench-split-layout')
    const previous = split + ' section[data-focused="false"] '
    await control.command(
      'waitFor',
      previous + '[data-workbench-pane-host^="runtime:"] ' + testId('message-assistant'),
      { visible: true }
    )
    await control.command(
      'waitFor',
      split +
        ' section[data-focused="true"] [data-workbench-pane-host^="blank:"] ' +
        testId('chat-message-input'),
      { visible: true }
    )
    await control.command('waitFor', previous + testId('right-workspace-launcher'), {
      visible: false,
    })
  }
}

async function approveClaudeTools(control, calls, timeoutMs) {
  const allow = testId('request-user-input-option-__mcp_approval-0') + ':enabled'
  const card = `${ACTIVE_WORKBENCH_SELECTOR} ${testId('request-user-input-card')}`
  const question = testId('request-user-input-question-__mcp_approval')
  // The front card can change between control commands. Match and approve in one action.
  const pending = new Set(
    calls.map(({ command, description }) => `Bash\n${command}\ndescription: ${description}`)
  )
  while (pending.size) {
    const text = await control.command('clickDescendantInElementWithText', card, {
      exactText: { selector: question, oneOf: [...pending] },
      target: allow,
      visible: true,
      timeoutMs,
    })
    assert.ok(pending.delete(text), `Unexpected or duplicate Claude tool approval: ${text}`)
  }
}

async function startClaudeConversation({
  control,
  harnessId,
  model,
  prompt,
  timeoutMs,
  capturePage,
  runtimeMenuScreenshot,
  modelMenuScreenshot,
  readyScreenshot,
}) {
  await chooseTaskHarness(control, ACTIVE_WORKBENCH_SELECTOR, harnessId, timeoutMs, async () => {
    await control.command('waitFor', testId('workbench-harness-option-codex'), {
      visible: true,
      timeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', testId('workbench-harness-setup-codex'))),
      0,
      'Configured Codex must appear only as a runnable tool alongside Claude Code'
    )
    await capturePage(control, runtimeMenuScreenshot)
  })
  await control.command(
    'waitFor',
    `[data-testid^="workbench-harness-model-option-${harnessId}-"]`,
    {
      visible: true,
      text: model,
      timeoutMs,
    }
  )
  await capturePage(control, modelMenuScreenshot)
  await control.command(
    'clickDescendantInElementWithText',
    `[data-testid^="workbench-harness-model-option-${harnessId}-"]`,
    {
      text: model,
      target: 'span',
      timeoutMs,
      visible: true,
    }
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workbench-harness-model-selector"]`,
    {
      text: model,
      timeoutMs,
      visible: true,
    }
  )
  const composerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"]`
  await control.command('fill', composerSelector, { value: prompt })
  await capturePage(control, readyScreenshot)
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
    { timeoutMs }
  )
}

async function verifyMacKeybindings(control, timeoutMs) {
  if (process.platform !== 'darwin') return

  const terminalSelector =
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-terminal-window"] ` +
    '[data-testid="embedded-local-terminal"]'
  const terminalTextareaSelector = `${terminalSelector} .xterm-helper-textarea`
  const terminalLineSelector = `${terminalSelector} .xterm-accessibility-tree [role="listitem"]`

  await control.command('waitFor', terminalLineSelector, { timeoutMs })
  await control.command('terminalInput', terminalSelector, { value: 'bindkey -e\r' })

  await control.command('terminalInput', terminalSelector, { value: 'echo option-left omega' })
  await control.command('press', terminalTextareaSelector, { key: 'Alt+ArrowLeft' })
  await control.command('terminalInput', terminalSelector, { value: 'X\r' })
  await control.command('waitFor', terminalLineSelector, {
    text: 'option-left Xomega',
    timeoutMs,
  })

  await control.command('terminalInput', terminalSelector, { value: 'echo option-right omega' })
  await control.command('terminalInput', terminalSelector, { value: '\x01' })
  await control.command('press', terminalTextareaSelector, { key: 'Alt+ArrowRight' })
  await control.command('terminalInput', terminalSelector, { value: 'X\r' })
  await control.command('waitFor', terminalLineSelector, {
    text: 'Xoption-right omega',
    timeoutMs,
  })

  await control.command('terminalInput', terminalSelector, { value: 'X=WRONG\r' })
  await control.command('terminalInput', terminalSelector, { value: 'echo noop' })
  await control.command('press', terminalTextareaSelector, { key: 'Meta+ArrowLeft' })
  await control.command('terminalInput', terminalSelector, { value: 'X=RIGHT;\r' })
  await control.command('terminalInput', terminalSelector, {
    value: 'echo "<command-left:$X>"\r',
  })
  await control.command('waitFor', terminalLineSelector, {
    text: '<command-left:RIGHT>',
    timeoutMs,
  })

  await control.command('terminalInput', terminalSelector, { value: 'X=WRONG\r' })
  await control.command('terminalInput', terminalSelector, { value: 'echo' })
  await control.command('terminalInput', terminalSelector, { value: '\x01' })
  await control.command('press', terminalTextareaSelector, { key: 'Meta+ArrowRight' })
  await control.command('terminalInput', terminalSelector, { value: ';X=RIGHT\r' })
  await control.command('terminalInput', terminalSelector, {
    value: 'echo "<command-right:$X>"\r',
  })
  await control.command('waitFor', terminalLineSelector, {
    text: '<command-right:RIGHT>',
    timeoutMs,
  })
}

async function verifyHarnessWorkbenchChrome({
  control,
  title,
  timeoutMs,
  captureWorkbench,
  screenshot,
  verifyMacKeybindings: shouldVerifyMacKeybindings = false,
}) {
  const titleSelector = '[data-testid="workbench-pane-task-title"]'
  const rightPanelToggleSelector = '[data-testid="toggle-right-workspace-panel-button"]'
  const rightPanelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel"]`
  const rightPanelLauncherSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-launcher"]`
  const bottomPanelToggleSelector = '[data-testid="toggle-bottom-workspace-panel-button"]'
  const bottomPanelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="bottom-workspace-panel"]`

  await control.command('waitFor', titleSelector, {
    text: title,
    timeoutMs,
  })
  await control.command('waitFor', rightPanelToggleSelector, {
    timeoutMs,
  })
  await control.command('waitFor', bottomPanelToggleSelector, {
    timeoutMs,
  })

  await control.command('click', rightPanelToggleSelector)
  await control.command('waitFor', rightPanelLauncherSelector, { timeoutMs })
  const rightPanelSnapshot = JSON.parse(await control.command('snapshot', rightPanelSelector))
  assert.ok(
    !rightPanelSnapshot.testIds.includes('right-workspace-chat-option'),
    `${title} exposed the Codex-only side chat action`
  )
  assert.ok(
    !rightPanelSnapshot.testIds.includes('right-workspace-chat-panel'),
    `${title} exposed a Codex-only side chat`
  )

  await control.command('click', bottomPanelToggleSelector)
  await control.command('waitFor', bottomPanelSelector, {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="workspace-terminal-window"]', {
    timeoutMs,
  })
  assert.equal(
    await control.command('getAttribute', bottomPanelSelector, {
      value: 'aria-hidden',
    }),
    'false',
    `${title} did not open the bottom workspace panel`
  )
  const bottomPanelClass = await control.command('getAttribute', bottomPanelSelector, {
    value: 'class',
  })
  const bottomPanelInlineStyle = await control.command('getAttribute', bottomPanelSelector, {
    value: 'style',
  })
  assert.match(
    bottomPanelClass,
    /(?:^|\s)pointer-events-auto(?:\s|$)/,
    `${title} did not make the open bottom workspace panel interactive`
  )
  assert.match(
    bottomPanelInlineStyle,
    /height:\s*(?!0(?:px)?[;"\s])\d+(?:\.\d+)?px/,
    `${title} did not assign an open bottom-panel height`
  )
  const [bottomPanelMetrics] = JSON.parse(
    await control.command('getElementMetrics', bottomPanelSelector)
  )
  assert.ok(bottomPanelMetrics.width > 0, `${title} opened a zero-width bottom workspace panel`)
  assert.ok(
    bottomPanelMetrics.height >= 220,
    `${title} opened an undersized bottom workspace panel`
  )
  assert.ok(
    bottomPanelMetrics.scrollHeight > 0,
    `${title} opened a bottom workspace panel without content`
  )
  if (shouldVerifyMacKeybindings) {
    await verifyMacKeybindings(control, timeoutMs)
  }
  await captureWorkbench(control, screenshot)

  if (shouldVerifyMacKeybindings) {
    const key = process.platform === 'win32' ? 'Control+J' : 'Meta+J'
    const terminalInput = `${bottomPanelSelector} [data-testid="embedded-local-terminal"] .xterm-helper-textarea`
    await control.command('waitFor', terminalInput, { timeoutMs: 5_000 })
    await control.command('nativePress', terminalInput, { key })
    await control.command('waitFor', `${bottomPanelSelector}[aria-hidden="true"]`, {
      timeoutMs: 5_000,
    })
    await control.command('nativePress', bottomPanelToggleSelector, { key })
    await control.command('waitFor', `${bottomPanelSelector}[aria-hidden="false"]`, {
      timeoutMs: 5_000,
    })
  }
  await control.command('click', bottomPanelToggleSelector)
  await control.command('click', rightPanelToggleSelector)
}

export async function createDesktopScenario({
  captureScreenshot,
  checkpoint,
  measureCheckpoint,
  executorHome,
  homePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  workspacePath,
  resultDir,
}) {
  const includeLegacy = checkpoint !== 'local-harness-chat'
  const includeChat = checkpoint !== 'local-harness-legacy'
  const executables = includeLegacy ? await resolveHarnessExecutables(HARNESS_BIN_DIR) : null
  const harnessModelRequests = []
  let claudeToolResultOrder = null
  const capturePage = (control, name) => captureScreenshot(control, name, 'body')
  const captureWorkbench = (control, name) =>
    captureScreenshot(control, name, ACTIVE_WORKBENCH_SELECTOR)

  async function verifyLegacy(control) {
    await Promise.all([
      configureHarnesses(control, executables, uiTimeoutMs, capturePage),
      prepareLegacyKimi(control, {
        homePath,
        workspacePath,
        executable: executables.kimiCodeExecutable,
        timeoutMs: modelResponseTimeoutMs,
      }),
    ])
    await capturePage(control, 'local-harness-04-previous-sessions.png')
    await verifyLegacyKimi(control)
    await verifyLegacyOpenCode(control)
  }

  async function returnToComposer(control) {
    await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]', {
      timeoutMs: uiTimeoutMs,
    })
  }

  async function verifyLegacyKimi(control) {
    await openLegacyHarnessSession(control, 'kimi_code')
    // This waits for a real CLI lifecycle, including cold startup and shutdown.
    // Kimi 0.35.0 permits 8s of cleanup, 10s of stdio drain and 2s of exit grace.
    const completedKimiSessionId = await waitForHarnessExit(
      control,
      'kimi_code',
      workbenchReadyTimeoutMs
    )
    await control.command('waitFor', CENTRAL_HARNESS_SELECTOR, { timeoutMs: uiTimeoutMs })
    await captureWorkbench(control, 'local-harness-13-kimi-code-running.png')
    await verifyHarnessWorkbenchChrome({
      control,
      title: 'Kimi Code',
      timeoutMs: uiTimeoutMs,
      captureWorkbench: capturePage,
      screenshot: 'local-harness-14-kimi-code-workbench-panels.png',
    })
    await waitForRequests(
      harnessModelRequests,
      requests => assertPromptRequest(requests, KIMI_PROMPT, 'kimi-k3', 'chat'),
      uiTimeoutMs
    )

    await returnToComposer(control)
    await control.command(
      'click',
      `[data-testid="local-harness-session-row-${completedKimiSessionId}"]`
    )
    await control.command('waitFor', `${CENTRAL_HARNESS_SELECTOR} .xterm-accessibility-tree`, {
      text: 'Local harness CLI reply',
      timeoutMs: uiTimeoutMs,
    })

    await returnToComposer(control)
  }

  async function verifyLegacyOpenCode(control) {
    await openLegacyHarnessSession(control, 'opencode')
    await captureWorkbench(control, 'local-harness-07-opencode-running.png')

    const harnessSnapshot = JSON.parse(await control.command('snapshot', 'body'))
    assert.ok(
      harnessSnapshot.testIds.includes('central-harness-terminal'),
      'OpenCode did not replace the central message area'
    )
    assert.ok(
      !harnessSnapshot.testIds.includes('desktop-empty-composer-frame'),
      'The empty message area remained visible behind OpenCode'
    )
    await waitForRequests(
      harnessModelRequests,
      requests => assertPromptRequest(requests, OPEN_CODE_PROMPT, 'kimi-k3', 'chat'),
      // The terminal mounts before OpenCode finishes its real CLI cold startup.
      workbenchReadyTimeoutMs
    )
    await captureWorkbench(control, 'local-harness-08a-opencode-request-received.png')

    await returnToComposer(control)
    await openLegacyHarnessSession(control, 'opencode')
    await captureWorkbench(control, 'local-harness-09-opencode-restored.png')
    const restoredTerminalSnapshot = JSON.parse(await control.command('snapshot', 'body'))
    assert.ok(
      restoredTerminalSnapshot.testIds.includes('central-harness-close-button'),
      'The restored workspace terminal must expose a close action'
    )
    await verifyHarnessWorkbenchChrome({
      control,
      title: 'OpenCode',
      timeoutMs: uiTimeoutMs,
      captureWorkbench: capturePage,
      screenshot: 'local-harness-08-opencode-workbench-panels.png',
      verifyMacKeybindings: true,
    })
    await returnToComposer(control)
  }

  async function verifyChat(control) {
    await startClaudeConversation({
      control,
      harnessId: 'claude_code',
      model: 'Desktop E2E DeepSeek Pro Vision Main',
      prompt: CLAUDE_PARALLEL_TOOL_PROMPT,
      timeoutMs: uiTimeoutMs,
      capturePage,
      runtimeMenuScreenshot: 'local-harness-15-claude-code-runtime-menu.png',
      modelMenuScreenshot: 'local-harness-16-claude-code-model-menu.png',
      readyScreenshot: 'local-harness-17-claude-code-ready.png',
    })
    // The CLI must reach the model before the UI can show any tool approvals.
    await waitForRequests(
      harnessModelRequests,
      requests =>
        assertPromptRequest(requests, CLAUDE_PARALLEL_TOOL_PROMPT, 'deepseek-v4-pro', 'responses'),
      modelResponseTimeoutMs
    )
    await approveClaudeTools(control, CLAUDE_PARALLEL_TOOL_CALLS, uiTimeoutMs)
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      { text: CLAUDE_PARALLEL_TOOL_COMPLETION, timeoutMs: modelResponseTimeoutMs }
    )
    await waitForRequests(
      harnessModelRequests,
      requests => {
        assert.ok(
          requests.some(
            request =>
              request.prompt === CLAUDE_PARALLEL_TOOL_PROMPT &&
              request.model === 'deepseek-v4-pro' &&
              request.protocol === 'responses' &&
              JSON.stringify(request.toolOutputIds) === JSON.stringify(claudeToolResultOrder)
          ),
          `Claude Code did not return the expected parallel tool outputs: ${JSON.stringify(requests)}`
        )
      },
      uiTimeoutMs
    )
    const claudeConversationSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.includes('message-assistant') &&
        !snapshot.testIds.includes('pause-response-button') &&
        !snapshot.testIds.includes('thinking-indicator'),
      'Claude Code ordinary turn did not settle',
      uiTimeoutMs
    )
    await captureWorkbench(control, 'local-harness-18-claude-code-conversation.png')
    assert.ok(
      !claudeConversationSnapshot.testIds.includes('central-harness-terminal'),
      'Claude Code still replaced the ordinary conversation with a terminal'
    )
    assert.ok(
      claudeConversationSnapshot.testIds.includes('message-assistant'),
      'Claude Code did not render its response in the ordinary conversation'
    )
    assert.ok(
      !claudeConversationSnapshot.testIds.includes('fork-runtime-task-button'),
      'Claude Code exposed the Codex-only task fork action'
    )
    await openCodingConversation(control, 'bottom', capturePage)
    await verifyKimiConversation(control, {
      executorHome,
      modelResponseTimeoutMs,
      uiTimeoutMs,
      capturePage,
    })
    await openCodingConversation(control, 'right', capturePage)
    await capturePage(control, 'local-harness-23-split-chat.png')
  }

  return {
    appEnvironment: {
      // The native panel shortcut needs an active macOS window with terminal focus.
      WEWORK_E2E_BACKGROUND_WINDOW: '0',
      WEGENT_HARNESS_PROTOCOL_DIAGNOSTICS: '1',
    },
    async prepareApp({ appEnvironment, control }) {
      if (process.platform === 'win32') appEnvironment.WEWORK_E2E_RUNTIME_USERPROFILE = homePath
      if (includeChat) await prepareKimiModel(control, join(homePath, '.kimi-code'))
      appEnvironment.PATH = [HARNESS_BIN_DIR, appEnvironment.PATH ?? process.env.PATH]
        .filter(Boolean)
        .join(delimiter)
    },
    async handleHttp(request, response, url) {
      if (await handleKimiModel(request, response, url)) return true
      if (request.method !== 'POST') return false
      if (!['/v1/chat/completions', '/v1/responses'].includes(url.pathname)) return false

      const body = await readJsonBody(request)
      const expected =
        body.model === 'kimi-k3'
          ? { path: '/v1/chat/completions', protocol: 'chat' }
          : body.model === 'deepseek-v4-pro'
            ? { path: '/v1/responses', protocol: 'responses' }
            : null
      assert.ok(expected, `Unexpected harness upstream model: ${body.model}`)
      assert.equal(url.pathname, expected.path, `${body.model} reached the wrong protocol endpoint`)
      assert.equal(body.stream, true, `${body.model} was not streamed`)
      assert.equal(
        request.headers.authorization,
        'Bearer wework-e2e-test-key',
        `${body.model} did not receive the configured authentication`
      )
      const serializedBody = JSON.stringify(body)
      const toolOutputIds = responsesToolOutputIds(body)
      const match = HARNESS_PROMPT_MATCHERS.findLast(({ prompt }) =>
        serializedBody.includes(prompt)
      )
      match?.verifyHistory?.(body.messages)
      harnessModelRequests.push({
        model: body.model,
        protocol: expected.protocol,
        prompt: match?.prompt ?? 'auxiliary',
        toolOutputIds,
      })

      if (expected.protocol === 'chat') {
        writeSse(response, [
          `data: ${JSON.stringify({
            id: 'harness-chat',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'Local harness CLI reply' },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'harness-chat',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ])
        return true
      }

      if (serializedBody.includes(CLAUDE_PARALLEL_TOOL_PROMPT)) {
        if (toolOutputIds.length === 0) {
          assert.ok(
            body.tools?.some(tool => tool?.name === 'Bash'),
            'Claude Code did not advertise the Bash tool'
          )
          writeResponsesParallelToolCalls(response)
        } else {
          const log = await waitForLogPattern(
            join(resultDir, 'executor.log'),
            CLAUDE_PARALLEL_INPUT_PATTERN,
            { timeoutMs: uiTimeoutMs }
          )
          claudeToolResultOrder = readHarnessToolResultOrder(log, CLAUDE_PARALLEL_TOOL_IDS)
          assert.ok(claudeToolResultOrder, 'The original Claude tool receipts were not recorded')
          assertClaudeParallelToolOutputs(body, claudeToolResultOrder)
          writeResponsesText(response, CLAUDE_PARALLEL_TOOL_COMPLETION)
        }
        return true
      }

      writeResponsesText(response, 'Local harness CLI reply')
      return true
    },

    async verify(control) {
      await verifyRuntimeRequestSecurity(
        control,
        await control.command('getLocationOrigin', 'body')
      )
      if (includeLegacy) await restoreLegacyHarnessSessions(control, workspacePath)
      await createLocalProject(control, workspacePath, uiTimeoutMs)
      if (checkpoint === 'local-harness-legacy') return verifyLegacy(control)
      if (checkpoint === 'local-harness-chat') {
        await ensureExperimentalFeaturesEnabled(control)
        return verifyChat(control)
      }
      await measureCheckpoint('local-harness-legacy', () => verifyLegacy(control))
      await measureCheckpoint('local-harness-chat', () => verifyChat(control))
    },

    diagnostics() {
      return {
        ...executables,
        harnessModelRequests,
        claudeToolResultOrder,
      }
    },
  }
}
