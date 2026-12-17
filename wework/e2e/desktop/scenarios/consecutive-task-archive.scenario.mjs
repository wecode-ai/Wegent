import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from '../modules/executor-rpc.mjs'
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
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { currentRuntimeTaskFromDebugSnapshot } from '../modules/workspace-flows.mjs'

const archiveMethod = 'runtime.tasks.archive'
const ACTIVE_QUEUED_ARCHIVE_PROMPT = 'WEWORK_E2E_ARCHIVE_ACTIVE_HELD_TURN'
const QUEUED_ARCHIVE_FOLLOWUP_1 = 'WEWORK_E2E_ARCHIVE_QUEUED_FOLLOWUP_ONE'
const QUEUED_ARCHIVE_FOLLOWUP_2 = 'WEWORK_E2E_ARCHIVE_QUEUED_FOLLOWUP_TWO'
const taskRow = taskId => testId(`runtime-local-task-row-${taskId}`)
function archiveButton({ deviceId, taskId }) {
  const suffix = `${deviceId}-${taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
  return testId(`archived-unarchive-button-${suffix}`)
}

async function waitForCondition(predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(message)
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
  const captureCreateId = 'capture-active-archive-create'
  // Leave /settings/archived-conversations and start the active task through the UI
  // so its sidebar row is mounted and returning to archived settings loads fresh data.
  await control.command('navigate', 'body', { value: '/' })
  await control.command('clickWhenEnabled', testId('new-chat-button'))
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
  await selectE2EModel(control)
  await gates.arm({
    id: captureCreateId,
    kind: 'response',
    hold: false,
    name: 'runtime.tasks.create',
  })
  try {
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
      value: ACTIVE_QUEUED_ARCHIVE_PROMPT,
    })
    await control.command('clickWhenEnabled', testId('send-message-button'))
    await waitForCondition(
      () => streams.has(ACTIVE_QUEUED_ARCHIVE_PROMPT),
      'The active task model request did not start before archiving',
      modelResponseTimeoutMs
    )
    const createdCapture = await gates.wait(captureCreateId, undefined, uiTimeoutMs)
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
    const toastSelector = testId(`runtime-local-task-archive-toast-${taskId}`)
    const archiveRowButton = testId(`runtime-local-task-archive-${taskId}`)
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
            ...createdParams.executionRequest,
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

    // Confirm the active task row is visible in the desktop sidebar.
    await control.command('waitFor', taskRow(taskId), { visible: true, timeoutMs: uiTimeoutMs })

    // 1. Simulate stop failure on the first desktop archive attempt: the task must
    // remain visible in the sidebar, stay unarchived, and surface an archive error.
    await control.command('failNextLocalExecutorRequest', 'body', {
      value: JSON.stringify({
        method: archiveMethod,
        message: 'runtime task execution did not stop within timeout',
      }),
    })
    await control.command('hover', taskRow(taskId))
    await control.command('clickWhenEnabled', archiveRowButton)
    await control.command('waitFor', toastSelector, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('waitFor', toastSelector, {
      visible: false,
      stableMs: 300,
      timeoutMs: uiTimeoutMs,
    })
    await waitForCondition(
      async () =>
        Boolean(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))?.workbench?.error
        ),
      'Failed desktop archive did not surface a workbench error',
      uiTimeoutMs
    )
    await control.command('waitFor', taskRow(taskId), { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', taskRow(taskId), { visible: true })),
      1,
      'Failed archive removed the active task row from the sidebar'
    )
    const stillActive = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
    assert.equal(stillActive.success, true, JSON.stringify(stillActive))
    assert.equal(
      getActivePromptRequestCount(),
      1,
      'Failed archive caused the active task to send an extra model request'
    )

    // 2. Retry archiving from the desktop sidebar and wait for the real executor
    // archive RPC response (not merely the optimistic sidebar hide during the undo window).
    const retryArchiveId = 'capture-active-archive-retry'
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

    // Complete or close the held response stream and confirm neither the active turn
    // nor the drained queued follow-ups restart or overwrite the archived status.
    const held = streams.get(ACTIVE_QUEUED_ARCHIVE_PROMPT)
    if (held) {
      clearInterval(held.keepalive)
      if (!held.response.writableEnded && !held.response.destroyed) {
        held.response.end(createSse(held.stream.finish))
      }
    }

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
    const held = streams.get(ACTIVE_QUEUED_ARCHIVE_PROMPT)
    if (held) {
      clearInterval(held.keepalive)
      if (!held.response.writableEnded && !held.response.destroyed) held.response.destroy()
    }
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

async function createArchiveTasks(control, workspacePath, uiTimeoutMs) {
  await createSingleRootLocalProject(control, workspacePath, 'Consecutive task archive')
  control.setScenario('checkpoint_task')
  const tasks = []
  for (let index = 0; index < 3; index++) {
    if (index > 0) {
      await control.command('navigate', 'body', { value: '/' })
      await control.command('clickWhenEnabled', testId('new-chat-button'))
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
  electronUserDataDirectory,
  uiTimeoutMs,
  modelResponseTimeoutMs = uiTimeoutMs,
}) {
  let interceptActiveArchive = false
  let activePromptRequestCount = 0
  const streams = new Map()
  const unexpectedFollowups = []

  return {
    async handleHttp(request, response, url) {
      if (!interceptActiveArchive || request.method !== 'POST') return false
      if (!['/responses', '/v1/responses'].includes(url.pathname)) return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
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
      if (!text.includes(ACTIVE_QUEUED_ARCHIVE_PROMPT)) return false
      activePromptRequestCount += 1
      const id = `active-queued-archive-${activePromptRequestCount}`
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
      streams.set(ACTIVE_QUEUED_ARCHIVE_PROMPT, { id, response, stream, keepalive })
      return true
    },

    async verify(control) {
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
    },
  }
}
