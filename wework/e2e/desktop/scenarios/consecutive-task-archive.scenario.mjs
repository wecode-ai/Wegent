import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createAssistantStandaloneSchedule } from '../modules/assistant-standalone-schedule.mjs'
import { createCodexProtocolGate } from '../modules/codex-protocol-gate.mjs'
import { createDelegatedArchive } from '../modules/delegated-task-archive.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { createMissedScheduleNotice } from '../modules/missed-schedule-notice.mjs'
import { testId } from '../modules/plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import { waitForCompletedRuntimeTaskThread } from '../modules/runtime-task-evidence.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
} from '../modules/workspace-flows.mjs'

const projectKey = 'archive-delegation'
const archiveMethod = 'runtime.tasks.archive'
const ACTIVE_QUEUED_ARCHIVE_PROMPT = 'WEWORK_E2E_ARCHIVE_ACTIVE_HELD_TURN'
const STOP_TIMEOUT_ARCHIVE_PROMPT = 'WEWORK_E2E_ARCHIVE_REAL_STOP_TIMEOUT_TURN'
const QUEUED_ARCHIVE_FOLLOWUP_1 = 'WEWORK_E2E_ARCHIVE_QUEUED_FOLLOWUP_ONE'
const QUEUED_ARCHIVE_FOLLOWUP_2 = 'WEWORK_E2E_ARCHIVE_QUEUED_FOLLOWUP_TWO'
const taskRow = taskId => testId(`runtime-local-task-row-${taskId}`)
function archiveButton({ deviceId, taskId }) {
  const suffix = `${deviceId}-${taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
  return testId(`archived-unarchive-button-${suffix}`)
}

const executeFile = promisify(execFile)

async function setWindowsProcessSuspended(pid, suspend) {
  const numericPid = Number(pid)
  assert.ok(
    Number.isInteger(numericPid) && numericPid > 0,
    `Expected positive integer PID, received ${pid}`
  )
  const method = suspend ? 'NtSuspendProcess' : 'NtResumeProcess'
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class WeworkProcessSuspend {',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern bool CloseHandle(IntPtr handle);',
    '  [DllImport("ntdll.dll")]',
    '  public static extern int NtSuspendProcess(IntPtr handle);',
    '  [DllImport("ntdll.dll")]',
    '  public static extern int NtResumeProcess(IntPtr handle);',
    '}',
    '"@',
    `$handle = [WeworkProcessSuspend]::OpenProcess(0x0800, $false, ${numericPid})`,
    'if ($handle -eq [IntPtr]::Zero) {',
    '  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
    `  throw "OpenProcess failed for PID ${numericPid}: $err"`,
    '}',
    'try {',
    `  $status = [WeworkProcessSuspend]::${method}($handle)`,
    '  if ($status -ne 0) {',
    `    throw "${method} failed with NTSTATUS 0x$($status.ToString('X8'))"`,
    '  }',
    '} finally {',
    '  [void][WeworkProcessSuspend]::CloseHandle($handle)',
    '}',
  ].join('\n')
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64')
  await executeFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
    {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    }
  )
}

async function suspendProcess(pid) {
  if (process.platform === 'win32') {
    await setWindowsProcessSuspended(pid, true)
    return
  }
  process.kill(pid, 'SIGSTOP')
}

async function resumeProcess(pid) {
  if (process.platform === 'win32') {
    await setWindowsProcessSuspended(pid, false)
    return
  }
  process.kill(pid, 'SIGCONT')
}

function closeHeldStreams(streams, prompt) {
  const list = streams.get(prompt)
  if (!list) return
  for (const held of list) {
    clearInterval(held.keepalive)
    if (!held.response.writableEnded && !held.response.destroyed) {
      held.response.end(createSse(held.stream.finish))
    }
  }
}

function destroyHeldStreams(streams, prompt) {
  const list = streams.get(prompt)
  if (!list) return
  for (const held of list) {
    clearInterval(held.keepalive)
    if (!held.response.writableEnded && !held.response.destroyed) {
      held.response.destroy()
    }
  }
}

async function waitForCondition(predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(message)
}

async function startActiveUiTask(
  control,
  gates,
  captureId,
  prompt,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  streams
) {
  await control.command('navigate', 'body', { value: '/' })
  await control.command('clickWhenEnabled', testId('new-chat-button'))
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control)
  await gates.arm({
    id: captureId,
    kind: 'response',
    hold: false,
    name: 'runtime.tasks.create',
  })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
  await control.command('clickWhenEnabled', testId('send-message-button'))
  await waitForCondition(
    () => (streams.get(prompt)?.length ?? 0) > 0,
    `The active task model request did not start for ${prompt}`,
    modelResponseTimeoutMs
  )
  const createdCapture = await gates.wait(captureId, undefined, uiTimeoutMs)
  const createdParams = createdCapture?.value?.params
  const createdResult = createdCapture?.value?.result
  const taskId = createdResult?.taskId ?? createdParams?.taskId
  assert.ok(
    taskId,
    `Expected taskId in runtime.tasks.create capture: ${JSON.stringify(createdCapture?.value)}`
  )
  const taskSnapshot = currentRuntimeTaskFromDebugSnapshot(
    JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  )
  const deviceId =
    createdResult?.deviceId ??
    createdCapture?.value?.deviceId ??
    taskSnapshot?.deviceId ??
    createdParams?.deviceId
  assert.ok(deviceId, 'The active task must have a deviceId')
  assert.ok(
    createdParams?.executionRequest,
    `Expected executionRequest in runtime.tasks.create capture: ${JSON.stringify(createdParams)}`
  )
  await control.command('waitFor', taskRow(taskId), { visible: true, timeoutMs: uiTimeoutMs })
  return { taskId, deviceId, executionRequest: createdParams.executionRequest }
}

async function verifyActiveQueuedArchiveStopsWithoutRestart(
  control,
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  streams,
  getActivePromptRequestCount,
  unexpectedFollowups
) {
  const gates = runtimeTransportGates(control)
  try {
    const { taskId, deviceId, executionRequest } = await startActiveUiTask(
      control,
      gates,
      'capture-active-archive-create',
      ACTIVE_QUEUED_ARCHIVE_PROMPT,
      uiTimeoutMs,
      modelResponseTimeoutMs,
      streams
    )
    assert.equal(
      getActivePromptRequestCount(),
      1,
      'Expected exactly one model request for the active task before archiving'
    )

    for (const [index, prompt] of [
      [1, QUEUED_ARCHIVE_FOLLOWUP_1],
      [2, QUEUED_ARCHIVE_FOLLOWUP_2],
    ]) {
      const queued = await requestExecutor(
        control,
        'runtime.tasks.send',
        {
          taskId,
          workspacePath,
          message: prompt,
          queueIfBusy: true,
          clientUserMessageId: `${taskId}-queued-${index}`,
          executionRequest: {
            ...executionRequest,
            task_id: taskId,
            subtask_id: `${taskId}-queued-${index}`,
            prompt,
            new_session: false,
          },
        },
        uiTimeoutMs
      )
      assert.equal(queued.accepted, true, JSON.stringify(queued))
      assert.equal(queued.status, 'queued', JSON.stringify(queued))
    }

    const archiveGateId = 'capture-active-queued-archive'
    await gates.arm({
      id: archiveGateId,
      kind: 'response',
      hold: false,
      name: archiveMethod,
      where: [{ path: 'params.taskId', equals: taskId }],
    })
    await control.command('hover', taskRow(taskId))
    await control.command('clickWhenEnabled', testId(`runtime-local-task-archive-${taskId}`))
    await control.command('waitFor', testId(`runtime-local-task-archive-toast-${taskId}`), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const archiveCapture = await gates.wait(archiveGateId, undefined, uiTimeoutMs)
    assert.equal(
      archiveCapture?.value?.result?.accepted,
      true,
      `Active+queued archive RPC was not accepted: ${JSON.stringify(archiveCapture?.value)}`
    )
    await control.command('waitFor', taskRow(taskId), { visible: false, timeoutMs: uiTimeoutMs })

    // Complete the held stream only after the real archive RPC accepted, then confirm
    // neither the original active turn nor the drained queued follow-ups ever restart.
    closeHeldStreams(streams, ACTIVE_QUEUED_ARCHIVE_PROMPT)

    await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
    await control.command('waitFor', archiveButton({ deviceId, taskId }), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })

    const lookedUp = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
    assert.equal(lookedUp.success, false, JSON.stringify(lookedUp))
    assert.equal(lookedUp.code, 'task_archived', JSON.stringify(lookedUp))

    const listed = await requestExecutor(control, 'runtime.tasks.list', {}, uiTimeoutMs)
    const activeIds = (listed.workspaces ?? []).flatMap(workspace =>
      (workspace.tasks ?? []).map(item => item.taskId)
    )
    assert.equal(
      activeIds.includes(taskId),
      false,
      `Archived task ${taskId} reappeared in active runtime.tasks.list`
    )
    assert.equal(
      getActivePromptRequestCount(),
      1,
      `Archived active task restarted after archival (requestCount=${getActivePromptRequestCount()})`
    )
    assert.deepEqual(
      unexpectedFollowups,
      [],
      `Queued follow-up turns started after archiving: ${JSON.stringify(unexpectedFollowups)}`
    )
  } finally {
    destroyHeldStreams(streams, ACTIVE_QUEUED_ARCHIVE_PROMPT)
    await gates.reset()
  }
}

async function verifyRealStopTimeoutRefusalAndDesktopRetry(
  control,
  gate,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  streams
) {
  const gates = runtimeTransportGates(control)
  await gate.trackAppServer()
  let frozenCodexPid = null
  try {
    const { taskId, deviceId } = await startActiveUiTask(
      control,
      gates,
      'capture-stop-timeout-create',
      STOP_TIMEOUT_ARCHIVE_PROMPT,
      uiTimeoutMs,
      modelResponseTimeoutMs,
      streams
    )
    const { task } = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
    const turn = task.executionState.turnId
    assert.ok(turn, 'Expected an active native turn before suspending Codex')
    const codexPid = await gate.appServerPid(turn)
    assert.ok(
      Number.isSafeInteger(codexPid) && codexPid > 0,
      'Expected a live Codex app-server PID'
    )

    const toastSelector = testId(`runtime-local-task-archive-toast-${taskId}`)
    const archiveRowButton = testId(`runtime-local-task-archive-${taskId}`)

    // 1. Freeze the real Codex app-server process (SIGSTOP on POSIX, NtSuspendProcess on Windows)
    // so turn/interrupt cannot acknowledge within Executor's 10s stop timeout; verify real
    // runtime_task_stop_timeout refusal keeps the task visible in the sidebar and unarchived.
    const failedArchiveId = 'capture-real-stop-timeout-archive'
    await gates.arm({
      id: failedArchiveId,
      kind: 'response',
      hold: false,
      name: archiveMethod,
      where: [{ path: 'params.taskId', equals: taskId }],
    })
    await suspendProcess(codexPid)
    frozenCodexPid = codexPid
    await control.command('hover', taskRow(taskId))
    await control.command('clickWhenEnabled', archiveRowButton)
    await control.command('waitFor', toastSelector, { visible: true, timeoutMs: uiTimeoutMs })
    const failedArchiveCapture = await gates.wait(
      failedArchiveId,
      undefined,
      Math.max(uiTimeoutMs, 30_000)
    )
    await resumeProcess(codexPid)
    frozenCodexPid = null

    assert.equal(
      failedArchiveCapture?.value?.result?.accepted,
      false,
      `Expected real stop-timeout refusal: ${JSON.stringify(failedArchiveCapture?.value)}`
    )
    assert.equal(
      failedArchiveCapture?.value?.result?.code,
      'runtime_task_stop_timeout',
      `Expected runtime_task_stop_timeout code: ${JSON.stringify(failedArchiveCapture?.value)}`
    )
    await waitForCondition(
      async () =>
        Boolean(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))?.workbench?.error
        ),
      'Real archive stop timeout did not surface a workbench error',
      uiTimeoutMs
    )
    await control.command('waitFor', taskRow(taskId), { visible: true, timeoutMs: uiTimeoutMs })
    const stillActive = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
    assert.equal(stillActive.success, true, JSON.stringify(stillActive))

    // 2. Retry archiving from the desktop sidebar once Codex is responsive again.
    const retryArchiveId = 'capture-real-stop-timeout-retry'
    await gates.arm({
      id: retryArchiveId,
      kind: 'response',
      hold: false,
      name: archiveMethod,
      where: [{ path: 'params.taskId', equals: taskId }],
    })
    await control.command('hover', taskRow(taskId))
    await control.command('clickWhenEnabled', archiveRowButton)
    await control.command('waitFor', toastSelector, { visible: true, timeoutMs: uiTimeoutMs })
    const retryArchiveCapture = await gates.wait(retryArchiveId, undefined, uiTimeoutMs)
    assert.equal(
      retryArchiveCapture?.value?.result?.accepted,
      true,
      `Retry archive RPC was not accepted: ${JSON.stringify(retryArchiveCapture?.value)}`
    )
    await control.command('waitFor', taskRow(taskId), { visible: false, timeoutMs: uiTimeoutMs })

    closeHeldStreams(streams, STOP_TIMEOUT_ARCHIVE_PROMPT)
    await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
    await control.command('waitFor', archiveButton({ deviceId, taskId }), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const lookedUp = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
    assert.equal(lookedUp.success, false, JSON.stringify(lookedUp))
    assert.equal(lookedUp.code, 'task_archived', JSON.stringify(lookedUp))
  } finally {
    if (frozenCodexPid !== null) {
      try {
        await resumeProcess(frozenCodexPid)
      } catch {
        // Ignore if process already exited during teardown.
      }
    }
    destroyHeldStreams(streams, STOP_TIMEOUT_ARCHIVE_PROMPT)
    await gates.reset()
  }
}

async function verifyMountedArchiveRefresh(control, gates, existing, pending) {
  const current = archiveButton(existing)
  const incoming = archiveButton(pending)
  const visibleCount = async selector =>
    Number(await control.command('getElementCount', selector, { visible: true }))
  await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
  await control.command('waitFor', current, { visible: true })
  await control.command('waitFor', testId('archived-loading'), { visible: false })
  assert.equal(await visibleCount(incoming), 0, 'The held archive appeared before completion')

  // Observe requests through stable rendering, independent of list response latency.
  const refresh = 'mounted-archive-refresh'
  await gates.arm({
    id: refresh,
    kind: 'request',
    hold: false,
    name: 'runtime.archived_conversations.list',
  })
  await gates.release(pending.taskId)
  assert.equal(await visibleCount(current), 1, 'Archiving hid the previous row')
  await control.command('waitFor', incoming, { visible: true, stableMs: 300, timeoutMs: 10000 })
  assert.equal(await visibleCount(current), 1, 'Archiving replaced the previous row')
  assert.ok(!(await gates.read(refresh)), 'Archiving reloaded the full archive list')
  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', testId('new-chat-button'), { visible: true })
}

const HOME = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-empty-composer-frame"]`
const GUIDE = `${HOME} [data-testid="home-guide-toggle"]`

async function homeGuideCopy(control) {
  const language = await control.command('getAttribute', 'html', { value: 'lang' })
  const locale = language.startsWith('en') ? 'en' : 'zh-CN'
  const messages = new URL(`../../../src/i18n/locales/${locale}/common.json`, import.meta.url)
  return JSON.parse(await readFile(messages, 'utf8')).workbench.home_guide
}

async function verifyFirstTaskGuide(control) {
  await control.command('waitFor', `${GUIDE}[aria-expanded="true"]`, { visible: true })
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true })
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: 'My draft' })
  await control.command('clickWhenEnabled', `${HOME} [data-testid="home-guide-edit"]`, {
    visible: true,
  })
  assert.equal(await control.command('getValue', ACTIVE_COMPOSER_SELECTOR), 'My draft')
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
  await control.command('clickWhenEnabled', `${HOME} [data-testid="home-guide-example"]`, {
    visible: true,
  })
  const { example } = await homeGuideCopy(control)
  await control.command('waitFor', `${HOME} [data-testid="home-guide-edit"]`, { visible: true })
  await control.command('clickWhenEnabled', `${HOME} [data-testid="home-guide-models"]`, {
    visible: true,
  })
  await control.command('waitFor', testId('model-selector-menu'), { visible: true })
  await selectE2EModel(control)
  await control.command('clickWhenEnabled', GUIDE)
  await control.command('waitFor', `${HOME} [data-testid="home-next-tip"]`, { visible: true })
  assert.equal(
    await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR, { text: example }),
    example,
    'The example should remain an unsent draft after closing the guide'
  )
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
}

