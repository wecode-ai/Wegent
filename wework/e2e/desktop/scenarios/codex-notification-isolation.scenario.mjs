import { readRequestBody } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'

import {
  createCodexRolloutRecovery,
  ROLLOUT_CHAT_PROMPT,
} from '../modules/codex-rollout-recovery.mjs'
import {
  createSingleRootLocalProject,
  DEFAULT_STEP_TIMEOUT_MS,
  join,
  selectE2EModel,
} from '../modules/shared.mjs'
import { handleEmptyReplyPrediction } from '../modules/response-protocol.mjs'
import { runPrimaryTaskViewAction, selectTaskViewAction } from '../modules/sidebar-tools.mjs'
import { selectDesktopView } from '../modules/workbench-navigation.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { waitForUnreadBadge } from '../modules/unread-badge.mjs'

const ACTIVE_WORKSPACE_TAB_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'
const TASK_BADGE = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="workspace-tab-task-unread-count"]`
const ACTIVE_WORKBENCH_SELECTOR =
  `${ACTIVE_WORKSPACE_TAB_SELECTOR} ` +
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const COMPOSER_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
const PROMPTS = {
  quiet: 'WEWORK_E2E_CODEX_NOTIFICATION_QUIET',
  noisy: 'WEWORK_E2E_CODEX_NOTIFICATION_NOISY',
  rollout: ROLLOUT_CHAT_PROMPT,
}
const COMPLETIONS = {
  quiet: 'WEWORK_E2E_CODEX_NOTIFICATION_QUIET_COMPLETE',
  noisy: 'WEWORK_E2E_CODEX_NOTIFICATION_NOISY_COMPLETE',
  rollout: 'WEWORK_E2E_CODEX_ROLLOUT_CHAT_COMPLETE',
}
const NOISE_DELTA_COUNT = 2200
const BURST_RENDER_TIMEOUT_MS = 30_000

function sse(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function responseCreated(id) {
  return { type: 'response.created', response: { id } }
}

function streamStart(id) {
  const itemId = `${id}-message`
  return [
    responseCreated(id),
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        id: itemId,
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
        phase: 'final_answer',
      },
    },
    {
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
  ]
}

function streamFinish(id, text) {
  const itemId = `${id}-message`
  return [
    {
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
        phase: 'final_answer',
      },
    },
    {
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
    },
  ]
}

async function waitForTaskRow(control, prompt, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKSPACE_TAB_SELECTOR))
    const taskRows = snapshot.testIds.filter(testId => testId.startsWith('runtime-local-task-row-'))
    for (const testId of taskRows) {
      const text = await control.command(
        'getText',
        `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="${testId}"]`
      )
      if (text.includes(prompt)) return testId
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for Codex notification isolation task "${prompt}"`)
}

async function sendTask(control, newConversationSelector, prompt, timeoutMs) {
  await control.command('clickWhenEnabled', newConversationSelector, { timeoutMs })
  await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs })
  await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
  await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
  const rowTestId = await waitForTaskRow(control, prompt, timeoutMs)
  return {
    rowTestId,
    taskId: rowTestId.replace('runtime-local-task-row-', ''),
  }
}

async function waitForRequestCount(requests, count, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (requests.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${count} notification isolation requests`)
}

async function expectUnreadCount(control, selector, count) {
  if (!count) {
    await control.command('waitFor', selector, { visible: false })
    assert.equal(await control.command('getElementCount', selector), '0', selector)
    return
  }
  const text = String(count)
  assert.equal(await control.command('waitFor', selector, { visible: true, text }), text, selector)
}

async function verifyUnreadTaskDiscovery(control, projectId, tasks) {
  const project = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="project-row-${projectId}"]`
  const toggle = `${project} [data-testid="project-item-button"]`
  const badge = `${project} [data-testid="project-unread-count-${projectId}"]`
  await control.command('setExpanded', toggle, { value: 'false', visible: true })
  await expectUnreadCount(control, badge, tasks.length)
  await expectUnreadCount(control, TASK_BADGE, tasks.length)

  await selectTaskViewAction(control, 'priority')
  const list = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="runtime-priority-list"]`
  for (const { taskId } of tasks) {
    await control.command(
      'waitFor',
      `${list} [data-testid="runtime-local-task-unread-dot-${taskId}"]`,
      {
        visible: true,
      }
    )
  }
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${list} [data-testid^="runtime-local-task-unread-dot-"]`
      )
    ),
    tasks.length,
    'Each unread task must appear exactly once in Priority'
  )
  await runPrimaryTaskViewAction(control)
  await control.command('setExpanded', toggle, { value: 'true', visible: true })
  await control.command('waitFor', `${toggle}[aria-expanded="true"]`, { visible: true })
  await expectUnreadCount(control, badge, 0)
}

