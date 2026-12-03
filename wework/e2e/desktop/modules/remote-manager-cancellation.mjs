import assert from 'node:assert/strict'
import { REMOTE_DOCKER_DEVICE_ID } from './shared.mjs'
import {
  issueExecution,
  runtimeDeviceId,
  waitForIssueStatus,
  waitForPromise,
  waitForValue,
} from './collaboration-cloud-story-checks.mjs'

export function createRemoteManagerCancellation() {
  const title = 'Stop the remote manager during planning'
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  let heldResponse
  return {
    title,
    hold(response) {
      assert.equal(heldResponse, undefined, 'The cancellation Issue started a second planning turn')
      heldResponse = response
      response.once('close', () => aborted.resolve())
      started.resolve()
    },
    async verify({ control, scoped, request, projectId, issueId, timeoutMs }) {
      await waitForPromise(started.promise, timeoutMs, 'The remote manager did not start planning')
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
      assert.equal(runtimeDeviceId(running), REMOTE_DOCKER_DEVICE_ID)
      const managerTaskId = `${running.runtimeTaskId}-manager-initial`
      const binding = await waitForValue(
        () => request(`/api/v1/loop-items/${issueId}/tasks`),
        bindings =>
          bindings.find(
            task =>
              task.device_id === REMOTE_DOCKER_DEVICE_ID && task.task_id === managerTaskId
          ),
        'The cancellation Issue did not bind its running manager task',
        timeoutMs
      )
      await control.command(
        'clickWhenEnabled',
        scoped(`[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`),
        { timeoutMs }
      )
      const panel = scoped('[data-testid="work-item-task-chat-panel"]')
      const stop = `${panel} [data-testid="pause-response-button"]`
      await control.command('clickWhenEnabled', stop, { timeoutMs })
      await waitForPromise(
        aborted.promise,
        timeoutMs,
        'Stopping the remote manager did not cancel its model request'
      )
      await control.command('waitFor', `${panel} [data-testid="assistant-stopped-notice"]`, {
        timeoutMs,
      })
      await control.command('waitFor', stop, { visible: false, timeoutMs })
      await waitForValue(
        executions,
        result => result.items.find(row => row.id === running.id && row.status === 'cancelled'),
        'The remote manager execution did not persist its cancelled status',
        timeoutMs
      )
      await waitForIssueStatus(control, scoped, 'in_progress', timeoutMs)
    },
    cleanup() {
      heldResponse?.destroy()
    },
  }
}
