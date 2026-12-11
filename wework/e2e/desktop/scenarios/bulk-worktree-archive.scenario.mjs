import assert from 'node:assert/strict'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createStartingRef,
  selectExecutionMode,
  verifyArchiveRestore,
  verifyFilePanel,
  verifyGitPanel,
} from '../modules/cloud-worktree-flows.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { waitForCompletedRuntimeTaskThread } from '../modules/runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  commandOutput,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { currentRuntimeTaskFromDebugSnapshot } from '../modules/workspace-flows.mjs'

export function createDesktopScenario({
  workspacePath,
  electronUserDataDirectory,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  return {
    async verify(control) {
      await createSingleRootLocalProject(control, workspacePath, 'Bulk worktree archive')
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const projectId = snapshot.workbench.currentProject.id
      const startingRef = await createStartingRef(workspacePath)
      const tasks = []
      const filename = 'unsaved-bulk-archive.txt'
      control.setScenario('checkpoint_task')
      for (let index = 0; index < 3; index++) {
        if (index > 0) {
          await control.command('navigate', 'body', { value: '/' })
          await control.command(
            'clickWhenEnabled',
            `[data-testid="project-row-${projectId}"] [data-testid="project-new-conversation-button"]`
          )
        }
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
        await selectE2EModel(control)
        await selectExecutionMode(control, 'git_worktree', startingRef.branch)
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `${CHECKPOINT_TASK_PROMPT} Bulk archive fixture ${index + 1}.`,
        })
        await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: CHECKPOINT_TASK_COMPLETION_TEXT,
          timeoutMs: modelResponseTimeoutMs,
        })
        const task = currentRuntimeTaskFromDebugSnapshot(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        )
        assert.ok(task?.taskId && task.workspacePath, 'The task must have an actual worktree')
        assert.equal(
          commandOutput('git', ['rev-parse', 'HEAD'], { cwd: task.workspacePath }),
          startingRef.commit
        )
        assert.notEqual(task.workspacePath, workspacePath)
        assert.ok(!tasks.some(previous => previous.workspacePath === task.workspacePath))
        await waitForCompletedRuntimeTaskThread(control, task.taskId, uiTimeoutMs)
        await writeFile(join(task.workspacePath, filename), task.taskId)
        tasks.push(task)
      }

      const active = tasks.at(-1)
      const marker = 'worktree-tools.md'
      await writeFile(join(active.workspacePath, marker), active.taskId)
      const hash = commandOutput('git', ['hash-object', marker], { cwd: active.workspacePath })
      await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
      const terminal = '[data-testid="embedded-local-terminal"]'
      await control.command('waitFor', terminal, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('terminalInput', terminal, {
        value: 'git hash-object worktree-tools.md\r',
      })
      await until(
        () => control.command('getTerminalText', terminal),
        text => text.includes(hash),
        'The local terminal did not read the active Worktree marker',
        uiTimeoutMs
      )
      await control.command('click', '[data-testid="close-bottom-workspace-panel-button"]')
      await verifyFilePanel(control, active, marker, active.taskId)
      await verifyGitPanel(control, marker)
      const gates = runtimeTransportGates(control)
      try {
        for (const task of tasks) {
          await gates.arm({
            id: task.taskId,
            kind: 'request',
            name: 'runtime.tasks.archive',
            where: [{ path: 'params.taskId', equals: task.taskId }],
          })
        }
        await control.command('clickWhenEnabled', '[data-testid="projects-section-menu"]')
        await control.command(
          'clickWhenEnabled',
          '[data-testid="projects-section-archive-all-chats"]'
        )
        await control.command(
          'clickWhenEnabled',
          '[data-testid="projects-section-archive-conversations-dialog-confirm-button"]'
        )
        const taskIds = tasks.map(task => task.taskId)
        const inFlight = await until(
          async () => (await Promise.all(taskIds.map(id => gates.read(id)))).map(Boolean),
          reached => reached.filter(Boolean).length === 2,
          'Two bulk archive requests did not reach the executor transport'
        )
        const transportLog = await readFile(
          join(electronUserDataDirectory, 'logs', 'executor-transport.log'),
          'utf8'
        )
        assert.equal(
          [
            ...transportLog.matchAll(
              /"method":"runtime\.tasks\.archive","stage":"background_queued"/g
            ),
          ].length,
          2,
          'The third bulk archive request must wait outside the transport queue'
        )
        await Promise.all(
          taskIds.filter((_, index) => inFlight[index]).map(id => gates.release(id))
        )
        const pending = taskIds.find((_, index) => !inFlight[index])
        assert.ok(pending)
        await gates.wait(pending)
        await gates.release(pending)
      } finally {
        await gates.reset()
      }

      await until(
        () => requestExecutor(control, 'runtime.archived_conversations.list', {}, uiTimeoutMs),
        ({ items }) => tasks.every(task => items.some(item => item.taskId === task.taskId)),
        'The Executor did not publish all three bulk-archived conversations',
        uiTimeoutMs
      )
      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      for (const task of tasks) {
        const suffix = `${task.deviceId}-${task.taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
        await control.command('waitFor', `[data-testid="archived-unarchive-button-${suffix}"]`, {
          timeoutMs: uiTimeoutMs,
        })
        await until(
          async () => {
            try {
              await access(task.workspacePath)
              return false
            } catch (error) {
              if (error.code !== 'ENOENT') throw error
              return true
            }
          },
          removed => removed,
          `Archived worktree was not removed for ${task.taskId}`
        )
      }
      const task = tasks[0]
      const restored = await requestExecutor(
        control,
        'runtime.archived_conversations.unarchive',
        { taskId: task.taskId, workspacePath: task.workspacePath },
        uiTimeoutMs
      )
      assert.equal(restored.accepted, true, restored.error)
      assert.equal(await readFile(join(task.workspacePath, filename), 'utf8'), task.taskId)
      await verifyArchiveRestore({
        control,
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        deviceId: task.deviceId,
        projectRowSelector: `[data-testid="project-row-${projectId}"]`,
        workspacePath,
        runtimeWorkDirectory: join(executorHome, 'runtime-work'),
      })
    },
  }
}
