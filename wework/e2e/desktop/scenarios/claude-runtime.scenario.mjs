import { readRequestBody as readJson } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createClaudeCliAlias,
  localHarnessCliPath,
  localHarnessCliVersion,
} from '../modules/local-harness-cli.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { TASK_PICKER, chooseTaskHarness } from '../modules/composer-picker.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { verifyHandoffArchive } from '../modules/handoff-archive.mjs'
import { createDeepSupervisorReview } from '../modules/supervisor-deep-runtime.mjs'
import { createSharedSkillRuntime } from '../modules/shared-skill-runtime.mjs'
import {
  CLOUD_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_NAME,
  WORKBENCH_READY_TIMEOUT_MS,
} from '../modules/shared.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { createConcurrentClaudeHomes } from '../modules/concurrent-claude-homes.mjs'
import { createRemoteIssueDispatch } from '../modules/remote-issue-dispatch.mjs'
import { createRemoteOpenCodeIssue } from './remote-opencode-issue.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  codexRequestKind,
  handleModelMaintenanceRequest,
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const ACTIVE_WORKSPACE_TAB_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'
const ACTIVE_WORKSPACE_WORKBENCH_SELECTOR = `${ACTIVE_WORKSPACE_TAB_SELECTOR} ${ACTIVE_WORKBENCH_SELECTOR}`
const COMPOSER_SELECTOR = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
const ACTIVE_PROJECT_WORK_BUTTON = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="project-work-button"]`
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CLAUDE_BINARY = localHarnessCliPath(
  join(REPOSITORY_ROOT, '.github', 'claude-code-cli', 'node_modules', '.bin'),
  'claude'
)
const MODEL_LABEL = 'Desktop E2E DeepSeek Pro Vision Main'
const REMOTE_MODEL_LABEL = 'gpt-6-astra'
const LOCAL_INITIAL_PROMPT =
  'WEWORK_CLAUDE_LOCAL_INITIAL: create the requested local verification file.'
const LOCAL_INITIAL_COMPLETION = 'WEWORK_CLAUDE_LOCAL_INITIAL_COMPLETE'
const LOCAL_FOLLOW_UP_PROMPT =
  'WEWORK_CLAUDE_LOCAL_FOLLOW_UP: confirm the previous local operation remains in context.'
const LOCAL_FOLLOW_UP_COMPLETION = 'WEWORK_CLAUDE_LOCAL_FOLLOW_UP_COMPLETE'
const LOCAL_HANDOFF_TO_CODEX_PROMPT =
  'WEWORK_HANDOFF_TO_CODEX: continue reviewing the prior Claude Code task in Codex.'
const LOCAL_HANDOFF_TO_CODEX_COMPLETION = 'WEWORK_HANDOFF_TO_CODEX_COMPLETE'
const RETURN_TO_CLAUDE_PROMPT = 'Resume the same review in Claude Code after the tool change.'
const RETURN_TO_CLAUDE_REPLY = 'CLAUDE_RETURN_COMPLETE'
const RETURN_FOLLOW_UP_PROMPT = 'Confirm the previous review after returning to Claude Code.'
const RETURN_FOLLOW_UP_REPLY = 'CLAUDE_RETURN_FOLLOW_UP_COMPLETE'
const REVISED_FOLLOW_UP = 'Revisit the conclusions from the prior agent and summarize them.'
const REVISED_FOLLOW_UP_REPLY = 'CLAUDE_REVISED_FOLLOW_UP_COMPLETE'
const LOCAL_CANCELLATION_PROMPT =
  'WEWORK_CLAUDE_LOCAL_CANCELLATION: wait until this response is stopped.'
const LOCAL_CANCELLATION_COMPLETION = 'WEWORK_CLAUDE_LOCAL_CANCELLATION_LATE_COMPLETE'
const REMOTE_CANCELLATION_PROMPT = 'WEWORK_CLAUDE_REMOTE_CANCELLATION: wait until stopped.'
const REMOTE_CANCELLATION_COMPLETION = 'WEWORK_CLAUDE_REMOTE_CANCELLATION_LATE_COMPLETE'
const REMOTE_INITIAL_PROMPT =
  'WEWORK_CLAUDE_REMOTE_INITIAL: create the requested remote verification file.'
const REMOTE_INITIAL_COMPLETION = 'WEWORK_CLAUDE_REMOTE_INITIAL_COMPLETE'
const REMOTE_FOLLOW_UP_PROMPT =
  'WEWORK_CLAUDE_REMOTE_FOLLOW_UP: confirm the previous remote operation remains in context.'
const REMOTE_FOLLOW_UP_COMPLETION = 'WEWORK_CLAUDE_REMOTE_FOLLOW_UP_COMPLETE'
const LOCAL_ARTIFACT = 'claude-local-e2e.txt'
const LOCAL_ARTIFACT_CONTENT = 'WEWORK_CLAUDE_LOCAL_ARTIFACT'
const REMOTE_ARTIFACT = 'claude-remote-e2e.txt'
const REMOTE_ARTIFACT_CONTENT = 'WEWORK_CLAUDE_REMOTE_ARTIFACT'

function assertNativeHandoffGoal(body, objective) {
  // Claude Code consumes /goal locally before the model sees the request.
  const texts = body.input
    .filter(item => item.role === 'user')
    .flatMap(item => item.content)
    .filter(block => block.type === 'input_text')
    .map(block => block.text.trim())
  const command = texts.find(text => text.startsWith('<command-name>/goal</command-name>'))
  assert.ok(
    command?.endsWith(`<command-args>${objective}</command-args>`),
    'Incorrect Goal arguments'
  )
  assert.ok(texts.includes(`<local-command-stdout>Goal set: ${objective}</local-command-stdout>`))
  assert.ok(
    texts.some(text =>
      text.startsWith(`A session-scoped Stop hook is now active with condition: "${objective}".`)
    ),
    'Claude must activate the native Stop hook for the original Goal'
  )
  const history = texts.filter(text => text.includes('<wework_portable_handoff from="codex"'))
  assert.equal(history.length, 1, 'Claude must receive the handoff history exactly once')
  assert.ok(history[0].includes(LOCAL_HANDOFF_TO_CODEX_COMPLETION))

  // The Stop evaluation replays the transcript, including the original command.
  const marker = `\n\nCondition: ${objective}\n\nARGUMENTS: `
  const evaluation = texts.find(text => text.includes(marker))
  return evaluation && JSON.parse(evaluation.slice(evaluation.indexOf(marker) + marker.length))
}

function sse(response, events) {
  response.writeHead(200, {
    'cache-control': 'no-cache',
    'content-type': 'text/event-stream; charset=utf-8',
  })
  response.end(
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  )
}

function writeText(response, id, text) {
  const stream = streamingTextEvents(id, text)
  sse(response, [
    ...stream.start,
    ...stream.chunks.map(delta => ({
      type: 'response.output_text.delta',
      item_id: stream.itemId,
      output_index: 0,
      content_index: 0,
      delta,
    })),
    ...stream.finish,
  ])
}

function writeBashToolCall(response, id, callId, command) {
  writeToolCall(response, id, callId, 'Bash', {
    command,
    description: 'Create the Claude Code desktop E2E verification artifact',
  })
}

function writeToolCall(response, id, callId, name, input) {
  const argumentsText = JSON.stringify(input)
  sse(response, [
    responseCreated(id),
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        id: `${id}-item`,
        type: 'function_call',
        call_id: callId,
        name,
      },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: `${id}-item`,
      delta: argumentsText,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: `${id}-item`,
        type: 'function_call',
        call_id: callId,
        name,
        arguments: argumentsText,
      },
    },
    responseCompleted(id),
  ])
}

async function waitFor(condition, message, timeoutMs) {
  const startedAt = Date.now()
  let lastError = null
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const result = await condition()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw lastError ?? new Error(message)
}

async function waitForNewTaskRow(control, knownRows, timeoutMs) {
  let rowTestId = null
  await waitFor(
    async () => {
      const snapshot = JSON.parse(await control.command('snapshot', 'body'))
      rowTestId = snapshot.testIds.find(
        testId => testId.startsWith('runtime-local-task-row-') && !knownRows.has(testId)
      )
      return Boolean(rowTestId)
    },
    'Claude Code did not create a runtime task row',
    timeoutMs
  )
  return rowTestId
}

async function waitForTaskIdle(control, taskRowTestId, timeoutMs) {
  const taskId = taskRowTestId.slice('runtime-local-task-row-'.length)
  const startedAt = Date.now()
  let stableSince = null
  let lastStatus = null
  let lastError = null
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const snapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
      )
      lastStatus = snapshot.pane?.status ?? null
      const ready =
        snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
        lastStatus?.isBusy === false &&
        lastStatus.canSendQueuedMessage === true
      if (ready) {
        stableSince ??= Date.now()
        if (Date.now() - stableSince >= 500) return
      } else {
        stableSince = null
      }
    } catch (error) {
      stableSince = null
      lastError = error
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw (
    lastError ??
    new Error(
      `Claude Code task ${taskId} did not become ready for follow-up: ${JSON.stringify(lastStatus)}`
    )
  )
}

async function configureClaude(control, executablePath, version, timeoutMs) {
  await ensureExperimentalFeaturesEnabled(control)
  await control.command('click', '[data-testid="settings-button"]')
  await control.command('click', '[data-testid="settings-menu-button"]')
  await control.command('waitFor', '[data-testid="settings-nav-harnesses"]', { timeoutMs })
  await control.command('click', '[data-testid="settings-nav-harnesses"]')
  await control.command('waitFor', '[data-testid="harness-settings-page"]', { timeoutMs })
  await control.command('setLocalHarnessExecutablePaths', 'body', {
    value: JSON.stringify({ claude_code: executablePath }),
  })
  await control.command('waitFor', '[data-testid="harness-settings-claude_code"]', {
    text: version,
    timeoutMs,
  })
  await control.command('click', '[data-testid="settings-back-button"]')
}

async function createLocalProject(control, workspacePath, timeoutMs) {
  await control.command('waitFor', ACTIVE_PROJECT_WORK_BUTTON, { timeoutMs, visible: true })
  await control.command('click', ACTIVE_PROJECT_WORK_BUTTON)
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
    value: 'claude-local-runtime-e2e',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirm-local-project-create-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', ACTIVE_PROJECT_WORK_BUTTON, {
    text: 'claude-local-runtime-e2e',
    timeoutMs,
    visible: true,
  })
}

async function createRemoteProject(control, workspacePath, timeoutMs, captureScreenshot) {
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="standalone-remote-device-select"]', {
    timeoutMs,
  })
  await control.command('fill', '[data-testid="standalone-remote-device-select"]', {
    value: 'wework-e2e-cloud-device',
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-existing"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', { timeoutMs })
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid^="project-row-"]', {
    text: 'claude-remote-workspace',
    stableMs: 1000,
    timeoutMs,
    visible: true,
  })
  await control.command(
    'clickDescendantInElementWithText',
    '[data-testid^="project-row-"]:has([data-testid^="project-device-status-"])',
    {
      text: 'claude-remote-workspace',
      target: '[data-testid="project-new-conversation-button"]',
      timeoutMs,
    }
  )
  await control.command('waitFor', ACTIVE_PROJECT_WORK_BUTTON, {
    text: 'claude-remote-workspace',
    stableMs: 300,
    timeoutMs,
    visible: true,
  })
  await control.command('waitFor', COMPOSER_SELECTOR, {
    stableMs: 300,
    timeoutMs,
    visible: true,
  })
  await captureScreenshot(control, 'claude-runtime-remote-project-selected.png')
}

const TASK_MODEL_BUTTON = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} ${TASK_PICKER}`
const TASK_MODEL_MENU = '[data-testid="model-selector-menu"]'
const TASK_TOOL_LIST = `${TASK_MODEL_MENU} [data-testid="workbench-harness-selector"]`
const CLAUDE_TOOL = '[data-testid="workbench-harness-option-claude_code"]'
const CODEX_TOOL = '[data-testid="workbench-harness-option-codex"]'

