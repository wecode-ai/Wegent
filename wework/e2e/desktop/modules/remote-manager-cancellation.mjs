import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'
import assert from 'node:assert/strict'
import { issueExecution, runtimeDeviceId } from './collaboration-cloud-story-checks.mjs'
import {
  createHeldManagerRequest,
  verifyIssueManagerCancellation,
} from './issue-manager-cancellation.mjs'
import { waitForValue } from './wait.mjs'

export function createRemoteManagerCancellation(title = 'Stop the remote manager during planning') {
  const model = createHeldManagerRequest()
  return {
    title,
    hold: model.hold,
    cleanup: model.cleanup,
    async verify({
      control,
      scoped,
      request,
      projectId,
      issueId,
      deviceId,
      timeoutMs,
      beforeStop,
    }) {
      await model.waitForStart(timeoutMs)
      const executions = () =>
        request(`/api/v1/cloud-projects/${projectId}/executions?include_terminal=true`)
      const running = await waitForValue(
        executions,
        result =>
          result.items.find(
            row =>
              issueExecution(row, issueId) &&
              row.executorType === 'collaboration_group_dispatch' &&
              ['claimed', 'running'].includes(row.status) &&
              row.runtimeTaskId
          ),
        'The cancellation Issue did not acquire a remote manager task',
        timeoutMs
      )
      assert.equal(runtimeDeviceId(running), deviceId)
      const managerTaskId = `${running.runtimeTaskId}-manager-initial`
      const binding = await waitForValue(
        () => request(`/api/v1/loop-items/${issueId}/tasks`),
        bindings =>
          bindings.find(task => task.device_id === deviceId && task.task_id === managerTaskId),
        'The cancellation Issue did not bind its running manager task',
        timeoutMs
      )
      await openIssueLinkedTasks(control, scoped)
      await verifyIssueManagerCancellation({
        control,
        scoped,
        model,
        timeoutMs,
        activityTitle: title,
        conversationEntry: scoped(
          `[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`
        ),
        beforeStop: () => beforeStop?.(binding),
        verifyPersisted: () =>
          waitForValue(
            executions,
            result => result.items.find(row => row.id === running.id && row.status === 'cancelled'),
            'The remote manager execution did not persist its cancelled status',
            timeoutMs
          ),
      })
      return binding
    },
  }
}

const archiveRound = 'archive-recovery'
const memberResult = '归档前的核对工作已完成。'

export function createArchivedManagerStory(agentId) {
  const resumed = createHeldManagerRequest()
  const memberRelease = Promise.withResolvers()
  return {
    title: 'Archive a resumed manager after lease expiry',
    async events(body, role, request, response) {
      if (role === 'member') {
        await memberRelease.promise
        return [assistantMessage(memberResult)]
      }
      assert.equal(role, 'manager')
      const text = JSON.stringify(body.input)
      if (text.includes('<collaboration_round_results>')) {
        assert.ok(text.includes(memberResult), 'The refreshed manager lost its member result')
        resumed.hold(request, response)
        return null
      }
      if (requestContainsToolOutput(body, archiveRound)) return [assistantMessage('已派发核对任务')]
      return mcpToolRequestEvents(body, {
        toolName: 'submit_workflow_plan',
        toolCallId: archiveRound,
        searchCallId: archiveRound + '-search',
        argumentsValue: {
          plan: {
            round_id: archiveRound,
            summary: '归档前核对',
            items: [
              {
                assignment_id: 'archive-check',
                title: '核对记录',
                instructions: '请在归档前核对记录。',
                assignee_type: 'agent',
                assignee_id: agentId,
              },
            ],
          },
        },
      }).events
    },
    async verify(cloud, request, projectId, issueId, timeoutMs) {
      const home = cloud.remoteDockerExecutorEnv.WEGENT_EXECUTOR_HOME
      const running = await waitForValue(
        () => request(`/api/v1/cloud-projects/${projectId}/executions?loop_item_id=${issueId}`),
        result =>
          result.items.find(
            row =>
              issueExecution(row, issueId) &&
              row.executorType === 'collaboration_group_dispatch' &&
              ['claimed', 'running'].includes(row.status) &&
              row.runtimeTaskId
          ),
        'The archive Issue did not acquire its manager',
        timeoutMs
      )
      assert.equal(runtimeDeviceId(running), cloud.remoteDockerExecutorEnv.DEVICE_ID)
      const taskId = `${running.runtimeTaskId}-manager-initial`
      const read = () => readPersistedRuntimeWorkTask(home, taskId)
      // Keep a real pre-continuation checkpoint, without logging the task or its model settings.
      await waitForValue(
        () => read()?.runtime_handle?.cloudCollaborationRound?.round_id,
        round => round === archiveRound,
        'The manager did not persist the pending round',
        timeoutMs
      )
      const checkpoint = read()
      const dispatchId = checkpoint.runtime_handle.cloudCollaborationRound.dispatch_id
      assert.ok(dispatchId)
      memberRelease.resolve()
      await resumed.waitForStart(timeoutMs)
      await waitForValue(
        () => roundCleared(read()),
        Boolean,
        'An accepted manager refresh left the round pending',
        timeoutMs
      )
      await archiveRunningManager(cloud, request, running.id, issueId, resumed, timeoutMs)
      await waitForValue(
        () => read()?.runtime_handle?.collaborationDispatchStopped,
        stopped => stopped === dispatchId,
        'Archive did not persist the stop on the original manager dispatch',
        timeoutMs
      )
      await recoverArchivedRound(cloud, home, taskId, checkpoint, read, timeoutMs)
      assert.equal(resumed.managerRequests, 1, 'Recovery restarted the archived manager')
    },
    cleanup() {
      memberRelease.resolve()
      resumed.cleanup()
    },
  }
}

