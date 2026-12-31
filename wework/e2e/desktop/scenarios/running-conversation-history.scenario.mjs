import { waitForPersistedComposerInput, waitForWorkbenchTask } from '../modules/workspace-flows.mjs'
import { ACTIVE_WORKSPACE } from '../modules/workbench-navigation.mjs'
import { verifySidebarPageTab } from '../modules/sidebar-page-tabs.mjs'
import { ensureProjectExpandedInActiveSidebar } from '../modules/project-sidebar.mjs'
import { assertMovedProject, moveTaskToProject } from '../modules/task-project-move.mjs'
import {
  LONG_HISTORY_ITEM_COUNT,
  PAGED_ITEM_COUNT,
  PAGED_ASSISTANT_ITEM,
  PAGED_ASSISTANT_BODY,
  appendLongRunningHistory,
  seedPaginatedTurnHistory,
  assertLargeHistoryTransfer,
  findRolloutPath,
  writeStoppedRunningHistoryFixtures,
} from '../modules/running-history-fixtures.mjs'
import {
  restoreCompleteRunningHistory,
  verifyHistoryReadResponsiveness,
  verifyTerminalHistoryRefresh,
} from '../modules/running-history-responsiveness.mjs'

import {
  waitForTranscriptState,
  waitForRestoredTranscript,
} from '../modules/transcript-restoration.mjs'
import { readRawRequestBody } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import {
  verifyOlderHistoryReadCancellation,
  verifyReleasedHistoryPosition,
} from '../modules/history-read-cancellation.mjs'
import { verifyRuntimeReceiptRecovery } from '../modules/runtime-receipt-recovery.mjs'
import { verifyBrowserWindowOwnership } from '../modules/browser-window-ownership.mjs'
import {
  LEGACY_PROMPT,
  LEGACY_ATTACHMENT_PREVIEW,
  LEGACY_MATCH_TURNS,
  assertFindInputFocus,
  verifyLegacySearch,
} from '../modules/legacy-history-search.mjs'
import {
  createCachedHistoryTask,
  verifyCachedHistorySearch,
} from '../modules/cached-history-search.mjs'
import {
  createSingleRootLocalProject,
  selectE2EModel,
  WORKBENCH_READY_TIMEOUT_MS,
} from '../modules/shared.mjs'
import {
  appendLegacyHistory,
  seedNativeTerminalHistory,
  terminalHistoryUserText,
  verifyNativeTerminalHistorySearch,
  waitForHighlightedHistoryMatch as waitForHighlightedSearchTarget,
  waitForHistorySearchCount,
} from '../modules/terminal-history-search.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const COMPOSER_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
const EXPAND_WINDOW = '[data-testid="workspace-window-expand"]'
const FIRST_PROMPT = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_FIRST'
const FIRST_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_FIRST_COMPLETE'
const SWITCH_PROMPT = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_SWITCH'
const SWITCH_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_SWITCH_COMPLETE'
const SECOND_PROMPT = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_SECOND'
const SECOND_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_SECOND_COMPLETE'
const RECOVERY_PROMPT = 'WEWORK_DESKTOP_E2E_HISTORY_RECEIPT_RECOVERY'
const RECOVERY_COMPLETION = 'WEWORK_DESKTOP_E2E_HISTORY_RECEIPT_RECOVERED'
const PAGED_PROMPT = 'WEWORK-DESKTOP-E2E-RUNNING-HISTORY-PAGED'
const PAGED_SEARCH_TERM = 'foo bar & baz'
const PAGED_REQUEST = `${PAGED_PROMPT} foo **bar** &amp; baz`
const PAGED_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNNING_HISTORY_PAGED_COMPLETE'
function sse(events) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function responseCreated(id) {
  return { type: 'response.created', response: { id } }
}