async function openTaskModelMenu(control, tool, timeoutMs) {
  await control.command('clickWhenEnabled', TASK_MODEL_BUTTON, { visible: true, timeoutMs })
  await control.command('waitFor', `${TASK_TOOL_LIST} button[aria-pressed="true"]`, {
    text: tool,
    visible: true,
    timeoutMs,
  })
  const triggerText = await control.command('getText', TASK_MODEL_BUTTON)
  const [executor, ...model] = triggerText.split('·')
  assert.equal(executor.trim(), tool, 'The footer must identify the selected executor')
  assert.ok(model.join('').trim(), 'The footer must also identify the selected model')
}

async function switchToClaude(control, timeoutMs) {
  const pickerBounds = async () => {
    const metrics = JSON.parse(
      await control.command(
        'getElementMetrics',
        `${TASK_MODEL_MENU}, [data-testid="workbench-agent-tabs"]`
      )
    )
    assert.equal(metrics.length, 2)
    return metrics.map(({ clientHeight, top, left, height }) => ({
      clientHeight,
      top,
      left,
      height,
    }))
  }
  // Flex rows can have fractional heights while clientHeight is rounded. Read the animated scale directly.
  await waitFor(
    async () => {
      const transform = await control.command('getComputedStyleValue', TASK_MODEL_MENU, {
        value: 'transform',
      })
      return transform === 'none' || transform === 'matrix(1, 0, 0, 1, 0, 0)'
    },
    'The executor list did not settle after opening the model picker',
    timeoutMs
  )
  const originalBounds = await pickerBounds()
  await control.command('clickWhenEnabled', CLAUDE_TOOL, { timeoutMs })
  await control.command('waitFor', `${CLAUDE_TOOL}[aria-pressed="true"]`, {
    visible: true,
    timeoutMs,
  })
  const currentBounds = await pickerBounds()
  for (const [i, bounds] of currentBounds.entries()) {
    assert.equal(bounds.clientHeight, originalBounds[i].clientHeight)
    assert.equal(bounds.height, originalBounds[i].height)
    assert.ok(
      Math.abs(bounds.top - originalBounds[i].top) < 1 &&
        Math.abs(bounds.left - originalBounds[i].left) < 1,
      'Switching executors moved the picker or its executor list'
    )
  }
}