function roundCleared(task) {
  return Boolean(
    task?.runtime_handle && !Object.hasOwn(task.runtime_handle, 'cloudCollaborationRound')
  )
}

async function archiveRunningManager(cloud, request, id, issueId, resumed, timeoutMs) {
  const stale = await cloud.executeDatabase(
    `UPDATE loop_item_executions SET lease_expires_at = UTC_TIMESTAMP() - INTERVAL 1 DAY,
       sync_state = 'stale', observed_state = 'accepted'
     WHERE id = %s AND loop_item_id = %s AND status IN ('claimed', 'running')`,
    [id, issueId]
  )
  assert.equal(stale.affected, 1)
  const state = async () =>
    (
      await cloud.queryDatabase(
        'SELECT status, last_event_seq, observed_state, sync_state FROM loop_item_executions WHERE id = %s',
        [id]
      )
    )[0]
  const before = await state()
  assert.equal(before.sync_state, 'stale')
  resumed.assertActive()
  await request(`/api/v1/loop-items/${issueId}`, { method: 'DELETE' })
  await resumed.waitForAbort(timeoutMs)
  const stopped = await waitForValue(
    state,
    row => row.status === 'cancelled',
    'Archiving the Issue did not settle the remote manager',
    timeoutMs
  )
  assert.equal(stopped.observed_state, 'cancelled')
  assert.ok(
    Number(stopped.last_event_seq) > Number(before.last_event_seq),
    'Cancellation must include a new runtime event'
  )
}

async function restorePendingCheckpoint(home, taskId, checkpoint) {
  // The standalone remote peer stores its task and continuation receipts together.
  // Restore only this manager, keeping the completed member and other tasks intact.
  const path = join(home, 'runtime-work', 'index.json')
  const index = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(index.tasks[taskId]?.runtime_handle?.collaborationDispatchStopped)
  index.tasks[taskId] = checkpoint
  await writeFile(path, JSON.stringify(index))
}

async function recoverArchivedRound(cloud, home, taskId, checkpoint, read, timeoutMs) {
  // Restore only this task while the real peer is offline, as if it had missed the stop.
  await cloud.stopRemoteDockerExecutorAndWaitOffline()
  await restorePendingCheckpoint(home, taskId, checkpoint)
  assert.equal(read().runtime_handle.cloudCollaborationRound.round_id, archiveRound)
  await cloud.resumeRemoteDockerExecutor()
  await waitForValue(
    () => roundCleared(read()),
    Boolean,
    'Recovery did not retire the obsolete manager round',
    timeoutMs
  )
  const log = await readFile(cloud.remoteDockerExecutorRuntimeLogPath, 'utf8')
  const reports = log
    .split('\n')
    .filter(line =>
      line.includes(`cloud collaboration manager publication failed manager_task_id=${taskId} `)
    )
  assert.equal(reports.length, 1, 'The obsolete manager must report once without retrying')
  assert.match(reports[0], /assignment status report failed \(410 Gone\)/)
}