function assistantMessage(id, text) {
  return {
    type: 'response.output_item.done',
    item: {
      id: `${id}-message`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  }
}

function responseCompleted(id) {
  return {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  }
}

async function waitForNewTaskRow(control, knownRows, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const row = snapshot.testIds.find(
      testId => testId.startsWith('runtime-local-task-row-') && !knownRows.has(testId)
    )
    if (row) return row
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timed out waiting for the running-history task row')
}

async function seedLegacySearchHistory(executorHome, sqliteHome, task) {
  const threadId = task.thread_id
  assert.equal(typeof threadId, 'string', 'The legacy fixture has no Codex thread')
  const path = await findRolloutPath(join(executorHome, 'codex', 'sessions'), threadId)
  assert.ok(path, 'The legacy fixture rollout was not found')
  const rollout = (await readFile(path, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
  const metadata = rollout.find(record => record.type === 'session_meta')
  assert.ok(metadata?.payload, 'The legacy fixture rollout has no session metadata')
  metadata.payload.history_mode = 'legacy'
  const attachment = {
    clientUserMessageId: 'legacy-attachment-user',
    turnId: `legacy-search-turn-${LEGACY_MATCH_TURNS[0]}`,
    content: `${LEGACY_PROMPT} ${LEGACY_MATCH_TURNS[0]}`,
    attachments: [
      {
        id: -1,
        filename: 'notes.md',
        file_size: Buffer.byteLength(LEGACY_ATTACHMENT_PREVIEW),
        mime_type: 'text/markdown',
        status: 'ready',
        file_extension: '.md',
        created_at: '2026-10-20T00:00:00Z',
      },
    ],
  }
  const replies = appendLegacyHistory(
    rollout,
    'legacy-search-turn',
    index =>
      terminalHistoryUserText(
        index,
        LEGACY_MATCH_TURNS.includes(index)
          ? `${LEGACY_PROMPT} ${index}`
          : `Legacy search prompt ${index}`
      ),
    index => `Legacy search answer ${index}`,
    {
      ...attachment,
      message: `${attachment.content}\n\n# User-provided text attachments\nMIME Type: text/markdown\nContent: ${LEGACY_ATTACHMENT_PREVIEW}`,
    }
  )
  await writeFile(path, `${rollout.map(record => JSON.stringify(record)).join('\n')}\n`)
  const database = new DatabaseSync(join(sqliteHome, 'state_5.sqlite'))
  try {
    database.exec('PRAGMA busy_timeout = 10000')
    const result = database
      .prepare("UPDATE threads SET history_mode = 'legacy' WHERE id = ?")
      .run(threadId)
    assert.equal(Number(result.changes), 1, 'The legacy fixture thread metadata was not updated')
  } finally {
    database.close()
  }
  return [attachment, ...replies]
}

function transcriptRaceRecorder(resultDir) {
  const path = join(resultDir, 'running-conversation-history-race.jsonl')
  return async (stage, details = {}) => {
    await appendFile(
      path,
      `${JSON.stringify({
        recordedAt: new Date().toISOString(),
        stage,
        ...details,
      })}\n`
    )
  }
}

async function reloadWorkbench(control) {
  const readyCount = control.readyCount
  // Reload flushes durable storage before replacing the renderer and reconnecting.
  await control.command('reloadMainWindow', 'body', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  let timeout
  try {
    await Promise.race([
      control.awaitReadyAfter(readyCount),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('The reloaded control client did not reconnect')),
          WORKBENCH_READY_TIMEOUT_MS
        )
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
  // Control registration precedes device discovery and persisted task restoration.
  await waitForTranscriptState(
    control,
    snapshot =>
      snapshot.workbench?.isBootstrapping === false &&
      snapshot.workbench.runtimeWorkSummary.totalTasks > 0,
    'The reloaded workbench did not restore its task index',
    WORKBENCH_READY_TIMEOUT_MS
  )
}

async function verifyMoveToProject(control, { taskId, executorHome, timeoutMs }) {
  const targetPath = join(executorHome, 'task-move-target')
  await mkdir(targetPath, { recursive: true })
  await createSingleRootLocalProject(control, targetPath, 'Task move target')
  const { workbench } = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const row = '[data-testid="runtime-local-task-row-' + taskId + '"]'
  await control.command('click', row)
  const address = await waitForTaskAddress(control, taskId, timeoutMs)
  const moved = await moveTaskToProject(control, 'Task move target', address, timeoutMs)
  return { ...moved, projectId: workbench.currentProject.id }
}

async function openWorkspaceWindow(control, trigger) {
  const [ready] = await Promise.all([
    control.awaitReadyAfter(control.readyCount, WORKBENCH_READY_TIMEOUT_MS),
    trigger(),
  ])
  assert.ok(ready.windowLabel.startsWith('workspace-'), 'Expected a separate workspace window')
  const detached = {
    command: (...args) => control.commandForWindow(ready.windowLabel, ...args),
  }
  control.activateWindow('main')
  return detached
}

async function openConversationWindow(control, trigger) {
  const detached = await openWorkspaceWindow(control, trigger)
  await detached.command('waitFor', EXPAND_WINDOW, { visible: true, enabled: true })
  return detached
}

async function verifyCompactConversationWindow(control, taskId, startedAt, record) {
  const titlebarVisibleMs = performance.now() - startedAt
  await waitForWorkbenchTask(control, taskId, 'New window opened the wrong conversation')
  await control.command('waitFor', COMPOSER_SELECTOR, { visible: true, enabled: true })
  const composerReadyMs = performance.now() - startedAt
  // This scenario deliberately delays transcript reads. Keep them separate from shell readiness.
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      visible: true,
      text: FIRST_COMPLETION,
    }
  )
  await record('conversation-window-opened', {
    titlebarVisibleMs,
    composerReadyMs,
    transcriptVisibleMs: performance.now() - startedAt,
  })
  await control.command('waitFor', '[data-testid="chrome-titlebar"]', {
    text: FIRST_PROMPT,
    visible: true,
  })

  const fullControls = [
    'workspace-tab-strip',
    'titlebar-notifications',
    'desktop-sidebar',
    'desktop-sidebar-hover-edge',
    'desktop-sidebar-preview',
    'workbench-main-header',
  ]
    .map(id => `[data-testid="${id}"]`)
    .join(', ')
  assert.equal(
    Number(await control.command('getElementCount', fullControls)),
    0,
    'The conversation window mounted workbench controls before expansion'
  )
  const spacer = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="environment-info-panel-spacer"]`
  assert.equal(await control.command('getStyle', spacer, { value: 'width' }), '0px')
}

async function verifyConversationWindowExpansion(control, taskId, captureScreenshot) {
  const draft = 'Continue in this window'
  await control.command('fill', COMPOSER_SELECTOR, { value: draft })
  await waitForPersistedComposerInput(control, draft, 'The compact window did not accept input')
  await control.command('clickWhenEnabled', EXPAND_WINDOW)
  await control.command('waitFor', '[data-tab-kind="task"][aria-selected="true"]', {
    visible: true,
  })
  await control.command('waitFor', '[data-testid="desktop-sidebar"]')
  await control.command(
    'waitFor',
    '[data-testid="workbench-main-header"] [data-testid="toggle-right-workspace-panel-button"]',
    { visible: true }
  )
  await control.command('waitFor', EXPAND_WINDOW, { visible: false })
  await waitForWorkbenchTask(control, taskId, 'Expansion changed the selected conversation')
  assert.equal(
    await control.command('getValueWhenReady', COMPOSER_SELECTOR, { visible: true }),
    draft
  )
  await captureScreenshot(control, 'running-conversation-history-00-expanded.png')
  await control.command('fill', COMPOSER_SELECTOR, { value: '' })
  await waitForPersistedComposerInput(control, '', 'The expanded window did not clear its draft')
}

async function waitForTaskAddress(control, taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).workbench
    const address = state?.currentRuntimeTask
    if (address?.taskId === taskId) {
      const result = await requestExecutor(control, 'runtime.tasks.get', { address }, timeoutMs)
      if (result.task?.threadId) {
        return {
          ...address,
          threadId: result.task.threadId,
          workspacePath: result.task.workspacePath,
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The source task did not resolve its session before moving')
}

export function createDesktopScenario({
  captureScreenshot,
  codexSqliteHome,
  executorHome,
  resultDir,
  uiTimeoutMs,
  workspacePath,
}) {
  let active = false
  let restartDesktopApp
  let secondRequestReceivedResolve
  let pagedRequestReceivedResolve
  const pagedRequestReceived = new Promise(resolve => {
    pagedRequestReceivedResolve = resolve
  })
  let releasePagedResponseResolve
  const releasePagedResponse = new Promise(resolve => {
    releasePagedResponseResolve = resolve
  })
  let releaseSecondResponseResolve
  const secondRequestReceived = new Promise(resolve => {
    secondRequestReceivedResolve = resolve
  })
  const releaseSecondResponse = new Promise(resolve => {
    releaseSecondResponseResolve = resolve
  })

  return {
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },

    async handleHttp(request, response, url) {
      if (!active || request.method !== 'POST') return false
      if (!['/v1/responses', '/responses'].includes(url.pathname)) return false

      const body = await readRawRequestBody(request)
      const responseId = `wework-running-history-${Date.now()}`
      response.writeHead(200, {
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      })

      if (body.includes(RECOVERY_PROMPT)) {
        response.end(
          sse([
            responseCreated(responseId),
            assistantMessage(responseId, RECOVERY_COMPLETION),
            responseCompleted(responseId),
          ])
        )
        return true
      }

      if (body.includes(PAGED_PROMPT)) {
        response.flushHeaders()
        response.write(sse([responseCreated(responseId)]))
        pagedRequestReceivedResolve()
        await releasePagedResponse
        response.end(
          sse([assistantMessage(responseId, PAGED_COMPLETION), responseCompleted(responseId)])
        )
        return true
      }

      if (body.includes(SECOND_PROMPT)) {
        response.flushHeaders()
        response.write(sse([responseCreated(responseId)]))
        secondRequestReceivedResolve()
        await releaseSecondResponse
        response.end(
          sse([assistantMessage(responseId, SECOND_COMPLETION), responseCompleted(responseId)])
        )
        return true
      }

      if (body.includes(FIRST_PROMPT)) {
        response.end(
          sse([
            responseCreated(responseId),
            assistantMessage(responseId, FIRST_COMPLETION),
            responseCompleted(responseId),
          ])
        )
        return true
      }

      if (body.includes(SWITCH_PROMPT)) {
        response.end(
          sse([
            responseCreated(responseId),
            assistantMessage(responseId, SWITCH_COMPLETION),
            responseCompleted(responseId),
          ])
        )
        return true
      }

      response.end(sse([responseCreated(responseId), responseCompleted(responseId)]))
      return true
    },

    async verify(control) {
      active = true
      const recordTranscriptRace = transcriptRaceRecorder(resultDir)
      await createSingleRootLocalProject(control, workspacePath, 'running-conversation-history')
      await selectE2EModel(control)
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      const knownRows = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('runtime-local-task-row-')
        )
      )

      await control.command('fill', COMPOSER_SELECTOR, { value: FIRST_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.workbench?.activeTask?.title === FIRST_PROMPT &&
          Boolean(snapshot.workbench.activeLifecycle?.turn.latestId),
        'The first native history turn did not start',
        WORKBENCH_READY_TIMEOUT_MS
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: FIRST_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      const taskRowTestId = await waitForNewTaskRow(control, knownRows, uiTimeoutMs)
      const taskId = taskRowTestId.replace('runtime-local-task-row-', '')
      const taskRow = `[data-testid="${taskRowTestId}"]`
      const rowsAfterFirstTask = new Set(knownRows).add(taskRowTestId)

      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await control.command('fill', COMPOSER_SELECTOR, { value: SWITCH_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: SWITCH_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      const shortConversationComposer = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"] [data-testid="project-chat-composer"]`
      await control.command('waitFor', shortConversationComposer, {
        stableMs: 100,
        timeoutMs: uiTimeoutMs,
      })
      const [composer] = JSON.parse(
        await control.command('getElementMetrics', shortConversationComposer)
      )
      const [viewport] = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`
        )
      )
      assert.ok(
        composer && viewport,
        'The short conversation composer and viewport must be measurable'
      )
      assert.ok(
        viewport.bottom - composer.bottom >= 0 && viewport.bottom - composer.bottom <= 8,
        `The short conversation composer must stay at the viewport bottom: ${JSON.stringify({ composer, viewport })}`
      )
      const switchTaskRowTestId = await waitForNewTaskRow(control, rowsAfterFirstTask, uiTimeoutMs)
      const switchTaskId = switchTaskRowTestId.replace('runtime-local-task-row-', '')
      const switchTaskRow = `[data-testid="${switchTaskRowTestId}"]`
      const cachedTaskId = `${switchTaskId}-cached-search`
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === switchTaskId &&
          snapshot.pane?.transcript?.loading === false,
        'The task-switch fixture did not settle before the transcript race',
        uiTimeoutMs,
        ({ matched, snapshot }) =>
          recordTranscriptRace('task-switch-fixture-sample', {
            matched,
            taskId: snapshot.workbench?.currentRuntimeTask?.taskId ?? null,
            transcript: snapshot.pane?.transcript ?? null,
          })
      )

      const gates = runtimeTransportGates(control)
      await gates.arm({
        id: 'source-task-transcript',
        kind: 'response',
        name: 'runtime.tasks.transcript',
        where: [{ path: 'params.taskId', equals: taskId }],
      })
      await recordTranscriptRace('source-task-click-before')
      const sourceClickStartedAt = performance.now()
      await control.command('click', taskRow)
      await recordTranscriptRace('source-task-click-returned', {
        clickDurationMs: performance.now() - sourceClickStartedAt,
      })
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === taskId &&
          snapshot.pane?.transcript?.loading === true,
        'The source transcript request did not remain in flight',
        uiTimeoutMs,
        ({ matched, snapshot }) =>
          recordTranscriptRace('source-task-in-flight-sample', {
            matched,
            taskId: snapshot.workbench?.currentRuntimeTask?.taskId ?? null,
            transcript: snapshot.pane?.transcript ?? null,
          })
      )
      // Hold a completed successful read before switching. Switching earlier now
      // correctly cancels the read and cannot prove that a late success is ignored.
      const heldSourceTranscript = await gates.wait(
        'source-task-transcript',
        undefined,
        uiTimeoutMs
      )
      await recordTranscriptRace('cached-task-click-before')
      const cachedClickStartedAt = performance.now()
      await control.command('click', switchTaskRow)
      await recordTranscriptRace('cached-task-click-returned', {
        clickDurationMs: performance.now() - cachedClickStartedAt,
      })
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === switchTaskId &&
          snapshot.pane?.transcript?.loading === false,
        'Returning to the cached task retained another task transcript loading state',
        uiTimeoutMs,
        ({ matched, snapshot }) =>
          recordTranscriptRace('cached-task-settled-sample', {
            matched,
            taskId: snapshot.workbench?.currentRuntimeTask?.taskId ?? null,
            transcript: snapshot.pane?.transcript ?? null,
          })
      )
      assert.equal(
        heldSourceTranscript.value.params.taskId,
        taskId,
        'The held transcript did not belong to the source task'
      )
      assert.equal(
        heldSourceTranscript.deliveries,
        0,
        'The source transcript reached the renderer before the task switch'
      )
      await gates.save(resultDir, 'running-conversation-history-held-source.json', [
        'source-task-transcript',
      ])
      await gates.release('source-task-transcript')
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === switchTaskId &&
          snapshot.pane?.transcript?.loading === false,
        'The released source transcript replaced the cached task state',
        uiTimeoutMs
      )
      await gates.save(resultDir, 'running-conversation-history-released-source.json', [
        'source-task-transcript',
      ])
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: SWITCH_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      const renameInput = `[data-testid="rename-runtime-local-task-input-${taskId}"]`
      let doubleClickStartedAt
      const conversationWindow = await openConversationWindow(control, () =>
        control.command('doubleClick', taskRow, {
          onStarted: () => {
            doubleClickStartedAt = performance.now()
          },
        })
      )
      await verifyCompactConversationWindow(
        conversationWindow,
        taskId,
        doubleClickStartedAt,
        recordTranscriptRace
      )
      await waitForWorkbenchTask(control, taskId, 'Original window lost the selected conversation')
      for (const target of [control, conversationWindow]) {
        await target.command('waitFor', renameInput, { visible: false, timeoutMs: uiTimeoutMs })
      }
      await captureScreenshot(control, 'running-conversation-history-00-double-click.png', 'body')
      await captureScreenshot(conversationWindow, 'running-conversation-history-00-compact.png')
      await verifyConversationWindowExpansion(conversationWindow, taskId, captureScreenshot)
      await verifyBrowserWindowOwnership(control, conversationWindow, executorHome, taskId)
      await control.command('waitFor', '[data-testid="desktop-views"]', { visible: true })
      await control.command('waitFor', taskRow, { visible: true })

      const moved = await verifyMoveToProject(control, {
        taskId,
        executorHome,
        timeoutMs: uiTimeoutMs,
      })

      assert.ok(restartDesktopApp, 'The running-history scenario cannot restart Wework')
      await restartDesktopApp(async () => {
        const task = readPersistedRuntimeWorkTask(executorHome, switchTaskId)
        assert.ok(task?.thread_id, 'The completed native search task was missing')
        const cachedTask = createCachedHistoryTask(task)
        const replies = seedNativeTerminalHistory(codexSqliteHome, task.thread_id)
        writeStoppedRunningHistoryFixtures(executorHome, [task], {
          cachedTask,
          presentations: replies.map(presentation => ({ taskId: switchTaskId, presentation })),
        })
      })
      await control.command('waitFor', switchTaskRow, { timeoutMs: uiTimeoutMs })
      // A restored sidebar can have the destination collapsed. Prepare the switch
      // before starting the timed cancellation so the read is still in flight.
      await ensureProjectExpandedInActiveSidebar(control, {
        projectId: moved.projectId,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', taskRow, { visible: true, timeoutMs: uiTimeoutMs })
      await gates.arm({
        id: 'cancellation-initial-history',
        kind: 'response',
        name: 'runtime.tasks.transcript',
        where: [{ path: 'params.taskId', equals: switchTaskId }],
      })
      await control.command('clickWhenEnabled', switchTaskRow, { timeoutMs: uiTimeoutMs })
      await gates.wait('cancellation-initial-history', undefined, uiTimeoutMs)
      const nativeSearchAddress = await waitForTaskAddress(control, switchTaskId, uiTimeoutMs)
      await verifyOlderHistoryReadCancellation(control, {
        address: nativeSearchAddress,
        otherTaskId: taskId,
        resultDir,
        timeoutMs: uiTimeoutMs,
      })
      await verifyNativeTerminalHistorySearch(control, nativeSearchAddress, uiTimeoutMs)
      await verifyReleasedHistoryPosition(control, {
        address: nativeSearchAddress,
        resultDir,
        timeoutMs: uiTimeoutMs,
      })

      // Open a different task without leaving the history being read in the main window.
      for (const menuItem of [undefined, `runtime-local-task-menu-open-new-tab-${taskId}`]) {
        await verifySidebarPageTab(control, {
          selector: taskRow,
          menuItem,
          kind: 'task',
          verifyPage: () =>
            waitForWorkbenchTask(control, taskId, 'The tab opened the wrong conversation'),
        })
        await waitForWorkbenchTask(
          control,
          switchTaskId,
          'The tab replaced the original conversation'
        )
      }
      await control.command('contextMenu', taskRow)
      const menuWindow = await openConversationWindow(control, () =>
        control.command(
          'clickWhenEnabled',
          `[data-testid="runtime-local-task-menu-open-new-window-${taskId}"]`
        )
      )
      await waitForWorkbenchTask(menuWindow, taskId, 'The menu opened the wrong conversation')
      await waitForWorkbenchTask(
        control,
        switchTaskId,
        'The menu switched the original conversation'
      )

      await restartDesktopApp({
        // The physical in-flight cancellation has been verified. All remaining
        // races use transport gates, so paging need not repeat the artificial delay.
        appEnvironmentOverrides: { WEWORK_E2E_RUNTIME_TRANSCRIPT_DELAY_MS: '0' },
        afterStop: async () => {
          const task = readPersistedRuntimeWorkTask(executorHome, taskId)
          assert.ok(task, 'The running-history task was missing from persisted runtime storage')
          const threadId = task.thread_id
          assert.equal(typeof threadId, 'string', 'The running-history task has no Codex thread')
          const threadPath = await findRolloutPath(
            join(executorHome, 'codex', 'sessions'),
            threadId
          )
          assert.ok(threadPath, 'The running-history Codex rollout was not found')
          const rollout = await readFile(threadPath, 'utf8')
          const longHistory = appendLongRunningHistory(rollout, threadId)
          await appendFile(threadPath, `${longHistory}\n`, 'utf8')
          task.runtime_handle.cloudTranscript ??= {}
          // Persist the subscription history in the real Executor index before the renderer opens it.
          const subscriptions = Array.from({ length: 71 }, (_, index) => ({
            subscription_key: `active-check-${index}`,
            source: { name: 'Active repository check' },
            status: 'armed',
            resource_states: [
              {
                kind: 'change_request',
                provider: 'github',
                topicId: String(index),
                observedAt: '2026-10-20T00:00:00Z',
                data: { summary: 'x'.repeat(16 * 1024) },
              },
            ],
          }))
          assert.ok(Buffer.byteLength(JSON.stringify(subscriptions)) > 1024 * 1024)
          const delivered = {
            ...subscriptions[0],
            status: 'delivered',
            source: {
              name: 'test-org/test-repo',
              providerId: '@wegent/dsh-connection-git/github',
              profile: JSON.stringify(['https://github.com', 'fixture']),
              kind: 'repository',
              monitoredObjects: [{ entityKind: 'change_request', number: 1 }],
            },
            handled_events: [
              {
                topicId: 'https://github.com/test-org/test-repo/pull/1',
                external: {
                  objectKind: 'check_run',
                  headSha: 'fixture-head',
                  conclusion: 'failure',
                },
              },
            ],
          }
          task.runtime_handle.connectionEventSubscriptions = [
            ...subscriptions,
            { ...delivered, subscription_key: 'delivered-first' },
            {
              ...delivered,
              subscription_key: 'delivered-duplicate',
              source: {
                ...delivered.source,
                monitoredObjects: [
                  ...delivered.source.monitoredObjects,
                  { entityKind: 'workflow_run', number: 2 },
                ],
              },
            },
            { ...delivered, subscription_key: 'delivered-no-failure', handled_events: [] },
          ]
          const legacyTask = readPersistedRuntimeWorkTask(executorHome, switchTaskId)
          assert.ok(legacyTask, 'The legacy search task was missing from persisted runtime storage')
          const legacyReplies = await seedLegacySearchHistory(
            executorHome,
            codexSqliteHome,
            legacyTask
          )
          writeStoppedRunningHistoryFixtures(executorHome, [task, legacyTask], {
            presentations: legacyReplies.map(presentation => ({
              taskId: switchTaskId,
              presentation,
            })),
          })
        },
      })
      await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
        timeoutMs: uiTimeoutMs,
      })
      const lookup = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
      const delivered = lookup.task.runtimeHandle.connectionEventSubscriptions.filter(
        subscription => subscription.status === 'delivered'
      )
      assert.equal(delivered.length, 1, 'Duplicate and unused delivered waits must be omitted')
      assert.equal(delivered[0].handled_events[0].external.headSha, 'fixture-head')
      assert.equal(delivered[0].resource_states, undefined, 'Delivered snapshots must be omitted')
      // Reproduce the rejected request using the handle returned by the real Executor.
      await assert.rejects(
        requestExecutor(
          control,
          'runtime.tasks.get',
          { taskId, runtimeHandle: lookup.task.runtimeHandle },
          uiTimeoutMs
        ),
        /HTTP 413: Executor request exceeds size limit/
      )
      await assertMovedProject(control, moved.projectKey, moved.address, uiTimeoutMs)
      await verifyHistoryReadResponsiveness(
        control,
        moved.address,
        resultDir,
        uiTimeoutMs,
        executorHome
      )
      // The 177s/233s incident showed that automatic full hydration bypassed the
      // normal page budget. Browse the actual UI pages and retain the complete-history assertions.
      const hydratedSnapshot = await restoreCompleteRunningHistory(control, taskId, uiTimeoutMs)
      assert.ok(
        hydratedSnapshot.runtimeConversationCache?.messageEntries >= 1,
        'The long running transcript was not restored into the conversation cache'
      )
      assert.ok(
        hydratedSnapshot.runtimeAssistantDisplayItemCount >= LONG_HISTORY_ITEM_COUNT,
        'The restored conversation did not include the complete long tool history'
      )
      await assertLargeHistoryTransfer(executorHome, taskId, moved.address.threadId)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: FIRST_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      await verifyLegacySearch(control, switchTaskId, uiTimeoutMs)
      await control.command(
        'clickWhenEnabled',
        `[data-testid="runtime-local-task-row-${cachedTaskId}"]`,
        { timeoutMs: uiTimeoutMs }
      )
      const cachedAddress = await waitForTaskAddress(control, cachedTaskId, uiTimeoutMs)
      await verifyCachedHistorySearch(
        control,
        query =>
          requestExecutor(
            control,
            'runtime.tasks.transcript.search',
            { address: cachedAddress, query },
            uiTimeoutMs
          ),
        uiTimeoutMs
      )
      await control.command('click', taskRow)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: FIRST_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      await control.command('fill', COMPOSER_SELECTOR, { value: SECOND_PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await Promise.race([
        secondRequestReceived,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('The running-history follow-up request was not received')),
            uiTimeoutMs
          )
        ),
      ])
      await control.command('waitFor', '[data-testid="pause-response-button"]', {
        timeoutMs: uiTimeoutMs,
      })

      // Publish capabilities while model work is deliberately held open, then
      // start another real task. This reproduces the queued-writer startup stall.
      const cleared = JSON.parse(
        await control.command('clearLocalExecutorConnectors', 'body', {
          timeoutMs: uiTimeoutMs,
        })
      )
      assert.equal(cleared.configured, false)
      assert.notEqual(cleared.stale, true, 'The connector clear was discarded as stale')
      const rowsBeforePagedTask = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds
      )
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await control.command('fill', COMPOSER_SELECTOR, { value: PAGED_REQUEST })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      const pagedRowId = await waitForNewTaskRow(control, rowsBeforePagedTask, uiTimeoutMs)
      const pagedTaskId = pagedRowId.replace('runtime-local-task-row-', '')
      const pagedAddress = await waitForTaskAddress(control, pagedTaskId, uiTimeoutMs)
      await Promise.race([
        pagedRequestReceived,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('The paginated-history model request was not received')),
            uiTimeoutMs
          )
        ),
      ])
      await control.command('waitFor', '[data-testid="pause-response-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await seedPaginatedTurnHistory(
        codexSqliteHome,
        pagedAddress.threadId,
        pagedAddress.workspacePath,
        uiTimeoutMs
      )
      const persistedSearch = await requestExecutor(
        control,
        'runtime.tasks.transcript.search',
        { address: pagedAddress, query: PAGED_SEARCH_TERM },
        uiTimeoutMs
      )
      assert.equal(persistedSearch.totalMatches, 1, 'Persisted search missed rendered user text')
      assert.equal(persistedSearch.matches.length, 1)
      assert.ok(persistedSearch.matches[0].cursor?.startsWith('wework-codex-search:'))
      const anchorSearch = await requestExecutor(
        control,
        'runtime.tasks.transcript.search',
        { address: pagedAddress, query: PAGED_ASSISTANT_BODY },
        uiTimeoutMs
      )
      assert.equal(anchorSearch.totalMatches, 1)
      assert.equal(anchorSearch.matches[0].itemId, PAGED_ASSISTANT_ITEM)
      const anchorMessageId = `runtime-view:${anchorSearch.matches[0].turnId}:assistant`
      const pageRequest = { address: pagedAddress, limit: 50 }
      // Every native page includes hydration and transfer of the 1,250-item fixture,
      // including reads without refresh while the turn is running. UI controls
      // keep their separate interaction budget and responsiveness assertions.
      const nativePage = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        {
          ...pageRequest,
          refresh: true,
        },
        WORKBENCH_READY_TIMEOUT_MS
      )
      assert.equal(nativePage.hasMoreBefore, true, 'The fixture must exceed the native item budget')
      assert.ok(nativePage.beforeCursor?.startsWith('wework-codex-timeline:'))
      assert.ok(
        nativePage.turns.every(turn => turn.items.every(item => item.id !== PAGED_ASSISTANT_ITEM)),
        'The anchor search must require loading an older native item'
      )
      const cachedPage = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        pageRequest,
        WORKBENCH_READY_TIMEOUT_MS
      )
      assert.equal(cachedPage.hasMoreBefore, true, 'The live cache hid older native items')
      assert.equal(
        cachedPage.beforeCursor,
        nativePage.beforeCursor,
        'The live cache lost the native cursor'
      )
      const olderPage = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        {
          ...pageRequest,
          beforeCursor: cachedPage.beforeCursor,
        },
        WORKBENCH_READY_TIMEOUT_MS
      )
      assert.ok(olderPage.messages.length > 0, 'The older native page was not loaded')
      assert.notEqual(
        olderPage.beforeCursor,
        cachedPage.beforeCursor,
        'Pagination returned the live cache again'
      )

      await reloadWorkbench(control)
      await control.command('waitFor', `[data-testid="${pagedRowId}"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', `[data-testid="${pagedRowId}"]`)
      // A collapsed processing summary leaves the boundary near the viewport.
      // Automatic pagination must restore the complete turn without a button.
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.pane?.currentRuntimeTask?.taskId === pagedTaskId &&
          snapshot.pane.transcript.loading === false &&
          snapshot.pane.transcript.loadingMoreBefore === false &&
          snapshot.pane.transcript.hasMoreBefore === false,
        'Automatic native item pagination did not finish',
        WORKBENCH_READY_TIMEOUT_MS
      )
      const loadOlder = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="load-older-runtime-transcript-button"]`
      const paginatedPane = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      ).pane
      assert.ok(
        paginatedPane.messageSummary.activeAssistantMessage,
        'The running turn disappeared after native history pagination'
      )
      assert.equal(
        paginatedPane.messageSummary.lastMessage?.id,
        paginatedPane.messageSummary.activeAssistantMessage.id,
        'History pagination placed an older reply after the live assistant'
      )
      const nativeSnapshot = JSON.parse(await control.command('performanceSnapshot', 'body'))
      assert.ok(
        nativeSnapshot.runtimeAssistantDisplayItemCount >= PAGED_ITEM_COUNT,
        'The UI did not restore the middle of the running native turn'
      )
      // Restore a partially loaded live view before testing isolated search pages.
      await control.command('click', taskRow)
      await reloadWorkbench(control)
      await control.command('waitFor', `[data-testid="${pagedRowId}"]`)
      await gates.arm({
        id: 'paged-search-initial-transcript',
        kind: 'response',
        name: 'runtime.tasks.transcript',
        where: [{ path: 'params.taskId', equals: pagedTaskId }],
      })
      const findInput = '[data-testid="conversation-find-input"]'
      try {
        await control.command('click', `[data-testid="${pagedRowId}"]`)
        await gates.wait('paged-search-initial-transcript', undefined, WORKBENCH_READY_TIMEOUT_MS)
        // Open find before the real initial response arrives. Find owns its
        // isolated history and suspends automatic pagination of the reading view.
        await control.command('nativePress', COMPOSER_SELECTOR, {
          key: `${process.platform === 'darwin' ? 'Meta' : 'Control'}+F`,
        })
        await assertFindInputFocus(control, findInput)
      } finally {
        await gates.release('paged-search-initial-transcript')
      }
      // Task-index readiness does not include the deliberately delayed transcript read.
      await waitForRestoredTranscript(control, pagedTaskId, WORKBENCH_READY_TIMEOUT_MS)
      await control.command('waitFor', loadOlder)
      const originalSearchPane = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      ).pane
      const comparison = originalSearchPane.messageStyleComparison
      const partialAssistant = [comparison.transcriptLoaded, comparison.currentStreaming].find(
        message => message?.id === anchorMessageId
      )
      assert.ok(partialAssistant, 'The partially loaded anchor assistant was not projected')
      assert.equal(partialAssistant.hasVisibleContent, false, 'The older body was already loaded')
      assert.ok(
        partialAssistant.blockCount < PAGED_ITEM_COUNT,
        'The live turn was already complete'
      )
      await control.command('fill', findInput, { value: `${PAGED_PROMPT}_NO_MATCH` })
      await waitForHistorySearchCount(control, '0 个结果', uiTimeoutMs)
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="conversation-find-loading-icon"]')
        ),
        0,
        'An unsuccessful history search did not settle'
      )
      await control.command('fill', findInput, { value: PAGED_SEARCH_TERM })
      await waitForHistorySearchCount(control, '1 / 1', uiTimeoutMs)
      assert.equal(
        (await control.command('getText', '[data-testid="conversation-find-count"]')).trim(),
        '1 / 1 个结果',
        'Conversation search must find exactly one historical prompt'
      )
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="conversation-find-retry"]')),
        0,
        'Conversation search reported a history failure after native item pagination'
      )
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="conversation-find-loading-icon"]')
        ),
        0,
        'Conversation search kept loading after locating the historical match'
      )
      await control.command('waitFor', '[data-testid="user-message-content"]', {
        text: `${PAGED_PROMPT} ${PAGED_SEARCH_TERM}`,
      })
      await waitForHighlightedSearchTarget(
        control,
        `${PAGED_PROMPT} ${PAGED_SEARCH_TERM}`,
        uiTimeoutMs
      )
      // The prompt is already cached. Only the older assistant item exercises isolated hydration.
      await control.command('fill', findInput, { value: PAGED_ASSISTANT_BODY })
      await waitForHistorySearchCount(control, '1 / 1', uiTimeoutMs)
      const anchorMessage = `${ACTIVE_WORKBENCH_SELECTOR} [data-message-id="${anchorMessageId}"]`
      await waitForHighlightedSearchTarget(
        control,
        PAGED_ASSISTANT_BODY,
        uiTimeoutMs,
        `${anchorMessage} [data-testid="assistant-message-content"]`,
        0
      )
      await control.command('expandProcessingSummaries', 'body')
      const toolStats = `${anchorMessage} [data-testid="processing-tool-stats"]`
      await control.command('waitFor', toolStats, { text: String(PAGED_ITEM_COUNT) })
      assert.equal(
        (await control.command('getText', toolStats)).trim(),
        String(PAGED_ITEM_COUNT),
        'The isolated search page must project every tool in the anchor turn'
      )
      for (const index of [0, PAGED_ITEM_COUNT - 1]) {
        const tool = `${anchorMessage} [data-processing-block-id="paged-history-command-${index}"]`
        await control.command('waitFor', tool)
        await control.command('scrollIntoView', tool)
        await control.command('waitFor', tool, { visible: true })
      }
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="conversation-find-retry"]')),
        0,
        'Loading the complete anchor turn must not report a history failure'
      )
      await gates.arm({
        id: 'paged-search-restored-pagination',
        kind: 'response',
        name: 'runtime.tasks.transcript',
        where: [{ path: 'params.taskId', equals: pagedTaskId }],
      })
      await control.command('nativePress', findInput, { key: 'Escape' })
      await waitForTranscriptState(
        control,
        snapshot =>
          snapshot.pane?.transcript?.hasMoreBefore === true &&
          snapshot.pane?.transcript?.loading === false,
        'Search changed the original conversation pagination state',
        uiTimeoutMs
      )
      const restoredSearchPane = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      ).pane
      assert.deepEqual(restoredSearchPane.messageSummary, originalSearchPane.messageSummary)
      assert.deepEqual(
        restoredSearchPane.transcript.loadedRanges,
        originalSearchPane.transcript.loadedRanges
      )
      // Restoration need not cross the prefetch threshold. Remove the guard
      // whether or not an automatic read reached it during the assertions.
      await gates.reset()
      await verifyTerminalHistoryRefresh(control, {
        taskId: pagedTaskId,
        completion: PAGED_COMPLETION,
        release: releasePagedResponseResolve,
        timeoutMs: uiTimeoutMs,
        resultDir,
      })
      await control.command('click', taskRow)

      await reloadWorkbench(control)
      await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await assertMovedProject(control, moved.projectKey, moved.address, uiTimeoutMs)
      await control.command('waitFor', '[data-testid="message-user"]', {
        text: SECOND_PROMPT,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="runtime-transcript-error"]')
        ),
        0,
        'The persisted subscription history must not prevent conversation reload'
      )
      // Reload restores a bounded tail; the first reply precedes the seeded tools.
      await restoreCompleteRunningHistory(control, taskId, uiTimeoutMs)
      await captureScreenshot(
        control,
        'running-conversation-history-01-reloaded-while-running.png',
        ACTIVE_WORKBENCH_SELECTOR
      )

      const transcriptText = await control.command(
        'getText',
        [
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`,
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        ].join(', ')
      )
      assert.ok(
        transcriptText.includes(FIRST_COMPLETION),
        'Reloading a running conversation lost the previous assistant response'
      )

      await verifyRuntimeReceiptRecovery(control, {
        address: moved.address,
        prompt: RECOVERY_PROMPT,
        completion: RECOVERY_COMPLETION,
        releaseActiveResponse: async () => {
          releaseSecondResponseResolve()
          await control.command('waitFor', '[data-testid="message-assistant"]', {
            text: SECOND_COMPLETION,
            timeoutMs: uiTimeoutMs,
          })
          await assertMovedProject(control, moved.projectKey, moved.address, uiTimeoutMs)
        },
        resultDir,
        timeoutMs: uiTimeoutMs,
      })
      // The isolated app teardown closes this last session window with the main window.
      const pending = `${ACTIVE_WORKSPACE} [data-testid="workspace-tab-select-pending-interactions"]`
      await control.command('contextMenu', pending)
      const pendingWindow = await openWorkspaceWindow(control, () =>
        control.command('clickWhenEnabled', '[data-testid="workspace-page-open-new-window"]', {
          visible: true,
        })
      )
      await pendingWindow.command('waitFor', '[data-testid="runtime-interactions-page"]', {
        visible: true,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await control.command('waitFor', `${pending}[aria-selected="false"]`, { visible: true })
      await waitForWorkbenchTask(control, taskId, 'Opening Pending replaced the main conversation')
      active = false
    },

    diagnostics() {
      return { active }
    },
  }
}