async function createArchiveTasks(control, workspacePath, uiTimeoutMs) {
  const name = 'Consecutive task archive'
  await control.command('seedLocalProject', 'body', {
    value: JSON.stringify({ projectKey, name, path: workspacePath }),
  })
  await reloadMainWindow(control)
  const { projectId } = await waitForSingleProjectByTitle(
    control,
    name,
    'The archive project did not appear',
    uiTimeoutMs
  )
  const row = testId('project-row-' + projectId)
  await control.command('hover', row)
  await control.command('clickWhenEnabled', row + ' ' + testId('project-new-conversation-button'))
  await control.command('waitFor', `${HOME} [data-testid="empty-project-title-button"]`, {
    visible: true,
  })
  await control.command('clickWhenEnabled', `${GUIDE}[aria-expanded="false"]`)
  await control.command('clickWhenEnabled', `${HOME} [data-testid="home-guide-example"]`, {
    visible: true,
  })
  const { project_example: projectExample } = await homeGuideCopy(control)
  assert.equal(
    await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR, { text: projectExample }),
    projectExample,
    'The project example should appear as an editable draft'
  )
  control.setScenario('checkpoint_task')
  const tasks = []
  for (let index = 0; index < 3; index++) {
    if (index > 0) {
      await control.command('navigate', 'body', { value: '/' })
      await control.command('clickWhenEnabled', testId('new-chat-button'))
      await control.command('waitFor', `${GUIDE}[aria-expanded="false"]`, { visible: true })
    }
    await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
    await selectE2EModel(control)
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
      value: `${CHECKPOINT_TASK_PROMPT} Consecutive archive fixture ${index + 1}.`,
    })
    await control.command('clickWhenEnabled', testId('send-message-button'))
    await control.command('waitFor', testId('message-assistant'), {
      text: CHECKPOINT_TASK_COMPLETION_TEXT,
      timeoutMs: uiTimeoutMs,
    })
    const task = currentRuntimeTaskFromDebugSnapshot(
      JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    )
    assert.ok(task?.taskId && task.deviceId, 'The archive fixture must have a runtime address')
    assert.ok(!tasks.some(previous => previous.taskId === task.taskId), 'Expected a new task')
    await waitForCompletedRuntimeTaskThread(control, task.taskId, uiTimeoutMs)
    tasks.push(task)
  }
  return tasks
}

