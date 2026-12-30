import {
  CONVERSATION_QUEUE_PROMPTS,
  createHeldQueueModel,
  verifyBackgroundConversationQueues,
  waitForRequestCount,
  verifyCapacityBlockedQueueActions,
  verifyQueuedWorktreeStartsWhenSlotOpens,
  verifyRuntimeQueuePriority,
  verifyQueueStaysBlockedAtCapacity,
} from '../modules/runtime-queue-controls.mjs'
import { createConcurrencyExecutionVerification } from '../modules/runtime-concurrency-execution.mjs'
import { createGoalConcurrencyVerification } from '../modules/runtime-goal-concurrency.mjs'
import { createBoardRefreshVerification } from '../modules/board-refresh-isolation.mjs'
import { verifyIndependentConcurrencySettings } from '../modules/runtime-concurrency-settings.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyQueuedWorktreeCancellation } from '../modules/cloud-worktree-flows.mjs'

import { ensureProjectExpandedInActiveSidebar } from '../modules/project-sidebar.mjs'
import {
  readPersistedRuntimeWorkTask,
  waitForCompletedRuntimeTaskThread,
} from '../modules/runtime-task-evidence.mjs'
import { createSingleRootLocalProject, selectE2EModel } from '../modules/shared.mjs'
import {
  assertProjectRunningStatus,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import { handleEmptyReplyPrediction } from '../modules/response-protocol.mjs'

export { assertQueuePosition } from '../modules/runtime-queue-controls.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const ACTIVE_WORKSPACE_TAB_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'
const COMPOSER_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
const PROMPTS = {
  first: 'QUEUE_1_RUNNING_WEWORK_DESKTOP_E2E',
  second: 'QUEUE_2_WAITING_WEWORK_DESKTOP_E2E',
  withdraw: 'QUEUE_WITHDRAW_WORKTREE_WEWORK_DESKTOP_E2E',
  third: 'QUEUE_3_WAITING_WEWORK_DESKTOP_E2E',
  fourth: 'QUEUE_4_RUNNING_BEFORE_LIMIT_INCREASE_WEWORK_DESKTOP_E2E',
  fifth: 'QUEUE_5_STARTS_AFTER_LIMIT_INCREASE_WEWORK_DESKTOP_E2E',
  followUpCancel: 'QUEUE_FOLLOW_UP_CANCEL_WEWORK_DESKTOP_E2E',
  followUpForce: 'QUEUE_FOLLOW_UP_FORCE_WEWORK_DESKTOP_E2E',
  ...CONVERSATION_QUEUE_PROMPTS,
}

async function waitForNewTaskRow(control, knownRows, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const next = snapshot.testIds.find(
      testId => testId.startsWith('runtime-local-task-row-') && !knownRows.has(testId)
    )
    if (next) return next
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timed out waiting for a newly queued runtime task row')
}

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function sendNewTask(
  control,
  newConversationSelector,
  knownRows,
  prompt,
  timeoutMs,
  executionMode = 'local_path'
) {
  await control.command('clickWhenEnabled', newConversationSelector, {
    timeoutMs,
  })
  await control.command('waitFor', COMPOSER_SELECTOR)
  await selectE2EModel(control, undefined, undefined, ACTIVE_WORKBENCH_SELECTOR)
  await control.command('waitFor', '[data-testid="execution-mode-button"]')
  await control.command('click', '[data-testid="execution-mode-button"]')
  const executionModeSelector =
    executionMode === 'git_worktree'
      ? '[data-testid="execution-mode-git-worktree-button"]'
      : '[data-testid="execution-mode-current-workspace-button"]'
  await control.command('clickWhenEnabled', executionModeSelector)
  await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
  await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
  const rowTestId = await waitForNewTaskRow(control, knownRows, timeoutMs)
  knownRows.add(rowTestId)
  return {
    rowTestId,
    taskId: rowTestId.replace('runtime-local-task-row-', ''),
  }
}

async function waitForSnapshot(control, predicate, message, timeoutMs) {
  const startedAt = Date.now()
  let lastSnapshot = null
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    lastSnapshot = snapshot
    if (predicate(snapshot)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`${message}; last testIds=${JSON.stringify(lastSnapshot?.testIds ?? [])}`)
}

async function prepareScreenshot(control, hoverSelector = '[data-testid="new-chat-button"]') {
  await control.command('press', 'body', { key: 'Escape' })
  if (hoverSelector) {
    await control.command('hover', hoverSelector)
  }
  await new Promise(resolve => setTimeout(resolve, 500))
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
  resultDir,
}) {
  const ownerConcurrency = createConcurrencyExecutionVerification({ workspacePath, uiTimeoutMs })
  const goalConcurrency = createGoalConcurrencyVerification({ workspacePath, uiTimeoutMs })
  const boardRefresh = createBoardRefreshVerification({ workspacePath, uiTimeoutMs, resultDir })
  let active = false
  const { requests, cancelledRequests, releases, respond } = createHeldQueueModel(PROMPTS)

  return {
    async handleHttp(request, response, url) {
      if (!active || request.method !== 'POST') return false
      if (!['/v1/responses', '/responses'].includes(url.pathname)) return false

      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (await ownerConcurrency.handleBody(body, response)) return true
      if (await goalConcurrency.handleBody(body, response)) return true
      if (await boardRefresh.handleBody(body, response)) return true
      return respond(request, response, body)
    },

    async verify(control) {
      active = true
      await control.command('waitFor', '[data-testid="settings-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      const shellSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      if (shellSnapshot.testIds.includes('desktop-sidebar-hover-edge')) {
        await control.command('toggleSidebar', 'body')
        await control.command('waitFor', '[data-testid="desktop-sidebar"]', {
          timeoutMs: uiTimeoutMs,
        })
      }
      await control.command('click', '[data-testid="settings-button"]')
      await control.command('click', '[data-testid="settings-menu-button"]')
      await control.command(
        'waitFor',
        '[data-testid="general-max-concurrent-tasks-select"]:enabled',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('select', '[data-testid="general-max-concurrent-tasks-select"]', {
        value: '1',
      })
      await control.command(
        'waitFor',
        '[data-testid="general-max-concurrent-tasks-select"]:enabled',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      assert.equal(
        await control.command('getValue', '[data-testid="general-max-concurrent-tasks-select"]'),
        '1',
        'The runtime concurrency setting did not update to one'
      )
      await verifyIndependentConcurrencySettings(control, uiTimeoutMs, captureScreenshot)
      await prepareScreenshot(control, null)
      await captureScreenshot(control, 'runtime-queue-01-limit-one.png', 'body')
      await control.command('click', '[data-testid="settings-back-button"]')
      await createSingleRootLocalProject(control, workspacePath, 'runtime-task-queue')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      const createdProjectSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      const createdProjectId = createdProjectSnapshot.workbench?.currentProject?.id
      assert.ok(createdProjectId, 'The created queue project did not become the active project')
      const newConversationSelector =
        `[data-testid="project-row-${createdProjectId}"] ` +
        '[data-testid="project-new-conversation-button"]'
      await control.command('waitFor', newConversationSelector, {
        timeoutMs: uiTimeoutMs,
      })

      const initialSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      const knownRows = new Set(
        initialSnapshot.testIds.filter(testId => testId.startsWith('runtime-local-task-row-'))
      )
      const first = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.first,
        uiTimeoutMs
      )
      await waitForRequestCount(requests, 1, uiTimeoutMs)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar"] [data-testid="runtime-local-task-running-${first.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
        }
      )

      const requestsBefore = requests.length
      const withdrawn = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.withdraw,
        uiTimeoutMs,
        'git_worktree'
      )
      const withdrawnState = await waitForWorkbenchDebugState(
        control,
        value =>
          value.workbench?.currentRuntimeTask?.taskId === withdrawn.taskId &&
          value.workbench.currentRuntimeTask.workspacePath,
        'The queued task did not expose its planned local Worktree',
        uiTimeoutMs
      )
      await verifyQueuedWorktreeCancellation({
        control,
        workspacePath,
        queued: {
          ...withdrawn,
          workspacePath: withdrawnState.workbench.currentRuntimeTask.workspacePath,
        },
        readArchived: taskId => readPersistedRuntimeWorkTask(executorHome, taskId)?.archived,
        requestsBefore,
        readModelCount: () => requests.length,
      })
      const projectButtonSelector =
        '[data-testid="project-row-' + createdProjectId + '"] [data-testid="project-item-button"]'
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', projectButtonSelector)
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: false,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'runtime-queue-project-01-collapsed-running.png', 'body')
      await control.command('click', projectButtonSelector)
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: true,
        timeoutMs: uiTimeoutMs,
      })

      const second = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.second,
        uiTimeoutMs,
        'git_worktree'
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar"] [data-testid="runtime-local-task-queued-${second.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      const { requireVisible: sidebarVisible, sidebarSelector } =
        await ensureProjectExpandedInActiveSidebar(control, { timeoutMs: uiTimeoutMs })
      await control.command(
        'scrollIntoView',
        `${sidebarSelector} [data-testid="runtime-local-task-queued-${second.taskId}"]`
      )
      await control.command(
        'waitFor',
        `${sidebarSelector} [data-testid="runtime-local-task-queued-${second.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
          visible: sidebarVisible,
        }
      )
      const queuedWorktreeSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      assert.equal(
        queuedWorktreeSnapshot.workbench?.currentRuntimeTask?.taskId,
        second.taskId,
        'The queued worktree task was not the active conversation'
      )
      const queuedWorktreePath = queuedWorktreeSnapshot.workbench?.currentRuntimeTask?.workspacePath
      assert.ok(queuedWorktreePath, 'The queued worktree task did not expose its planned path')
      assert.equal(
        await pathExists(queuedWorktreePath),
        false,
        'The queued task created its worktree before a concurrency slot was available'
      )
      const third = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.third,
        uiTimeoutMs
      )
      await control.command(
        'waitFor',
        `${sidebarSelector} [data-testid="runtime-local-task-queued-${third.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
          visible: sidebarVisible,
        }
      )
      assert.deepEqual(
        requests,
        [PROMPTS.first],
        'Queued tasks reached the model before a slot opened'
      )
      await verifyRuntimeQueuePriority({
        control,
        waiting: second,
        priority: third,
        selectorPrefix: `${sidebarSelector} `,
        visible: sidebarVisible,
        timeoutMs: uiTimeoutMs,
        queueAction: 'click',
        async verifyInitialPositions(position) {
          await prepareScreenshot(control)
          await position(
            second,
            '1',
            'The first queue position was lost after work-list refreshes settled'
          )
          await position(
            third,
            '2',
            'The second queue position was lost after work-list refreshes settled'
          )
          await captureScreenshot(control, 'runtime-queue-02-two-tasks-queued.png', 'body')
        },
        async verifyReorderedPositions(position) {
          await prepareScreenshot(control)
          await position(
            third,
            '1',
            'The reordered first position was lost after work-list refreshes settled'
          )
          await position(
            second,
            '2',
            'The reordered second position was lost after work-list refreshes settled'
          )
          await captureScreenshot(control, 'runtime-queue-03-reordered.png', 'body')
        },
        async observeForceStart() {
          await waitForRequestCount(requests, 2, uiTimeoutMs)
          assert.deepEqual(
            requests,
            [PROMPTS.first, PROMPTS.third],
            'Force start did not bypass the concurrency limit for the selected queued task'
          )
        },
      })
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', projectButtonSelector)
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: false,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', projectButtonSelector)
      await assertProjectRunningStatus(control, createdProjectId, {
        expanded: true,
        timeoutMs: uiTimeoutMs,
      })
      await prepareScreenshot(control)
      await captureScreenshot(control, 'runtime-queue-04-force-started.png', 'body')

      releases.get(PROMPTS.first)?.()
      await new Promise(resolve => setTimeout(resolve, 500))
      await verifyQueueStaysBlockedAtCapacity({
        readCapacity: async () =>
          (await requestExecutor(control, 'runtime.capacity.get', {}, uiTimeoutMs)).categories
            .personal,
        readModelCount: () => requests.length,
        expectedModelCount: 2,
        remainingTaskId: third.taskId,
        timeoutMs: uiTimeoutMs,
      })
      await verifyQueuedWorktreeStartsWhenSlotOpens({
        releaseRunningTask: () => releases.get(PROMPTS.third)?.(),
        async waitForQueuedModelRequest() {
          await waitForRequestCount(requests, 3, uiTimeoutMs)
          assert.deepEqual(
            requests,
            [PROMPTS.first, PROMPTS.third, PROMPTS.second],
            'The reordered queue did not determine the next execution order'
          )
        },
        worktreeExists: () => pathExists(queuedWorktreePath),
      })
      releases.get(PROMPTS.second)?.()
      await control.command('click', `${sidebarSelector} [data-testid="${second.rowTestId}"]`)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: `${PROMPTS.second}_COMPLETE`,
          timeoutMs: uiTimeoutMs,
        }
      )
      await prepareScreenshot(control)
      await captureScreenshot(control, 'runtime-queue-05-drained-in-order.png', 'body')

      const fourth = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.fourth,
        uiTimeoutMs
      )
      await waitForRequestCount(requests, 4, uiTimeoutMs)
      await control.command(
        'waitFor',
        `${sidebarSelector} [data-testid="runtime-local-task-running-${fourth.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
          visible: sidebarVisible,
        }
      )
      await control.command('click', `${sidebarSelector} [data-testid="${second.rowTestId}"]`)
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await prepareScreenshot(control)
      await captureScreenshot(control, 'runtime-queue-follow-up-00-capacity-full.png', 'body')
      await verifyCapacityBlockedQueueActions({
        control,
        cancelPrompt: PROMPTS.followUpCancel,
        forcePrompt: PROMPTS.followUpForce,
        timeoutMs: uiTimeoutMs,
        queueAction: 'click',
        async submit(prompt) {
          await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
          await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
        },
        async beforeCancel() {
          await prepareScreenshot(control)
          await captureScreenshot(control, 'runtime-queue-follow-up-01-queued.png', 'body')
        },
        async verifyCancelled() {
          await waitForSnapshot(
            control,
            snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
            'Cancelling the native queued follow-up did not clear the composer queue',
            uiTimeoutMs
          )
          assert.equal(requests.length, 4, 'Cancelling the queued follow-up reached the model')
          await prepareScreenshot(control)
          await captureScreenshot(control, 'runtime-queue-follow-up-02-cancelled.png', 'body')
        },
        async beforeForce() {
          await prepareScreenshot(control)
          await captureScreenshot(control, 'runtime-queue-follow-up-03-ready-to-force.png', 'body')
        },
        async verifyStarted() {
          await waitForRequestCount(requests, 5, uiTimeoutMs)
          assert.equal(
            requests[4],
            PROMPTS.followUpForce,
            'Forcing the queued follow-up did not bypass the concurrency limit'
          )
          await waitForSnapshot(
            control,
            snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
            'Force starting the native queued follow-up did not clear the composer queue',
            uiTimeoutMs
          )
          const startedFollowUpMessages = await control.command(
            'getText',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`
          )
          assert.equal(
            startedFollowUpMessages.includes(PROMPTS.followUpForce),
            true,
            'The queued follow-up was not rendered after its turn started'
          )
          await prepareScreenshot(control)
          await captureScreenshot(control, 'runtime-queue-follow-up-04-force-started.png', 'body')
          releases.get(PROMPTS.followUpForce)?.()
          await control.command(
            'waitFor',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
            {
              text: `${PROMPTS.followUpForce}_COMPLETE`,
              timeoutMs: uiTimeoutMs,
            }
          )
          await prepareScreenshot(control)
          await captureScreenshot(control, 'runtime-queue-follow-up-05-completed.png', 'body')
        },
      })

      const fifth = await sendNewTask(
        control,
        newConversationSelector,
        knownRows,
        PROMPTS.fifth,
        uiTimeoutMs
      )
      await control.command(
        'waitFor',
        `${sidebarSelector} [data-testid="runtime-local-task-queued-${fifth.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
          visible: sidebarVisible,
        }
      )
      assert.equal(requests.length, 5, 'The regression task did not wait at concurrency one')

      await control.command('click', '[data-testid="settings-button"]')
      await control.command('click', '[data-testid="settings-menu-button"]')
      await control.command('waitFor', '[data-testid="general-max-concurrent-tasks-select"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('select', '[data-testid="general-max-concurrent-tasks-select"]', {
        value: '2',
      })
      await waitForRequestCount(requests, 6, uiTimeoutMs)
      await control.command('click', '[data-testid="settings-back-button"]')
      const { requireVisible: refreshedSidebarVisible, sidebarSelector: refreshedSidebarSelector } =
        await ensureProjectExpandedInActiveSidebar(control, { timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        `${refreshedSidebarSelector} [data-testid="runtime-local-task-running-${fifth.taskId}"]`,
        {
          timeoutMs: uiTimeoutMs,
          visible: refreshedSidebarVisible,
        }
      )
      await prepareScreenshot(control)
      await captureScreenshot(control, 'runtime-queue-06-limit-increase-drained.png', 'body')

      await verifyBackgroundConversationQueues({
        control,
        composerSelector: COMPOSER_SELECTOR,
        source: fourth,
        other: fifth,
        sourcePrompt: PROMPTS.fourth,
        expectedRequestsBeforeDrain: 6,
        activateTask: task =>
          control.command(
            'click',
            `${refreshedSidebarSelector} [data-testid="${task.rowTestId}"]`,
            { visible: refreshedSidebarVisible }
          ),
        async activateTaskAfterReload(task) {
          // The sidebar mounts again while the reloaded workbench restores its tabs.
          await control.command(
            'waitFor',
            `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="projects-section-toggle"]`,
            { stableMs: 1000, timeoutMs: uiTimeoutMs }
          )
          const sidebar = await ensureProjectExpandedInActiveSidebar(control, {
            projectId: createdProjectId,
            timeoutMs: uiTimeoutMs,
          })
          const row = `${sidebar.sidebarSelector} [data-testid="${task.rowTestId}"]`
          await control.command('waitFor', row, {
            timeoutMs: uiTimeoutMs,
            visible: sidebar.requireVisible,
          })
          await control.command('click', row, { visible: sidebar.requireVisible })
        },
        waitForCompletedTask: taskId =>
          waitForCompletedRuntimeTaskThread(control, taskId, uiTimeoutMs),
        captureScreenshot,
        requests,
        cancelledRequests,
        releases,
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })
      releases.get(PROMPTS.fifth)?.()
      await waitForCompletedRuntimeTaskThread(control, fifth.taskId, uiTimeoutMs)
      await ownerConcurrency.verify(control)
      await goalConcurrency.verify(control)
      await boardRefresh.verify(control)
      active = false
    },

    async cleanup() {
      ownerConcurrency.cleanup()
      goalConcurrency.cleanup()
      boardRefresh.cleanup()
      active = false
      for (const release of releases.values()) release()
    },

    diagnostics() {
      return {
        active,
        requests,
        cancelledRequests,
        ownerConcurrency: ownerConcurrency.diagnostics(),
        goalConcurrency: goalConcurrency.diagnostics(),
      }
    },
  }
}
