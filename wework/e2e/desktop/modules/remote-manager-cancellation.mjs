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