export function createDesktopScenario({
  workspacePath,
  executorHome,
  resultDir,
  electronUserDataDirectory,
  restartDesktopApp,
  uiTimeoutMs,
  modelResponseTimeoutMs = uiTimeoutMs,
}) {
  let interceptActiveArchive = false
  let activePromptRequestCount = 0
  let heldStreamSequence = 0
  const streams = new Map()
  const unexpectedFollowups = []
  const gate = createCodexProtocolGate({ resultDir, kind: 'archive-terminal' })
  const missedSchedules = createMissedScheduleNotice({
    executorHome,
    restartDesktopApp,
    uiTimeoutMs,
  })
  const delegated = createDelegatedArchive({
    gate,
    uiTimeoutMs,
    modelResponseTimeoutMs,
    resultDir,
    // Both checks need a restart, so they share this one.
    restartDesktopApp: missedSchedules.restartAfterMissingBoth,
  })
  const standaloneSchedule = createAssistantStandaloneSchedule({
    executorHome,
    uiTimeoutMs,
    modelResponseTimeoutMs,
  })

  return {
    // Use the local assistant owner and local grants in this core checkpoint.
    appEnvironment: {
      WEWORK_E2E_CLOUD_BACKEND_URL: '',
      VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
      WEWORK_E2E_CLOUD_TOKEN: '',
      VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    },
    prepareApp: gate.prepareApp,
    async handleHttp(request, response, url) {
      if (!interceptActiveArchive || request.method !== 'POST') return false
      if (!['/responses', '/v1/responses'].includes(url.pathname)) return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (standaloneSchedule.handleModel(body, response)) return true
      const worker = delegated.handleModel(body, response)
      if (worker === true) return true
      const text = JSON.stringify(body.input ?? [])
      for (const followup of [QUEUED_ARCHIVE_FOLLOWUP_1, QUEUED_ARCHIVE_FOLLOWUP_2]) {
        if (text.includes(followup)) {
          unexpectedFollowups.push(followup)
          response.writeHead(200, {
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'content-type': 'text/event-stream; charset=utf-8',
          })
          response.end(
            createSse([
              responseCreated(`unexpected-${unexpectedFollowups.length}`),
              assistantMessage(`Unexpected execution of ${followup}`),
              responseCompleted(`unexpected-${unexpectedFollowups.length}`),
            ])
          )
          return true
        }
      }
      const matchedPrompt =
        worker ??
        [ACTIVE_QUEUED_ARCHIVE_PROMPT, STOP_TIMEOUT_ARCHIVE_PROMPT].find(prompt =>
          text.includes(prompt)
        )
      if (!matchedPrompt) return false
      if (matchedPrompt === ACTIVE_QUEUED_ARCHIVE_PROMPT) activePromptRequestCount += 1
      heldStreamSequence += 1
      const id = `active-queued-archive-${heldStreamSequence}`
      const stream = streamingTextEvents(id, 'Active turn held before archive')
      response.writeHead(200, {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
      })
      response.write(createSse(stream.start))
      response.write(
        createSse([
          {
            type: 'response.output_text.delta',
            item_id: stream.itemId,
            output_index: 0,
            content_index: 0,
            delta: 'Working',
          },
        ])
      )
      response.flushHeaders()
      const keepalive = setInterval(() => {
        if (response.writableEnded || response.destroyed) {
          clearInterval(keepalive)
          return
        }
        response.write(
          createSse([
            {
              type: 'response.output_text.delta',
              item_id: stream.itemId,
              output_index: 0,
              content_index: 0,
              delta: '.',
            },
          ])
        )
      }, 2500)
      response.once('close', () => clearInterval(keepalive))
      const promptStreams = streams.get(matchedPrompt) ?? []
      promptStreams.push({ id, response, stream, keepalive })
      streams.set(matchedPrompt, promptStreams)
      return true
    },

    async verify(control) {
      await verifyFirstTaskGuide(control)
      const tasks = await createArchiveTasks(control, workspacePath, uiTimeoutMs)
      const [first, second, third] = tasks.map(task => task.taskId)
      const logPath = join(electronUserDataDirectory, 'logs', 'executor-transport.log')
      const countTransportEnqueues = async () =>
        [
          ...(await readFile(logPath, 'utf8')).matchAll(
            /"method":"runtime\.tasks\.archive","stage":"background_queued"/g
          ),
        ].length
      const initialEnqueues = await countTransportEnqueues()
      const gates = runtimeTransportGates(control)

      try {
        for (const { taskId } of tasks) {
          await gates.arm({
            id: taskId,
            kind: 'request',
            name: archiveMethod,
            where: [{ path: 'params.taskId', equals: taskId }],
          })
        }
        for (const { taskId } of tasks) {
          await control.command('hover', taskRow(taskId))
          await control.command('clickWhenEnabled', testId(`runtime-local-task-archive-${taskId}`))
          await control.command('waitFor', testId(`runtime-local-task-archive-toast-${taskId}`), {
            visible: true,
          })
        }
        await gates.wait(first)
        await gates.wait(second)
        // The third undo window has elapsed while both requests are still held.
        await control.command('waitFor', testId(`runtime-local-task-archive-toast-${third}`), {
          visible: false,
          stableMs: 300,
        })
        assert.equal(
          (await countTransportEnqueues()) - initialEnqueues,
          2,
          'The third sidebar archive must wait outside the transport queue'
        )
        await gates.release(first)
        await gates.wait(third)
        await verifyMountedArchiveRefresh(control, gates, tasks[0], tasks[2])
        await gates.release(second)
      } finally {
        await gates.reset()
      }

      for (const { taskId } of tasks) {
        await control.command('waitFor', taskRow(taskId), { visible: false })
      }
      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      for (const task of tasks) {
        await control.command('waitFor', archiveButton(task))
      }

      interceptActiveArchive = true
      await verifyActiveQueuedArchiveStopsWithoutRestart(
        control,
        workspacePath,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        streams,
        () => activePromptRequestCount,
        unexpectedFollowups
      )
      await verifyRealStopTimeoutRefusalAndDesktopRetry(
        control,
        gate,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        streams
      )
      await missedSchedules.createSchedules(control)
      try {
        await delegated.verify(control, streams, {
          projectKey,
          workspacePath,
          executionMode: 'current_workspace',
        })
      } finally {
        for (const prompt of delegated.prompts) destroyHeldStreams(streams, prompt)
      }
      await standaloneSchedule.verify(control)
      await missedSchedules.verify(control)
    },
  }
}
