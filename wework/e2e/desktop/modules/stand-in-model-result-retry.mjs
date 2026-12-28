import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assistantMessage } from './response-protocol.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const reply = 'Recovered the new scheduled report.'

// Codex restores a terminal outcome only when its persisted turn matches lastTurnId.
function completeTurn(task) {
  const turnId = randomUUID()
  task.updated_at = Date.now()
  task.local_execution = {
    status: 'done',
    turn_status: 'completed',
    completed_at: task.updated_at,
    turn_id: turnId,
  }
  task.runtime_handle.lastTurnId = turnId
  task.runtime_handle.executionRequest.runtime_command_id = randomUUID()
  return task
}

// Start from a completed schedule whose report was pending when the Executor stopped.
// The real result scheduler owns all attempts, deadlines, and delivery receipts.
function pendingReport(id, userId, parentTaskId, workspace) {
  return completeTurn({
    local_task_id: id,
    workspace_path: workspace,
    title: 'Pending scheduled report',
    runtime: 'codex',
    created_at: Date.now(),
    runtime_handle: {
      origin: { type: 'stand_in_schedule', userId },
      executionRequest: {
        user_id: userId,
        standInReportTo: { userId, taskId: parentTaskId },
      },
    },
  })
}

export function createModelResultRetryStory() {
  const taskId = 'scheduled-report-' + randomUUID()
  const deliveries = []
  return {
    model(latest) {
      if (!latest.includes('taskId=' + taskId + ',')) return null
      const command = latest.match(/Wework delegated task result: resultId=([^,]+)/)?.[1]
      assert.ok(command, 'Expected the real result notification command')
      deliveries.push(command)
      return [assistantMessage(reply)]
    },

    async verify({ cloud, remote, parentTaskId, userId, timeoutMs }) {
      const path = join(dirname(cloud.remoteCodexHome), 'runtime-work', 'index.json')
      const read = async () => JSON.parse(await readFile(path, 'utf8'))
      const handle = async (id = taskId) => (await read()).tasks[id].runtime_handle
      const restart = mutate =>
        cloud.restartCloudExecutor({
          async beforeSpawn() {
            const index = await read()
            mutate(index.tasks, index.tasks[parentTaskId].runtime_handle)
            await writeFile(path, JSON.stringify(index))
          },
        })

      const select = (parent, name) => {
        parent.modelSelection.modelName = name
        const request = parent.executionRequest
        request.modelSelection = { ...parent.modelSelection }
        request.model_config.model_id = name
      }
      const probe = 'scheduler-probe-' + randomUUID()
      let originalModel
      let started = Date.now()
      await restart((tasks, parent) => {
        originalModel = parent.modelSelection.modelName
        assert.ok(originalModel)
        select(parent, 'removed-' + randomUUID())
        tasks[taskId] = pendingReport(
          taskId,
          userId,
          parentTaskId,
          tasks[parentTaskId].workspace_path
        )
      })

      let command
      for (const [index, delay] of [30_000, 120_000, null].entries()) {
        const attempts = index + 1
        const retry = await storyUntil(
          async () => (await handle()).standInModelRetry,
          state => state?.attempts >= attempts,
          10_000,
          'Missing cloud selection did not persist attempt ' + attempts
        )
        command ??= retry.command
        assert.match(command, /^stand-in-result:/)
        assert.equal(retry.command, command)
        assert.equal(retry.reason, 'cloud_selection_missing')
        assert.equal(retry.attempts, attempts)
        if (delay === null) {
          assert.equal(retry.nextAt, null)
        } else {
          assert.ok(
            retry.nextAt >= started + delay && retry.nextAt <= Date.now() + delay,
            'Expected retry delay in ms: ' + delay
          )
        }
        // A second scheduled completion proves that the restarted Executor has actually
        // polled the queue. Its older recency puts it behind any immediate replay.
        if (attempts !== 2) {
          await restart(tasks => {
            const child = tasks[taskId]
            assert.deepEqual(child.runtime_handle.standInModelRetry, retry)
            tasks[probe] = pendingReport(probe, userId, parentTaskId, child.workspace_path)
            tasks[probe].updated_at = child.updated_at - 1
          })
          await storyUntil(
            async () => (await handle(probe)).standInModelRetry,
            state => state?.attempts === 1,
            10_000,
            'The restarted result scheduler did not process its independent report'
          )
        }
        const current = await handle()
        assert.deepEqual(current.standInModelRetry, retry)
        assert.ok(!current.standInResultReceipt)
        assert.deepEqual(deliveries, [])
        if (delay !== null) {
          await restart(tasks => {
            delete tasks[probe]
            const saved = tasks[taskId].runtime_handle.standInModelRetry
            assert.deepEqual(saved, retry)
            // Age only the saved deadline while stopped, avoiding 150 seconds of idle CI.
            started = Date.now()
            saved.nextAt = started - 1
          })
        }
      }

      await restart((tasks, parent) => {
        delete tasks[probe]
        select(parent, originalModel)
        const child = tasks[taskId]
        assert.equal(child.runtime_handle.standInModelRetry.command, command)
        completeTurn(child)
      })
      const receipt = await storyUntil(
        async () => (await handle()).standInResultReceipt,
        id => Boolean(id),
        10_000,
        'A new completion must bypass the exhausted retry state'
      )
      assert.notEqual(receipt, command)
      await storyUntil(
        () => remote('runtime.tasks.transcript', { taskId: parentTaskId, refresh: true }),
        result =>
          result.messages?.some(
            row => row.role === 'assistant' && row.status === 'done' && row.content.includes(reply)
          ),
        timeoutMs,
        'Restored cloud parent did not receive the new completion'
      )
      assert.deepEqual(deliveries, [receipt])
    },
  }
}
