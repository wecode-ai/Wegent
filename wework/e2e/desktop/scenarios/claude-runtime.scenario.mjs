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
      if (await condition()) return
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
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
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
  let remoteProjectRow = null
  await waitFor(
    async () => {
      const snapshot = JSON.parse(await control.command('snapshot', 'body'))
      for (const testId of snapshot.testIds.filter(testId => testId.startsWith('project-row-'))) {
        const selector = `[data-testid="${testId}"]`
        const text = await control.command('getText', selector)
        const remoteStatusCount = Number(
          await control.command(
            'getElementCount',
            `${selector} [data-testid^="project-device-status-"]`
          )
        )
        if (text.includes('claude-remote-workspace') && remoteStatusCount > 0) {
          remoteProjectRow = testId
          return true
        }
      }
      return false
    },
    'The remote Claude project did not stabilize on its cloud device',
    timeoutMs
  )
  assert.ok(remoteProjectRow, 'The remote Claude project identity was unavailable')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="${remoteProjectRow}"] [data-testid="project-new-conversation-button"]`,
    { timeoutMs }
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

const TASK_MODEL_BUTTON = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} :is([data-testid="model-selector-button"], [data-testid="workbench-harness-model-selector"])`
const TASK_TOOL_TABS =
  '[data-testid="model-selector-menu"] [data-testid="workbench-harness-selector"]'
const CLAUDE_TAB = '[data-testid="workbench-harness-option-claude_code"]'
const CODEX_TAB = '[data-testid="workbench-harness-option-codex"]'

async function openTaskModelMenu(control, tool, timeoutMs) {
  await control.command('clickWhenEnabled', TASK_MODEL_BUTTON, { visible: true, timeoutMs })
  await control.command('waitFor', `${TASK_TOOL_TABS} [data-checked]`, {
    text: tool,
    visible: true,
    timeoutMs,
  })
  const triggerText = await control.command('getText', TASK_MODEL_BUTTON)
  assert.ok(triggerText.trim())
  assert.notEqual(triggerText.split('·', 1)[0].trim(), tool, 'Only the model belongs in the footer')
}

