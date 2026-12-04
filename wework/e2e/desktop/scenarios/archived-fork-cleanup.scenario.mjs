import assert from 'node:assert/strict'
import { seedHistoryRetention } from '../modules/history-retention.mjs'
import {
  archivedCleanupModel,
  archivedDeleteButton,
  localArchivedCleanupOwner,
  removeArchivedTask,
  startArchivedCleanupTask,
} from '../modules/archived-cleanup-owner.mjs'

const ANSWER = 'ARCHIVED_FORK_CLEANUP_READY'
const CHAIN_LENGTH = 5

function taskAddress(task) {
  return {
    deviceId: task.deviceId,
    taskId: task.taskId,
    workspacePath: task.workspacePath,
    threadId: task.threadId,
    title: task.title,
    runtimeHandle: task.runtimeHandle,
  }
}

async function waitForTask(readTask, taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = await readTask(taskId)
    if (task?.threadId?.trim()) return task
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Executor did not expose forked task ${taskId} within ${timeoutMs}ms`)
}

async function waitForArchivedTasks(rpc, taskIds, present, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const archived = await rpc('runtime.archived_conversations.list', {})
    const archivedIds = new Set((archived.items ?? []).map(item => item.taskId))
    if (taskIds.every(taskId => archivedIds.has(taskId) === present)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(
    `Archived task state did not settle for ${taskIds.join(', ')} within ${timeoutMs}ms`
  )
}

async function latestTurnId(rpc, task) {
  const mappedTurnIds = Object.values(task.runtimeHandle?.turnIdsBySubtask ?? {}).filter(
    value => typeof value === 'string' && value.trim()
  )
  if (mappedTurnIds.length > 0) return mappedTurnIds.at(-1)
  const transcript = await rpc('runtime.tasks.transcript', { taskId: task.taskId })
  assert.equal(transcript.success, true, 'The executor must read the real Codex transcript')
  assert.ok(Array.isArray(transcript.turns) && transcript.turns.length > 0)
  const turnId = transcript.turns.at(-1)?.id
  assert.equal(typeof turnId, 'string', 'The Codex transcript must expose a turn ID')
  return turnId
}

export function createDesktopScenario({
  executorHome,
  codexSqliteHome,
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  createOwner = control =>
    localArchivedCleanupOwner({
      control,
      workspacePath,
      projectName: '归档分叉清理验证',
      uiTimeoutMs,
      executorHome,
      codexSqliteHome,
    }),
}) {
  return {
    handleHttp: archivedCleanupModel('archive-fork', ANSWER),
    async verify(control) {
      const owner = createOwner(control)
      const { rpc, readTask } = owner
      await owner.openWorkspace()
      const selected = await startArchivedCleanupTask({
        control,
        owner,
        prompt: 'Reply ARCHIVED_FORK_CLEANUP_READY.',
        answer: ANSWER,
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })
      const { threadId } = selected
      const rootTask = await waitForTask(readTask, selected.taskId, uiTimeoutMs)
      assert.equal(rootTask.workspacePath, workspacePath)
      const retention = await seedHistoryRetention(
        owner.executorHome,
        owner.codexSqliteHome,
        threadId
      )
      const chain = [
        {
          deviceId: selected.deviceId,
          taskId: rootTask.taskId,
          workspacePath: rootTask.workspacePath,
          threadId,
          title: rootTask.title,
          runtimeHandle: rootTask.runtimeHandle,
        },
      ]
      const forkTurnId = await latestTurnId(rpc, rootTask)

      for (let index = 1; index < CHAIN_LENGTH; index += 1) {
        const source = chain.at(-1)
        const fork = await rpc('runtime.tasks.fork_at_turn', {
          ...taskAddress(source),
          lastTurnId: forkTurnId,
          title: `Archived fork ${index}`,
        })
        assert.equal(fork.accepted, true, JSON.stringify(fork))
        assert.equal(fork.setupError ?? null, null, JSON.stringify(fork))
        const targetTask = await waitForTask(readTask, fork.target.taskId, uiTimeoutMs)
        assert.equal(
          targetTask.parent?.taskId,
          source.taskId,
          'Each real Codex fork must reference the previous thread'
        )
        assert.equal(targetTask.workspacePath, rootTask.workspacePath)
        chain.push({
          deviceId: selected.deviceId,
          taskId: targetTask.taskId,
          workspacePath: targetTask.workspacePath,
          threadId: targetTask.threadId,
          title: targetTask.title,
          runtimeHandle: targetTask.runtimeHandle,
        })
      }
      assert.equal(new Set(chain.map(task => task.taskId)).size, CHAIN_LENGTH)

      const firstFour = chain.slice(0, -1)
      for (const task of firstFour) {
        assert.equal((await rpc('runtime.tasks.archive', task)).accepted, true)
      }
      await waitForArchivedTasks(
        rpc,
        firstFour.map(task => task.taskId),
        true,
        uiTimeoutMs
      )

      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      const deleteSelectors = chain.map(archivedDeleteButton)
      const [parentDelete] = deleteSelectors
      await removeArchivedTask(control, parentDelete)
      await control.command('waitFor', '[data-testid="archived-operation-error"]', {
        text: 'forked history still references it',
        timeoutMs: uiTimeoutMs,
      })
      await waitForArchivedTasks(rpc, [chain[0].taskId], true, uiTimeoutMs)
      // Cleanup can report its failure before the cloud archive refresh restores the row.
      await control.command('waitFor', parentDelete, {
        visible: true,
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', parentDelete)),
        1,
        'An archive still referenced by an undeleted fork must remain visible'
      )

      assert.equal((await rpc('runtime.tasks.archive', chain.at(-1))).accepted, true)
      await waitForArchivedTasks(
        rpc,
        chain.map(task => task.taskId),
        true,
        uiTimeoutMs
      )
      const cleanupTimeoutMs = uiTimeoutMs + 20_000
      const taskIds = chain.map(task => task.taskId)
      await control.command('startRuntimeCleanupRecorder', 'body', {
        value: JSON.stringify({ taskIds }),
      })
      await retention.verifyExpired()
      const deleted = await rpc('runtime.archived_conversations.delete_bulk', {
        items: chain.map(taskAddress),
      })
      assert.equal(deleted.accepted, true, JSON.stringify(deleted))
      assert.equal(deleted.acceptedCount, CHAIN_LENGTH)

      const cleanup = JSON.parse(
        await control.command('waitForRuntimeCleanupEvents', 'body', {
          value: JSON.stringify({ taskIds, timeoutMs: cleanupTimeoutMs }),
          timeoutMs: cleanupTimeoutMs,
        })
      )
      for (const task of chain) {
        const result = cleanup.cleanupByTaskId[task.taskId]
        assert.ok(result, `Runtime cleanup did not report task ${task.taskId}`)
        assert.deepEqual(
          result.errors,
          [],
          `Runtime cleanup failed for ${task.taskId}: ${JSON.stringify(result)}`
        )
      }
      await retention.verifyDeleted()
      for (const task of chain) {
        await assert.rejects(
          () =>
            rpc('runtime.tasks.transcript', {
              taskId: task.taskId,
              threadId: task.threadId,
            }),
          /thread|rollout|not found|codex/i,
          `Codex thread ${task.threadId} still exists after cleanup`
        )
      }

      await waitForArchivedTasks(
        rpc,
        chain.map(task => task.taskId),
        false,
        cleanupTimeoutMs
      )
      await control.command('navigate', 'body', { value: '/' })
      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      await control.command('waitFor', '[data-testid="archived-conversations-settings-page"]')
      await control.command('waitFor', '[data-testid="archived-operation-error"]', {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      // Reopening settings can render cached rows before the cloud archive refresh completes.
      const chainDelete = deleteSelectors.join(', ')
      await control.command('waitFor', chainDelete, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', chainDelete)),
        0,
        'The complete fork chain must be removed after batch cleanup'
      )
    },
  }
}