async function selectClaudeRuntime(control, modelLabel, timeoutMs) {
  await chooseTaskHarness(control, ACTIVE_WORKSPACE_WORKBENCH_SELECTOR, 'claude_code', timeoutMs)
  await selectClaudeModel(control, modelLabel, timeoutMs)
}

async function selectClaudeHandoff(control, timeoutMs, cancelWith) {
  // Activating a background window during nativePress can dismiss the open popover.
  if (cancelWith === 'keyboard') await control.command('focusMainWindow', 'body')
  await openTaskModelMenu(control, 'Codex', timeoutMs)
  await switchToClaude(control, timeoutMs)
  // Cancel by keyboard and pointer, checking the picker geometry at both widths.
  if (cancelWith === 'keyboard') {
    await control.command('waitFor', CODEX_TOOL, { visible: true, enabled: true, timeoutMs })
    await control.command('nativePress', CODEX_TOOL, { key: 'Enter', timeoutMs })
  } else {
    await control.command('clickWhenEnabled', CODEX_TOOL, { timeoutMs })
  }
  await control.command('waitFor', `${CODEX_TOOL}[aria-pressed="true"]`, {
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
    visible: false,
    timeoutMs,
  })
  await control.command('clickWhenEnabled', CLAUDE_TOOL, { timeoutMs })
  await control.command('waitFor', `${CLAUDE_TOOL}[aria-pressed="true"]`, {
    visible: true,
    timeoutMs,
  })
  await selectClaudeModel(control, MODEL_LABEL, timeoutMs)
  await control.command('waitFor', TASK_TOOL_LIST, { visible: false, timeoutMs })
}

async function selectClaudeModel(control, modelLabel, timeoutMs) {
  // Grouped model options can start below the viewport. Scroll the option into view before clicking.
  await control.command(
    'clickElementWithText',
    '[data-testid^="workbench-harness-model-option-claude_code-"]',
    {
      text: modelLabel,
      timeoutMs,
      visible: true,
    }
  )
  await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs, visible: true })
}

async function sendHandoffMessage(control, message, timeoutMs) {
  await control.command('fill', COMPOSER_SELECTOR, { value: message })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
    { timeoutMs, visible: true, enabled: true }
  )
  await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
}

async function waitForCompletedReply(control, taskRow, text, timeoutMs) {
  await control.command('waitFor', '[data-testid="message-assistant"]', { text, timeoutMs })
  await waitForTaskIdle(control, taskRow, timeoutMs)
}

async function sendNewClaudeTask(control, prompt, completion, runtimeTimeoutMs, artifact) {
  const knownRows = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
  await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
  const taskRow = await waitForNewTaskRow(control, knownRows, runtimeTimeoutMs)
  const card = '[data-testid="request-user-input-card"]'
  const allow = card + ' [data-testid="request-user-input-option-__mcp_approval-0"]:enabled'
  await control.command(
    'waitFor',
    card + ' [data-testid="request-user-input-question-__mcp_approval"]',
    {
      visible: true,
      text: `printf '${artifact.content}' > ${artifact.name}`,
      timeoutMs: 20_000,
    }
  )
  await assert.rejects(access(join(artifact.workspace, artifact.name)), { code: 'ENOENT' })
  await control.command('clickWhenEnabled', allow)
  await waitForCompletedReply(control, taskRow, completion, runtimeTimeoutMs)
  return taskRow
}

