import { selectExecutionMode } from '../modules/cloud-worktree-flows.mjs'
import assert from 'node:assert/strict'
import { seedHistoryRetention } from '../modules/history-retention.mjs'
import { createSingleRootLocalProject, selectE2EModel } from '../modules/shared.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { createSse, streamingTextEvents } from '../modules/response-protocol.mjs'
import {
  findRuntimeWorkTask,
  waitForCompletedOwnerTask,
} from '../modules/runtime-task-evidence.mjs'
import { waitForValue } from '../modules/wait.mjs'

const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const INPUT = `${ACTIVE} [data-testid="chat-message-input"]`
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
  cloudProject,
}) {
  return {
    // Only the cloud checkpoint has an archive backend. The local model server cannot serve it.
    appEnvironment: cloudProject
      ? undefined
      : {
          WEWORK_E2E_CLOUD_BACKEND_URL: '',
          VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
          WEWORK_E2E_CLOUD_TOKEN: '',
          VITE_WEWORK_E2E_CLOUD_TOKEN: '',
        },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      for await (const _chunk of request) {
        /* Drain the real model request. */
      }
      const events = streamingTextEvents(`archive-fork-${Date.now()}`, ANSWER, 'final_answer')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(createSse([...events.start, ...events.finish]))
      return true
    },
    async verify(control) {
      const rpc =
        cloudProject?.rpc ??
        ((method, params) => requestExecutor(control, method, params, uiTimeoutMs))
      const readTask =
        cloudProject?.readTask ??
        (async taskId =>
          findRuntimeWorkTask(
            JSON.parse(await control.command('getLocalRuntimeWork', 'body')),
            taskId
          ))
      if (cloudProject) {
        await cloudProject.open()
        await selectExecutionMode(control, 'current_workspace')
      } else {
        await createSingleRootLocalProject(control, workspacePath, '归档分叉清理验证')
      }
      await control.command('waitFor', INPUT)
      await selectE2EModel(control)
      await control.command('fill', INPUT, { value: 'Reply ARCHIVED_FORK_CLEANUP_READY.' })
      await control.command('waitFor', `${ACTIVE} [data-testid="send-message-button"]`, {
        enabled: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('press', INPUT, { key: 'Enter' })
      await control.command('waitFor', `${ACTIVE} [data-testid="message-assistant"]`, {
        text: ANSWER,
        timeoutMs: modelResponseTimeoutMs,
      })

      const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const selected = debug.workbench.currentRuntimeTask
      if (cloudProject) assert.equal(selected.deviceId, cloudProject.deviceId)
      const { task: rootTask, threadId } = await waitForCompletedOwnerTask(
        readTask,
        selected.taskId,
        uiTimeoutMs
      )
      assert.equal(rootTask.workspacePath, workspacePath)
      const retention = await seedHistoryRetention(executorHome, codexSqliteHome, threadId)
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
      const deleteSelectors = chain.map(task => {
        const suffix = `${task.deviceId}-${task.taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
        return `[data-testid="archived-delete-button-${suffix}"]`
      })
      const [parentDelete] = deleteSelectors
      await control.command('waitFor', parentDelete)
      await control.command('click', parentDelete)
      await control.command(
        'click',
        '[data-testid="archived-delete-confirm-dialog-confirm-button"]'
      )
      // Leave settings before background cleanup finishes, as a user returning to work would.
      await control.command('navigate', 'body', { value: '/' })
      const notice = '[data-testid="transient-notice"]'
      await control.command('waitFor', notice, { timeoutMs: uiTimeoutMs })
      const message = await control.command('getText', notice)
      assert.doesNotMatch(message, /forked history still references it/)
      assert.ok(!message.includes(threadId), 'Global notices must not expose thread IDs')
      assert.match(message, /已归档任务|Archived tasks/i)
      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      await control.command('waitFor', '[data-testid="archived-operation-error"]', {
        text: 'forked history still references it',
        timeoutMs: uiTimeoutMs,
      })
      await waitForArchivedTasks(rpc, [chain[0].taskId], true, uiTimeoutMs)
      // Read the matching row in the same DOM observation that confirms its visibility.
      const parentRows = JSON.parse(
        await control.command('getElementMetrics', parentDelete, {
          value: JSON.stringify({ waitForMatch: true }),
          visible: true,
          enabled: true,
          timeoutMs: uiTimeoutMs,
        })
      )
      assert.equal(
        parentRows.length,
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
      const staleArchiveSelectors = [
        ...deleteSelectors,
        '[data-testid="archived-loading"]',
        '[data-testid="archived-error"]',
      ].join(', ')
      await waitForValue(
        async () => Number(await control.command('getElementCount', staleArchiveSelectors)),
        count => count === 0,
        'The reopened archive list must load successfully without any of the five fork chain rows',
        uiTimeoutMs
      )
    },
  }
}