async function selectTask(control, sidebar, task, completion, timeoutMs) {
  const rowSelector = `${sidebar} [data-testid="${task.rowTestId}"]`
  await control.command('scrollIntoView', rowSelector)
  await control.command('waitFor', rowSelector, { timeoutMs, visible: true })
  await control.command('click', rowSelector, { visible: true })

  const startedAt = Date.now()
  let lastTaskId = null
  let transcriptLoading = null
  let taskRunning = null
  let lastMessage = null
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    lastTaskId = snapshot.workbench?.currentRuntimeTask?.taskId ?? null
    transcriptLoading = snapshot.pane?.transcript?.loading ?? null
    taskRunning = snapshot.pane?.status?.taskExecution?.running ?? null
    lastMessage = snapshot.pane?.messageSummary?.lastMessage ?? null
    if (
      lastTaskId === task.taskId &&
      transcriptLoading === false &&
      taskRunning === false &&
      lastMessage?.status === 'done' &&
      lastMessage?.contentLength === completion.length
    ) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(
    `Timed out waiting for notification isolation task ${task.taskId}; ` +
      `active task was ${lastTaskId}, transcript loading was ${transcriptLoading}, ` +
      `task running was ${taskRunning}, last message was ${JSON.stringify(lastMessage)}`
  )
}