async function pinOutgoingCodexThread(control, row, threadId, timeoutMs) {
  const taskId = row.slice('runtime-local-task-row-'.length)
  const task = `[data-testid="${row}"]`
  const pinned = `[data-testid="sidebar-pinned-section"] ${task}`
  const regular = `${task}:not([data-marked])`
  const button = `[data-testid="runtime-local-task-mark-${taskId}"]`
  const checkUnpinned = async ({ detached = false } = {}) => {
    await control.command('waitFor', regular, { visible: true, timeoutMs })
    if (detached) await control.command('waitFor', `${regular} ${button}[disabled]`, { timeoutMs })
    assert.equal(Number(await control.command('getElementCount', pinned)), 0, 'Stale Codex pin')
  }
  for (const pin of [true, false, true]) {
    const source = pin ? regular : pinned
    await control.command('hover', source)
    await control.command('clickWhenEnabled', `${source} ${button}`, { timeoutMs })
    // The sidebar is optimistic. Confirm each write on the owning thread before continuing.
    await waitForValue(
      async () => {
        const result = await requestExecutor(control, 'runtime.tasks.get', { taskId }, timeoutMs)
        assert.equal(result.task.threadId, threadId)
        return result.task.pinned
      },
      value => value === pin,
      `The outgoing Codex thread did not persist pinned=${pin}`,
      timeoutMs
    )
    if (pin) await control.command('waitFor', pinned, { visible: true, timeoutMs })
    else await checkUnpinned()
  }
  return checkUnpinned
}

async function verifyHandoffEdit(control, row, timeoutMs, runtimeTimeoutMs) {
  const taskId = row.slice('runtime-local-task-row-'.length)
  const activeSegment = async () => {
    const { segments } = await requestExecutor(
      control,
      'runtime.tasks.handoff.segments',
      { taskId, activeOnly: true },
      timeoutMs
    )
    assert.equal(segments.length, 1)
    assert.equal(segments[0].runtime, 'claude_code')
    assert.ok(segments[0].nativeSessionId)
    return segments[0]
  }
  const before = await activeSegment()
  const user = ACTIVE_WORKSPACE_WORKBENCH_SELECTOR + ' [data-testid="message-user"]'
  await control.command('markElementWithText', user, {
    text: RETURN_FOLLOW_UP_PROMPT,
    value: 'handoff-follow-up',
  })
  await control.command(
    'hover',
    user + '[data-e2e-anchor-id="handoff-follow-up"] [data-testid="message-hover-region"]'
  )
  await control.command(
    'clickWhenEnabled',
    ACTIVE_WORKSPACE_WORKBENCH_SELECTOR + ' [data-testid="edit-message-button"]',
    { timeoutMs }
  )
  const editor = '[data-testid="edit-user-message-textarea"]'
  await control.command('waitFor', editor, { text: RETURN_FOLLOW_UP_PROMPT, timeoutMs })
  await control.command('fill', editor, { value: REVISED_FOLLOW_UP })
  await control.command('clickWhenEnabled', '[data-testid="submit-edit-user-message-button"]', {
    timeoutMs,
  })
  await waitForCompletedReply(control, row, REVISED_FOLLOW_UP_REPLY, runtimeTimeoutMs)
  await control.command('waitFor', user, { text: REVISED_FOLLOW_UP, timeoutMs })
  const after = await activeSegment()
  assert.equal(after.segmentId, before.segmentId)
  assert.equal(after.firstTurnId, before.firstTurnId)
  assert.notEqual(after.nativeSessionId, before.nativeSessionId)
  const button = '[data-testid="environment-info-button"]'
  const opened =
    Number(await control.command('getElementCount', '[data-testid="environment-info-popover"]')) ===
    0
  if (opened) await control.command('click', button, { visible: true })
  try {
    await control.command('waitFor', '[data-testid="handoff-segments-list"]', {
      text: after.nativeSessionId,
      timeoutMs,
    })
  } finally {
    if (opened) await control.command('click', button, { visible: true })
  }
}

