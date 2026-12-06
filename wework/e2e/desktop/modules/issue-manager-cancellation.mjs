import assert from 'node:assert/strict'
import { waitForValue, withTimeout } from './wait.mjs'
import { waitForTestIdByText } from './workspace-flows.mjs'

export function createHeldManagerRequest() {
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  let heldResponse
  let managerRequests = 0
  let abortedRequests = 0
  let cleaningUp = false
  return {
    hold(request, response) {
      managerRequests += 1
      assert.equal(managerRequests, 1, 'The cancellation Issue started a second planning turn')
      heldResponse = response
      const recordAbort = () => {
        if (cleaningUp || abortedRequests) return
        abortedRequests += 1
        aborted.resolve()
      }
      request.once('aborted', recordAbort)
      response.once('close', recordAbort)
      started.resolve()
    },
    waitForStart(timeoutMs) {
      return withTimeout(started.promise, timeoutMs, 'The Issue manager did not start planning')
    },
    waitForAbort(timeoutMs) {
      return withTimeout(
        aborted.promise,
        timeoutMs,
        'Stopping the Issue manager did not interrupt its model request'
      )
    },
    assertActive() {
      assert.equal(abortedRequests, 0, 'The manager model request closed before Stop was clicked')
      assert.ok(heldResponse && !heldResponse.destroyed, 'The manager response must still be open')
    },
    get managerRequests() {
      return managerRequests
    },
    get abortedRequests() {
      return abortedRequests
    },
    cleanup() {
      cleaningUp = true
      heldResponse?.destroy()
    },
  }
}

async function managerActivity(control, scoped, activityTitle, timeoutMs) {
  const list = scoped('[data-testid="cloud-task-activity-list"]')
  if (activityTitle) {
    const titlePrefix = 'cloud-task-activity-task-title-'
    const titleId = await waitForTestIdByText(control, list, titlePrefix, activityTitle, timeoutMs)
    const messageId = titleId.slice(titlePrefix.length)
    const badge = scoped(`[data-testid="cloud-task-activity-execution-badge-${messageId}"]`)
    await control.command('scrollIntoView', badge)
    await control.command('waitFor', `${badge}[data-status="running"]`, { visible: true, timeoutMs })
    return {
      async verifyCancelled() {
        const cancelled = `${badge}[data-status="cancelled"]`
        await control.command('waitFor', cancelled, { timeoutMs })
        await control.command('scrollIntoView', cancelled)
        await control.command('waitFor', cancelled, { visible: true, text: '已取消', timeoutMs })
      },
    }
  }

  const eventPrefix = 'cloud-task-manager-event-'
  const eventId = await waitForTestIdByText(control, list, eventPrefix, '正在规划任务', timeoutMs)
  const activity = scoped(`[data-testid="${eventId}"]`)
  const executionId = eventId.replace(eventPrefix, 'cloud-task-manager-execution-')
  const execution = scoped(`[data-testid="${executionId}"]`)
  await control.command('scrollIntoView', activity)
  await control.command('waitFor', activity, { visible: true, text: '正在规划任务', timeoutMs })
  await control.command('waitFor', execution, { visible: true, timeoutMs })
  return {
    execution,
    async verifyCancelled() {
      await control.command('waitFor', activity, { timeoutMs })
      await control.command('scrollIntoView', activity)
      await waitForValue(
        () => control.command('getText', activity, { visible: true }),
        text => text.includes('已取消') || text.includes('已停止'),
        'The Issue activity did not show a cancelled manager',
        timeoutMs
      )
    },
  }
}

export async function verifyIssueManagerCancellation({
  control,
  scoped,
  model,
  timeoutMs,
  conversationEntry,
  activityTitle,
  beforeStop,
  afterStop,
  verifyPersisted,
}) {
  await model.waitForStart(timeoutMs)
  const activity = await managerActivity(control, scoped, activityTitle, timeoutMs)
  const inProgressStatus = scoped(
    '[data-testid="cloud-todo-detail-status"][data-value="in_progress"]'
  )
  assert.equal(
    await control.command('getValueWhenReady', inProgressStatus, { timeoutMs }),
    'in_progress',
    'The Issue did not enter in_progress while the manager was running'
  )
  await beforeStop?.()

  const panel = scoped('[data-testid="work-item-task-chat-panel"]')
  const stop = `${panel} [data-testid="pause-response-button"]`
  await control.command('clickWhenEnabled', conversationEntry ?? activity.execution, { timeoutMs })
  await control.command('waitFor', panel, { visible: true, timeoutMs })
  await control.command('waitFor', stop, { visible: true, enabled: true, timeoutMs })
  model.assertActive()
  await control.command('clickWhenEnabled', stop, { timeoutMs })
  await model.waitForAbort(timeoutMs)
  await control.command('waitFor', `${panel} [data-testid="assistant-stopped-notice"]`, {
    text: '停止',
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', stop, { visible: false, timeoutMs })
  await verifyPersisted?.()
  await afterStop?.()

  // The conversation layout hides the Issue drawer until the user returns to it.
  await control.command('clickWhenEnabled', scoped('[data-testid="ai-chat-modal-back"]'), {
    timeoutMs,
  })
  await control.command('waitFor', panel, { visible: false, timeoutMs })
  await activity.verifyCancelled()
  assert.equal(
    await control.command('getValueWhenReady', inProgressStatus, { timeoutMs }),
    'in_progress',
    'The Issue did not stay in_progress after manager cancellation'
  )
  assert.equal(model.managerRequests, 1, 'Stopping the manager started a second planning turn')
}