async function selectClaudeRuntime(control, modelLabel, timeoutMs, fromCodex = false) {
  if (fromCodex) {
    await openTaskModelMenu(control, 'Codex', timeoutMs)
    await control.command('clickWhenEnabled', CLAUDE_TAB, { timeoutMs })
    await control.command('waitFor', `${CLAUDE_TAB}[data-checked]`, { visible: true, timeoutMs })
    await control.command('clickWhenEnabled', CODEX_TAB, { timeoutMs })
    await control.command('waitFor', `${CODEX_TAB}[data-checked]`, { visible: true, timeoutMs })
    await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
      visible: false,
      timeoutMs,
    })
    const pickerBounds = async () => {
      const metrics = JSON.parse(
        await control.command(
          'getElementMetrics',
          '[data-testid="model-selector-menu"], [data-testid="workbench-agent-tabs"]'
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
    // The opening animation scales the panel, so measure once the scale reaches one.
    await waitFor(
      async () => {
        const [, tabs] = await pickerBounds()
        return Math.abs(tabs.height - tabs.clientHeight) < 0.01
      },
      'Agent tabs did not settle after opening the model picker',
      timeoutMs
    )
    const originalBounds = await pickerBounds()
    await control.command('drag', CODEX_TAB, { target: CLAUDE_TAB, timeoutMs })
    await control.command('waitFor', `${CLAUDE_TAB}[data-checked]`, { visible: true, timeoutMs })
    const currentBounds = await pickerBounds()
    for (const [i, bounds] of currentBounds.entries()) {
      assert.equal(bounds.clientHeight, originalBounds[i].clientHeight)
      assert.ok(
        Math.abs(bounds.top - originalBounds[i].top) < 1 &&
          Math.abs(bounds.left - originalBounds[i].left) < 1,
        'Agent switch moved the picker or its tabs'
      )
    }
    await control.command('wheel', CLAUDE_TAB, {
      value: JSON.stringify({ deltaX: -80 }),
      timeoutMs,
    })
    await control.command('waitFor', `${CODEX_TAB}[data-checked]`, { visible: true, timeoutMs })
    await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
      visible: false,
      timeoutMs,
    })
  } else {
    await control.command(
      'click',
      `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="workbench-harness-selector"]`
    )
  }
  await control.command('clickWhenEnabled', CLAUDE_TAB, { timeoutMs })
  if (!fromCodex) {
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="workbench-harness-model-selector"]`,
      { timeoutMs, visible: true }
    )
  }
  await control.command(
    'clickDescendantInElementWithText',
    '[data-testid^="workbench-harness-model-option-claude_code-"]',
    {
      text: modelLabel,
      target: 'span',
      timeoutMs,
      visible: true,
    }
  )
  if (fromCodex) await control.command('waitFor', TASK_TOOL_TABS, { visible: false, timeoutMs })
  await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs, visible: true })
}

async function sendNewClaudeTask(control, prompt, completion, runtimeTimeoutMs) {
  const knownRows = new Set(
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
      testId.startsWith('runtime-local-task-row-')
    )
  )
  await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
  await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
  const taskRow = await waitForNewTaskRow(control, knownRows, runtimeTimeoutMs)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: completion,
    timeoutMs: runtimeTimeoutMs,
  })
  return taskRow
}

export async function createDesktopScenario(
  { captureScreenshot, resultDir, uiTimeoutMs, workspacePath },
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
  let returnAttempts = 0
  let retryRequested = false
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
          assert.ok(serialized.includes('<wework_portable_handoff'))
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
        runtimeTimeoutMs
      )
      await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
      assert.equal(
        (await readFile(join(workspacePath, LOCAL_ARTIFACT), 'utf8')).trim(),
        LOCAL_ARTIFACT_CONTENT,
        'The local Claude Code executor did not create its artifact'
      )
      await control.command('fill', COMPOSER_SELECTOR, { value: LOCAL_FOLLOW_UP_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: LOCAL_FOLLOW_UP_COMPLETION,
        timeoutMs: runtimeTimeoutMs,
      })
      await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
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
        await control.command('clickWhenEnabled', CODEX_TAB, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', `${CODEX_TAB}[data-checked]`, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', TASK_MODEL_BUTTON)
        await control.command('waitFor', TASK_TOOL_TABS, { visible: false, timeoutMs: uiTimeoutMs })
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        await control.command('fill', COMPOSER_SELECTOR, {
          value: LOCAL_HANDOFF_TO_CODEX_PROMPT,
        })
        await control.command(
          'waitFor',
          `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
          { timeoutMs: uiTimeoutMs, visible: true, enabled: true }
        )
        await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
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
        const originalSize = await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 760, height: 680 }),
        })
        try {
          await selectClaudeRuntime(control, MODEL_LABEL, uiTimeoutMs, true)
        } finally {
          await control.command('setMainWindowSize', 'body', { value: originalSize })
        }
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          text: MODEL_LABEL,
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        await control.command('click', '[data-testid="pending-handoff-restore-button"]')
        await control.command('waitFor', '[data-testid="pending-handoff-banner"]', {
          timeoutMs: uiTimeoutMs,
          visible: false,
        })
        await selectClaudeRuntime(control, MODEL_LABEL, uiTimeoutMs, true)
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
          await control.command('fill', COMPOSER_SELECTOR, { value: message })
          await control.command(
            'waitFor',
            `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
            {
              enabled: true,
              timeoutMs: uiTimeoutMs,
            }
          )
          await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
          if (message === RETURN_TO_CLAUDE_PROMPT) {
            const retry = '[data-testid="handoff-recovery-retry-button"]'
            await control.command('waitFor', retry, {
              visible: true,
              enabled: true,
              timeoutMs: runtimeTimeoutMs,
            })
            await control.command('waitFor', errors, { visible: true, timeoutMs: uiTimeoutMs })
            assert.equal(await count(errors), initialErrors + 1, 'Missing handoff failure card')
            assert.equal(returnAttempts, 1)
            retryRequested = true
            await control.command('click', retry)
          }
          await control.command('waitFor', '[data-testid="message-assistant"]', {
            text: reply,
            timeoutMs: runtimeTimeoutMs,
          })
          await waitForTaskIdle(control, localTaskRow, runtimeTimeoutMs)
          if (message === RETURN_TO_CLAUDE_PROMPT) {
            const checkRetry = async () => {
              const history = await control.command(
                'getText',
                `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="desktop-chat-scroll"]`
              )
              assert.equal(history.split(message).length - 1, 1, 'Retry duplicated the handoff input')
              assert.equal(history.split(reply).length - 1, 1, 'Retry duplicated the handoff reply')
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
          }
          await openTaskModelMenu(control, 'Claude Code', uiTimeoutMs)
          await control.command('click', TASK_MODEL_BUTTON)
          await control.command('waitFor', TASK_TOOL_TABS, {
            visible: false,
            timeoutMs: uiTimeoutMs,
          })
        }
        assert.equal(returnAttempts, 2)
        await control.command('waitFor', '[data-testid="handoff-recovery-banner"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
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
        const selector = `${ACTIVE_WORKSPACE_WORKBENCH_SELECTOR} [data-testid="workbench-harness-selector"]`
        let displayedTool = ''
        await waitFor(
          async () => {
            displayedTool = (await control.command('getText', selector)).trim()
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
        runtimeTimeoutMs
      )
      await waitForTaskIdle(control, remoteTaskRow, runtimeTimeoutMs)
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
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: REMOTE_FOLLOW_UP_COMPLETION,
        timeoutMs: runtimeTimeoutMs,
      })
      await waitForTaskIdle(control, remoteTaskRow, runtimeTimeoutMs)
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