export async function createDesktopScenario(
  { captureScreenshot, codexSqliteHome, resultDir, uiTimeoutMs, workspacePath },
  { includeCodexComparison = true } = {}
) {
  await access(CLAUDE_BINARY, constants.X_OK)
  const claudeVersion = await localHarnessCliVersion(CLAUDE_BINARY)
  const localClaudeAlias = await createClaudeCliAlias(dirname(CLAUDE_BINARY), resultDir)
  const remoteWorkspacePath = join(resultDir, 'claude-remote-workspace')
  await mkdir(remoteWorkspacePath, { recursive: true })
  await writeFile(join(remoteWorkspacePath, 'README.md'), '# Claude remote E2E\n', 'utf8')

  const requests = []
  const deepReview = createDeepSupervisorReview({
    workspacePath,
    useCodex: includeCodexComparison,
    sse,
    writeText,
    writeToolCall,
  })
  let localReviewModel
  let handoffCompaction
  let returnAttempts = 0
  let retryRequested = false
  let goalEvaluated = false
  const claudeRemoteIssue = createRemoteIssueDispatch({
    label: 'Claude Code',
    runtime: 'claude_code',
    model: CLOUD_PUBLIC_MODEL_NAME,
    marker: 'WEWORK_CLAUDE_REMOTE_ISSUE',
    completion: 'Claude Code completed the remote Issue verification.',
    checkpoint: 'claude-remote-issue',
    writeText,
    captureScreenshot,
  })
  const openCodeRemoteIssue = await createRemoteOpenCodeIssue({
    executable: localHarnessCliPath(dirname(CLAUDE_BINARY), 'opencode'),
    captureScreenshot,
    resultDir,
  })
  const concurrentHomes = createConcurrentClaudeHomes({
    resultDir,
    workspacePath: remoteWorkspacePath,
    writeBashToolCall,
    writeText,
  })
  const sharedSkills = createSharedSkillRuntime({
    resultDir,
    workspacePath: remoteWorkspacePath,
    writeBashToolCall,
    writeToolCall,
    writeText,
  })
  const codexSkills = includeCodexComparison
    ? createSharedSkillRuntime({
        resultDir,
        workspacePath: remoteWorkspacePath,
        writeText,
        runtime: 'codex',
      })
    : null
  let active = false
  let cloudEnvironment = null
  const cancellations = new Map(
    [
      [LOCAL_CANCELLATION_PROMPT, LOCAL_CANCELLATION_COMPLETION],
      [REMOTE_CANCELLATION_PROMPT, REMOTE_CANCELLATION_COMPLETION],
    ].map(([prompt, completion]) => [
      prompt,
      {
        completion,
        release: Promise.withResolvers(),
        closed: false,
        finished: false,
      },
    ])
  )

  async function verifyRemoteIssues(control) {
    if (!includeCodexComparison) {
      await claudeRemoteIssue.verify(control, cloudEnvironment, uiTimeoutMs)
    }
    await openCodeRemoteIssue.verify(control, cloudEnvironment, uiTimeoutMs)
  }

  async function verifyCancellation(control, prompt, runtimeTimeoutMs) {
    const state = cancellations.get(prompt)
    await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
    await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
    await waitFor(
      () => requests.some(item => item.prompt === prompt),
      'The real Claude Code CLI did not send the cancellation request',
      runtimeTimeoutMs
    )
    await control.command('waitFor', '[data-testid="pause-response-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('click', '[data-testid="pause-response-button"]')
    await control.command('waitFor', '[data-testid="assistant-stopped-notice"]', {
      timeoutMs: uiTimeoutMs,
    })
    await waitFor(
      () => state.closed,
      'The cancelled Claude Code request connection did not close',
      runtimeTimeoutMs
    )
    state.release.resolve()
    await waitFor(
      () => state.finished,
      'The mock did not complete the post-cancellation stream attempt',
      runtimeTimeoutMs
    )
    await control.command('waitFor', '[data-testid="assistant-stopped-notice"]', {
      stableMs: 500,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      (await control.command('getText', 'body')).includes(state.completion),
      false,
      'The Claude Code task rendered content emitted after cancellation'
    )
  }

  return {
    claudeBinary: CLAUDE_BINARY,
    remoteWorkspacePath,
    requiresCloudEnvironment: true,
    supportsWithoutCodex: !includeCodexComparison,

    prepareCloud: claudeRemoteIssue.prepareCloud,
    prepareRemoteEnvironment: openCodeRemoteIssue.prepareRemoteEnvironment,
    setExecutorBinary: openCodeRemoteIssue.setExecutorBinary,

    setCloudEnvironment(value) {
      cloudEnvironment = value
    },

    async handleHttp(request, response, url) {
      if (await openCodeRemoteIssue.handleHttp(request, response, url)) return true
      if (!active || request.method !== 'POST') return false
      if (!['/v1/responses', '/responses'].includes(url.pathname)) return false

      const body = await readJson(request)
      const serialized = JSON.stringify(body)
      if (await deepReview.handleModel(body, response, serialized)) return true
      if (concurrentHomes.handleModel(body, response)) return true
      if (sharedSkills.handleModel(body, response)) return true
      if (codexSkills?.handleModel(body, response)) return true
      if (!includeCodexComparison && claudeRemoteIssue.handleModel(body, response)) return true
      if (includeCodexComparison && codexRequestKind(body) === 'compaction') {
        handoffCompaction = body
        return handleModelMaintenanceRequest(body, response)
      }
      if (serialized.includes(REVISED_FOLLOW_UP)) {
        assert.ok(serialized.includes(RETURN_TO_CLAUDE_REPLY), 'Claude edit lost the previous turn')
        assert.ok(
          !serialized.includes(RETURN_FOLLOW_UP_REPLY),
          'Claude edit kept the replaced reply'
        )
        writeText(response, 'claude-revised-follow-up', REVISED_FOLLOW_UP_REPLY)
        return true
      }
      // Match LOCAL_HANDOFF_TO_CODEX_PROMPT before LOCAL_CANCELLATION_PROMPT so
      // portable handoff context referencing the cancelled turn never shadows handoff.
      const prompt = [
        RETURN_FOLLOW_UP_PROMPT,
        RETURN_TO_CLAUDE_PROMPT,
        LOCAL_HANDOFF_TO_CODEX_PROMPT,
        LOCAL_CANCELLATION_PROMPT,
        REMOTE_CANCELLATION_PROMPT,
        LOCAL_FOLLOW_UP_PROMPT,
        REMOTE_FOLLOW_UP_PROMPT,
        LOCAL_INITIAL_PROMPT,
        REMOTE_INITIAL_PROMPT,
      ].find(candidate => serialized.includes(candidate))
      if (!prompt) {
        writeText(response, `claude-auxiliary-${Date.now()}`, '')
        return true
      }
      requests.push({ body, prompt })
      if (prompt === LOCAL_INITIAL_PROMPT && !localReviewModel) {
        localReviewModel = {
          runtime: 'claude_code',
          wework_model_kind: 'model-interface',
          upstream_api_format: 'openai-responses',
          base_url: 'http://127.0.0.1:' + request.socket.localPort + '/v1',
          model_id: body.model,
          api_key: 'local-review-test',
        }
      }

      const cancellation = cancellations.get(prompt)
      if (cancellation) {
        response.writeHead(200, {
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'content-type': 'text/event-stream; charset=utf-8',
        })
        response.once('close', () => {
          cancellation.closed = true
        })
        response.flushHeaders()
        const stream = streamingTextEvents('claude-cancel-late', cancellation.completion)
        response.write(
          stream.start
            .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join('')
        )
        await cancellation.release.promise
        if (!response.destroyed) {
          response.end(
            [
              ...stream.chunks.map(delta => ({
                type: 'response.output_text.delta',
                item_id: stream.itemId,
                output_index: 0,
                content_index: 0,
                delta,
              })),
              ...stream.finish,
            ]
              .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join('')
          )
        }
        cancellation.finished = true
        return true
      }

      if (prompt === LOCAL_INITIAL_PROMPT || prompt === REMOTE_INITIAL_PROMPT) {
        const outputIds = (body.input ?? [])
          .filter(item => item?.type === 'function_call_output')
          .map(item => item.call_id)
        const local = prompt === LOCAL_INITIAL_PROMPT
        const callId = local ? 'claude-local-write' : 'claude-remote-write'
        if (!outputIds.includes(callId)) {
          assert.ok(
            body.tools?.some(tool => tool?.name === 'Bash'),
            'Claude Code did not advertise its Bash tool'
          )
          writeBashToolCall(
            response,
            local ? 'claude-local-tool' : 'claude-remote-tool',
            callId,
            local
              ? `printf '${LOCAL_ARTIFACT_CONTENT}' > ${LOCAL_ARTIFACT}`
              : `printf '${REMOTE_ARTIFACT_CONTENT}' > ${REMOTE_ARTIFACT}`
          )
        } else {
          writeText(
            response,
            local ? 'claude-local-complete' : 'claude-remote-complete',
            local ? LOCAL_INITIAL_COMPLETION : REMOTE_INITIAL_COMPLETION
          )
        }
        return true
      }

      if (prompt === RETURN_TO_CLAUDE_PROMPT || prompt === RETURN_FOLLOW_UP_PROMPT) {
        const initial = requests.find(item => item.prompt === LOCAL_INITIAL_PROMPT)
        assert.ok(initial?.body.model, 'The initial Claude request must identify the model')
        assert.equal(body.model, initial.body.model, 'Claude must keep the selected model')
        const first = prompt === RETURN_TO_CLAUDE_PROMPT
        assert.ok(
          serialized.includes(first ? LOCAL_HANDOFF_TO_CODEX_COMPLETION : RETURN_TO_CLAUDE_REPLY)
        )
        if (first) {
          const evaluation = assertNativeHandoffGoal(body, prompt)
          if (evaluation) {
            assert.equal(returnAttempts, 2, 'Only the successful retry can evaluate the Goal')
            assert.equal(goalEvaluated, false, 'Claude evaluated the same Goal twice')
            assert.equal(evaluation.hook_event_name, 'Stop')
            assert.equal(evaluation.last_assistant_message, RETURN_TO_CLAUDE_REPLY)
            goalEvaluated = true
            writeText(
              response,
              'claude-return-goal-check',
              JSON.stringify({ ok: true, reason: 'Claude resumed the review.' })
            )
            return true
          }
          returnAttempts++
          if (returnAttempts === 1) {
            // Use 403 permission_error rather than 400 invalid_request_error so
            // Claude Code CLI fails the turn immediately instead of issuing an
            // internal beta-header fallback retry before the user clicks retry.
            response.writeHead(403, { 'content-type': 'application/json' })
            response.end(
              JSON.stringify({
                error: {
                  type: 'permission_error',
                  message: 'The first handoff request was rejected',
                },
              })
            )
            return true
          }
          assert.ok(retryRequested, 'A failed handoff must wait for an explicit retry')
          assert.equal(returnAttempts, 2)
        }
        writeText(
          response,
          first ? 'claude-return' : 'claude-return-next',
          first ? RETURN_TO_CLAUDE_REPLY : RETURN_FOLLOW_UP_REPLY
        )
        return true
      }

      if (prompt === LOCAL_HANDOFF_TO_CODEX_PROMPT) {
        const collectStrings = value => {
          if (typeof value === 'string') return [value]
          if (Array.isArray(value)) return value.flatMap(collectStrings)
          if (value && typeof value === 'object') {
            return Object.values(value).flatMap(collectStrings)
          }
          return []
        }
        const decodedText = collectStrings(body).join('\n')
        assert.ok(
          decodedText.includes('<wework_portable_handoff') &&
            decodedText.includes('from="claude_code"') &&
            decodedText.includes(LOCAL_INITIAL_PROMPT),
          'Portable handoff to Codex did not carry the bounded handoff context from Claude Code'
        )
        writeText(response, 'codex-handoff-reply', LOCAL_HANDOFF_TO_CODEX_COMPLETION)
        return true
      }

      assert.ok(
        serialized.includes(
          prompt === LOCAL_FOLLOW_UP_PROMPT ? LOCAL_INITIAL_PROMPT : REMOTE_INITIAL_PROMPT
        ),
        'Claude Code follow-up did not preserve the preceding conversation context'
      )
      writeText(
        response,
        prompt === LOCAL_FOLLOW_UP_PROMPT ? 'claude-local-follow-up' : 'claude-remote-follow-up',
        prompt === LOCAL_FOLLOW_UP_PROMPT ? LOCAL_FOLLOW_UP_COMPLETION : REMOTE_FOLLOW_UP_COMPLETION
      )
      return true
    },

    async verify(control) {
      active = true
      assert.ok(cloudEnvironment, 'Claude runtime E2E did not receive its cloud environment')
      const runtimeTimeoutMs = 60_000

      try {
        await control.command('ensureLocalModelCatalogReady', 'body', {
          ...(includeCodexComparison ? {} : { value: 'claude_code' }),
          timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        })
      } catch (localError) {
        if (!includeCodexComparison) {
          // Remote Issue dispatch has its own model and Executor. Cover it even when
          // desktop model preparation fails, then report the local checkpoint failure.
          try {
            await verifyRemoteIssues(control)
          } catch (remoteError) {
            throw new AggregateError(
              [localError, remoteError],
              `Local model setup and remote Issue verification failed: ${localError}; ${remoteError}`
            )
          }
        }
        throw localError
      }
      await createLocalProject(control, workspacePath, uiTimeoutMs)
      await configureClaude(control, localClaudeAlias, claudeVersion, uiTimeoutMs)
      await selectClaudeRuntime(control, MODEL_LABEL, uiTimeoutMs)
      const localTaskRow = await sendNewClaudeTask(
        control,
        LOCAL_INITIAL_PROMPT,
        LOCAL_INITIAL_COMPLETION,
        runtimeTimeoutMs,
        { workspace: workspacePath, name: LOCAL_ARTIFACT, content: LOCAL_ARTIFACT_CONTENT }
      )
      assert.equal(
        (await readFile(join(workspacePath, LOCAL_ARTIFACT), 'utf8')).trim(),
        LOCAL_ARTIFACT_CONTENT,
        'The local Claude Code executor did not create its artifact'
      )
      await control.command('fill', COMPOSER_SELECTOR, { value: LOCAL_FOLLOW_UP_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForCompletedReply(
        control,
        localTaskRow,
        LOCAL_FOLLOW_UP_COMPLETION,
        runtimeTimeoutMs
      )
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('click', `[data-testid="${localTaskRow}"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: LOCAL_FOLLOW_UP_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      await verifyCancellation(control, LOCAL_CANCELLATION_PROMPT, runtimeTimeoutMs)

      if (includeCodexComparison) {
        await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
        await openTaskModelMenu(control, 'Claude Code', uiTimeoutMs)
        await control.command('clickWhenEnabled', CODEX_TOOL, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', `${CODEX_TOOL}[aria-pressed="true"]`, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', TASK_MODEL_BUTTON)
        await control.command('waitFor', TASK_TOOL_LIST, { visible: false, timeoutMs: uiTimeoutMs })
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        await sendHandoffMessage(control, LOCAL_HANDOFF_TO_CODEX_PROMPT, uiTimeoutMs)
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: LOCAL_HANDOFF_TO_CODEX_COMPLETION,
          timeoutMs: runtimeTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="handoff-segment-divider"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
        // Reload the handed-off conversation and verify frozen Claude history, divider,
        // active Codex reply, and live runtime selector all survive reload.
        await control.command('click', '[data-testid="new-chat-button"]')
        await control.command('click', `[data-testid="${localTaskRow}"]`)
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: LOCAL_HANDOFF_TO_CODEX_COMPLETION,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: LOCAL_FOLLOW_UP_COMPLETION,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="handoff-segment-divider"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        // The same Claude model must be selectable in a handoff without changing the bound task.
        const boundModel = await control.command('getText', TASK_MODEL_BUTTON)
        const originalSize = await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 760, height: 680 }),
        })
        try {
          await selectClaudeHandoff(control, uiTimeoutMs, 'keyboard')
        } finally {
          await control.command('setMainWindowSize', 'body', { value: originalSize })
        }
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          text: MODEL_LABEL,
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        const goalDraft = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="goal-draft-pill"]`
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="add-context-button"]`
        )
        await control.command('clickWhenEnabled', '[data-testid="set-goal-button"]')
        await control.command('waitFor', goalDraft, { visible: true })
        // A typed command uses the composer submission path, unlike the usage-ring shortcut.
        await control.command('fill', COMPOSER_SELECTOR, { value: '  /compact  ' })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', '[data-testid="context-compaction-indicator"]', {
          text: '上下文已压缩',
          timeoutMs: runtimeTimeoutMs,
        })
        await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
        const codex = requests.find(item => item.prompt === LOCAL_HANDOFF_TO_CODEX_PROMPT)?.body
        assert.ok(codex?.client_metadata?.thread_id, 'Missing the original Codex thread')
        assert.ok(handoffCompaction, 'Compaction must reach the Codex model')
        assert.equal(handoffCompaction.client_metadata.thread_id, codex.client_metadata.thread_id)
        assert.equal(handoffCompaction.model, codex.model)
        await control.command('waitFor', goalDraft, { visible: true })
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          text: MODEL_LABEL,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', '[data-testid="pending-handoff-restore-button"]')
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          timeoutMs: uiTimeoutMs,
          visible: false,
        })
        assert.equal(await control.command('getText', TASK_MODEL_BUTTON), boundModel)
        const checkUnpinned = await pinOutgoingCodexThread(
          control,
          localTaskRow,
          codex.client_metadata.thread_id,
          uiTimeoutMs
        )
        await selectClaudeHandoff(control, uiTimeoutMs, 'click')
        await control.command('waitFor', goalDraft, { visible: true })
        const markers = '[data-testid="message-turn-navigation-marker"]'
        const errors = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="assistant-error-card"]`
        const count = async selector => Number(await control.command('getElementCount', selector))
        const initialErrors = await count(errors)
        const initialMarkers = await count(markers)
        assert.ok(initialMarkers > 0, 'Missing navigation before the return handoff')
        for (const [message, reply] of [
          [RETURN_TO_CLAUDE_PROMPT, RETURN_TO_CLAUDE_REPLY],
          [RETURN_FOLLOW_UP_PROMPT, RETURN_FOLLOW_UP_REPLY],
        ]) {
          await sendHandoffMessage(control, message, uiTimeoutMs)
          if (message === RETURN_TO_CLAUDE_PROMPT) {
            const retry = '[data-testid="handoff-recovery-retry-button"]'
            await control.command('waitFor', retry, {
              visible: true,
              enabled: true,
              timeoutMs: runtimeTimeoutMs,
            })
            await control.command('waitFor', errors, { visible: true, timeoutMs: uiTimeoutMs })
            assert.equal(await count(errors), initialErrors + 1, 'Missing handoff failure card')
            await checkUnpinned({ detached: true })
            assert.equal(returnAttempts, 1)
            retryRequested = true
            await control.command('click', retry)
          }
          await waitForCompletedReply(control, localTaskRow, reply, runtimeTimeoutMs)
          if (message === RETURN_TO_CLAUDE_PROMPT) {
            assert.ok(goalEvaluated, 'Claude must evaluate the retried Goal before completing')
            const { goal } = await requestExecutor(
              control,
              'runtime.tasks.goal.get',
              { taskId: localTaskRow.slice('runtime-local-task-row-'.length) },
              uiTimeoutMs
            )
            assert.equal(goal?.objective, message)
            assert.equal(goal.status, 'complete', 'The retried handoff must finish in Goal mode')
            const checkRetry = async () => {
              await checkUnpinned()
              // Claude's native /goal echoes the objective in the assistant's "Goal set" output.
              const history = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll"]`
              const occurrences = async (role, value) => {
                const text = await control.command(
                  'getText',
                  `${history} [data-testid="message-${role}"]`
                )
                return text.split(value).length - 1
              }
              assert.equal(
                await occurrences('user', message),
                1,
                'Retry duplicated the handoff input'
              )
              assert.equal(
                await occurrences('assistant', reply),
                1,
                'Retry duplicated the handoff reply'
              )
              assert.equal(await count(errors), initialErrors, 'Retry left a stale failure')
              assert.equal(await count(markers), initialMarkers + 1, 'Incorrect retry navigation')
            }
            await checkRetry()
            await reloadMainWindow(control, 'The workbench did not reload after handoff retry')
            await control.command('waitFor', `[data-testid="${localTaskRow}"]`, {
              visible: true,
              timeoutMs: uiTimeoutMs,
            })
            await control.command('click', `[data-testid="${localTaskRow}"]`)
            await control.command('waitFor', '[data-testid="message-assistant"]', {
              text: reply,
              timeoutMs: uiTimeoutMs,
            })
            await checkRetry()

            const environment = '[data-testid="environment-info-button"]'
            const opened = (await count('[data-testid="environment-info-popover"]')) === 0
            if (opened) await control.command('click', environment, { visible: true })
            await control.command('waitFor', '[data-testid="handoff-segments-list"]', {
              text: codex.client_metadata.thread_id,
              timeoutMs: uiTimeoutMs,
            })
            await control.command('waitFor', '[data-testid="handoff-segment-copy-2"]', {
              timeoutMs: uiTimeoutMs,
            })
            if (opened) await control.command('click', environment, { visible: true })
          }
          await openTaskModelMenu(control, 'Claude Code', uiTimeoutMs)
          await control.command('click', TASK_MODEL_BUTTON)
          await control.command('waitFor', TASK_TOOL_LIST, {
            visible: false,
            timeoutMs: uiTimeoutMs,
          })
        }
        assert.equal(returnAttempts, 2)
        await control.command('waitFor', '[data-testid="handoff-recovery-banner"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await verifyHandoffEdit(control, localTaskRow, uiTimeoutMs, runtimeTimeoutMs)
      }

      await deepReview.verify(
        control,
        localTaskRow.slice('runtime-local-task-row-'.length),
        localReviewModel,
        runtimeTimeoutMs
      )
      await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
      await createRemoteProject(control, remoteWorkspacePath, uiTimeoutMs, captureScreenshot)
      if (!includeCodexComparison) {
        const catalog = await withCloudRuntimeRequest(cloudEnvironment, request =>
          request('runtime.runner.catalog', { inventoryOnly: true }, CLOUD_DEVICE_ID)
        )
        const instances = catalog.provider_instances
        const codex = instances.find(instance => instance.runtime === 'codex')
        const claude = instances.find(instance => instance.runtime === 'claude_code')
        assert.equal(codex?.available, false, 'The remote fixture must not advertise usable Codex')
        assert.equal(
          claude?.available,
          true,
          'The remote fixture must advertise usable Claude Code'
        )
        let displayedTool = ''
        await waitFor(
          async () => {
            displayedTool = (await control.command('getText', TASK_MODEL_BUTTON))
              .split('·', 1)[0]
              .trim()
            return displayedTool !== '' && displayedTool !== 'Codex'
          },
          'The remote conversation must not preselect unavailable Codex',
          uiTimeoutMs
        )
        console.log(
          '[desktop-e2e] Claude-only remote inventory',
          JSON.stringify({ codex: codex.available, claudeCode: claude.available, displayedTool })
        )
      }
      await selectClaudeRuntime(control, REMOTE_MODEL_LABEL, uiTimeoutMs)
      const remoteTaskRow = await sendNewClaudeTask(
        control,
        REMOTE_INITIAL_PROMPT,
        REMOTE_INITIAL_COMPLETION,
        runtimeTimeoutMs,
        { workspace: remoteWorkspacePath, name: REMOTE_ARTIFACT, content: REMOTE_ARTIFACT_CONTENT }
      )
      await captureScreenshot(control, 'claude-runtime-remote-completed.png')
      assert.equal(
        (await readFile(join(remoteWorkspacePath, REMOTE_ARTIFACT), 'utf8')).trim(),
        REMOTE_ARTIFACT_CONTENT,
        'The remote Claude Code executor did not create its artifact'
      )
      const remoteExecutorRuntimeLog = join(resultDir, 'cloud-executor-runtime.log')
      await waitFor(
        async () => {
          const log = await readFile(remoteExecutorRuntimeLog, 'utf8')
          assert.match(
            log,
            new RegExp(
              `agent=ClaudeCode program=${CLAUDE_BINARY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
            ),
            'The remote executor did not use its own Claude binary'
          )
          assert.equal(
            log.includes(`agent=ClaudeCode program=${localClaudeAlias}`),
            false,
            'The remote executor received the desktop-local Claude executable path'
          )
          return true
        },
        'The remote executor did not log its Claude Code command',
        runtimeTimeoutMs
      )
      await control.command('fill', COMPOSER_SELECTOR, { value: REMOTE_FOLLOW_UP_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForCompletedReply(
        control,
        remoteTaskRow,
        REMOTE_FOLLOW_UP_COMPLETION,
        runtimeTimeoutMs
      )
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('click', `[data-testid="${remoteTaskRow}"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: REMOTE_FOLLOW_UP_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      await verifyCancellation(control, REMOTE_CANCELLATION_PROMPT, runtimeTimeoutMs)

      for (const prompt of [
        LOCAL_INITIAL_PROMPT,
        LOCAL_FOLLOW_UP_PROMPT,
        LOCAL_CANCELLATION_PROMPT,
        ...(includeCodexComparison ? [LOCAL_HANDOFF_TO_CODEX_PROMPT] : []),
        REMOTE_CANCELLATION_PROMPT,
        REMOTE_INITIAL_PROMPT,
        REMOTE_FOLLOW_UP_PROMPT,
      ]) {
        assert.ok(
          requests.some(item => item.prompt === prompt),
          `The real Claude Code CLI did not send ${prompt}`
        )
      }
      await sharedSkills.verify(cloudEnvironment)
      await codexSkills?.verify(cloudEnvironment)
      await concurrentHomes.verify(cloudEnvironment)
      await verifyRemoteIssues(control)
      if (includeCodexComparison) {
        const original = requests.find(item => item.prompt === LOCAL_HANDOFF_TO_CODEX_PROMPT)
        await verifyHandoffArchive(control, {
          taskId: localTaskRow.slice('runtime-local-task-row-'.length),
          threadId: original.body.client_metadata.thread_id,
          codexSqliteHome,
          timeoutMs: uiTimeoutMs,
        })
      }
    },

    async cleanup() {
      for (const state of cancellations.values()) state.release.resolve()
      concurrentHomes.cleanup()
      await sharedSkills.cleanup()
      await rm(localClaudeAlias, {
        force: true,
        maxRetries: process.platform === 'win32' ? 20 : 0,
        retryDelay: 100,
      })
    },
  }
}

export { CLAUDE_BINARY, writeText, writeToolCall }