export function createDesktopScenario({
  captureScreenshot,
  uiTimeoutMs,
  homePath,
  workspacePath,
  executorHome,
}) {
  const rollout = createCodexRolloutRecovery({
    chatWorkspacePath: join(homePath, 'Documents', 'Codex'),
    executorHome,
    uiTimeoutMs,
  })
  let active = false
  const requests = []
  const streams = new Map()
  let emitted = false

  const emitBurstAndCompletions = () => {
    if (emitted || streams.size !== 2) return
    emitted = true
    const noisy = streams.get(PROMPTS.noisy)
    const quiet = streams.get(PROMPTS.quiet)
    for (let index = 0; index < NOISE_DELTA_COUNT; index += 1) {
      noisy.response.write(
        sse({
          type: 'response.output_text.delta',
          item_id: noisy.itemId,
          output_index: 0,
          content_index: 0,
          delta: 'x',
        })
      )
    }
    for (const event of streamFinish(noisy.id, COMPLETIONS.noisy)) {
      noisy.response.write(sse(event))
    }
    noisy.response.end()
    for (const event of streamFinish(quiet.id, COMPLETIONS.quiet)) {
      quiet.response.write(sse(event))
    }
    quiet.response.end()
  }

  return {
    setRestartDesktopApp(value) {
      rollout.setRestartDesktopApp(value)
    },

    async handleHttp(request, response, url) {
      if (await rollout.handleHttp(request, response, url)) return true
      if (!active || request.method !== 'POST') return false
      if (!['/v1/responses', '/responses'].includes(url.pathname)) return false

      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const requestText = JSON.stringify(body)
      const prompt = Object.values(PROMPTS).find(candidate => requestText.includes(candidate))
      if (!prompt) return false
      // The rollout recovery chat only needs a completed turn; its transcript
      // plays no part in the notification isolation assertions.
      if (prompt === PROMPTS.rollout) {
        requests.push(prompt)
        const id = `wework-codex-rollout-${requests.length}`
        response.writeHead(200, {
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Content-Type': 'text/event-stream; charset=utf-8',
        })
        response.flushHeaders()
        for (const event of [...streamStart(id), ...streamFinish(id, COMPLETIONS.rollout)]) {
          response.write(sse(event))
        }
        response.end()
        return true
      }
      if (streams.has(prompt)) {
        const message = `Received duplicate notification isolation request for ${prompt}`
        response.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(`${JSON.stringify({ error: message })}\n`)
        throw new Error(message)
      }

      requests.push(prompt)
      const id = `wework-notification-isolation-${requests.length}`
      const itemId = `${id}-message`
      response.writeHead(200, {
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      })
      response.flushHeaders()
      for (const event of streamStart(id)) response.write(sse(event))
      streams.set(prompt, { id, itemId, response })
      return true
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
      await control.command('waitFor', '[data-testid="general-max-concurrent-tasks-select"]', {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('select', '[data-testid="general-max-concurrent-tasks-select"]', {
        value: '2',
      })
      await control.command('waitFor', '[data-testid="general-max-concurrent-tasks-select"]', {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        await control.command('getValue', '[data-testid="general-max-concurrent-tasks-select"]'),
        '2',
        'The notification isolation scenario did not enable two concurrent tasks'
      )
      await control.command('click', '[data-testid="settings-back-button"]')

      await createSingleRootLocalProject(control, workspacePath, 'codex-notification-isolation')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await selectE2EModel(control)
      const createdProjectSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      const createdProjectId = createdProjectSnapshot.workbench?.currentProject?.id
      assert.ok(
        createdProjectId,
        'The notification isolation project did not become the active project'
      )
      const newConversationSelector =
        `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="project-row-${createdProjectId}"] ` +
        '[data-testid="project-new-conversation-button"]'
      await control.command('waitFor', newConversationSelector, { timeoutMs: uiTimeoutMs })
      await waitForUnreadBadge(control, 0, uiTimeoutMs)
      const quiet = await sendTask(control, newConversationSelector, PROMPTS.quiet, uiTimeoutMs)
      await waitForRequestCount(requests, 1, uiTimeoutMs)
      const noisy = await sendTask(control, newConversationSelector, PROMPTS.noisy, uiTimeoutMs)
      await waitForRequestCount(requests, 2, uiTimeoutMs)
      const burstSettleTimeoutMs = Math.max(uiTimeoutMs, BURST_RENDER_TIMEOUT_MS)

      await control.command('clickWhenEnabled', newConversationSelector, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      // Both tasks finish while the user is looking at Pending.
      await selectDesktopView(control, 'auxiliary', DEFAULT_STEP_TIMEOUT_MS)
      await expectUnreadCount(control, TASK_BADGE, 0)
      emitBurstAndCompletions()
      await waitForUnreadBadge(control, 2, burstSettleTimeoutMs)
      await expectUnreadCount(control, TASK_BADGE, 2)
      await selectDesktopView(control, 'task', DEFAULT_STEP_TIMEOUT_MS)
      await expectUnreadCount(control, TASK_BADGE, 2)

      for (const enabled of [false, true]) {
        await control.command('click', '[data-testid="settings-button"]')
        await control.command('click', '[data-testid="settings-menu-button"]')
        await control.command('clickWhenEnabled', '[data-testid="general-tray-unread-toggle"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'waitFor',
          `[data-testid="general-tray-unread-toggle"][aria-pressed="${enabled}"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('click', '[data-testid="settings-back-button"]')
        await waitForUnreadBadge(control, 2, uiTimeoutMs, enabled ? 2 : 0)
      }

      await reloadMainWindow(control, 'The Codex notifications renderer did not reconnect')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await waitForUnreadBadge(control, 2, uiTimeoutMs)
      await verifyUnreadTaskDiscovery(control, createdProjectId, [quiet, noisy])

      const sidebar = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar"]`
      let remainingUnread = 2
      for (const [task, completion] of [
        [quiet, COMPLETIONS.quiet],
        [noisy, COMPLETIONS.noisy],
      ]) {
        await selectTask(control, sidebar, task, completion, burstSettleTimeoutMs)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          { text: completion, timeoutMs: uiTimeoutMs }
        )
        remainingUnread -= 1
        await waitForUnreadBadge(control, remainingUnread, uiTimeoutMs)
        await expectUnreadCount(control, TASK_BADGE, remainingUnread)
      }

      await selectTask(control, sidebar, quiet, COMPLETIONS.quiet, uiTimeoutMs)
      await waitForUnreadBadge(control, 0, uiTimeoutMs)

      await captureScreenshot(control, 'codex-notification-isolation-complete.png', 'body')
      await rollout.verify(control)
      active = false
    },

    diagnostics() {
      return {
        active,
        burstRenderTimeoutMs: BURST_RENDER_TIMEOUT_MS,
        emitted,
        noiseDeltaCount: NOISE_DELTA_COUNT,
        requests,
        rollout: rollout.diagnostics(),
        streamCount: streams.size,
      }
    },
  }
}
