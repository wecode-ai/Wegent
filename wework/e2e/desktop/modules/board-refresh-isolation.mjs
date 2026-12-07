import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import {
  waitForCompletedOwnerTaskThread,
  waitForCompletedRuntimeTaskThread,
} from './runtime-task-evidence.mjs'
import { readDefaultRuntimeIssue } from './stand-in-cloud-storage.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const MARKER = 'WEWORK_BOARD_REFRESH_ISOLATION'
const TASK_ID = 'board-refresh-isolation'
const MY_TASKS = 'default-work-items'
const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const OBSERVATION_MS = 2_000

function boardReadRule(projectId, method = 'todos.list') {
  return {
    id: 'board-refresh-read',
    kind: 'request',
    name: method,
    where: [{ path: 'params.project_id', equals: projectId }],
    hold: false,
  }
}

// Observe real requests until initial loading and scheduled refreshes have drained.
async function waitForQuietBoard(gates, rule, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let quietSince = Date.now()
  await gates.arm(rule)
  while (Date.now() < deadline) {
    if (await gates.read('board-refresh-read')) {
      await gates.reset()
      await gates.arm(rule)
      quietSince = Date.now()
    } else if (Date.now() - quietSince >= OBSERVATION_MS) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('The board never stopped issuing reads before the metadata update')
}

async function assertBoardIgnoresGoalUpdate({
  projectId,
  runningRevision,
  observeUpdate,
  readObservedBoardRequest,
}) {
  const task = await observeUpdate()
  assert.equal(task.executionState.phase, 'running')
  const revision = BigInt(task.executionState.revision)
  assert.ok(revision > runningRevision, 'Expected a new metadata revision for this board')
  // Cover both immediate My Tasks reads and all 0/500/1500 ms project refreshes.
  const deadline = Date.now() + OBSERVATION_MS
  do {
    assert.equal(
      await readObservedBoardRequest(),
      null,
      `Unchanged execution status refreshed board ${projectId}`
    )
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (Date.now() < deadline)
  return revision
}

export function createBoardRefreshVerification({ workspacePath, uiTimeoutMs, resultDir, cloud }) {
  let release
  let requested = false
  const boards = []
  const held = new Promise(resolve => {
    release = resolve
  })
  return {
    async handleBody(body, response) {
      if (!JSON.stringify(body.input ?? []).includes(MARKER)) return false
      requested = true
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.write(createSse([responseCreated(MARKER)]))
      response.flushHeaders()
      await held
      if (!response.destroyed) {
        response.end(createSse([assistantMessage('Finished'), responseCompleted(MARKER)]))
      }
      return true
    },
    cleanup() {
      release()
    },
    diagnostics() {
      return { taskId: TASK_ID, boards }
    },
    async verify(control, { request, userId = 9001 } = {}) {
      const rpc =
        request ?? ((method, params) => requestExecutor(control, method, params, uiTimeoutMs))
      const gates = runtimeTransportGates(control)
      const catalog = await rpc('runtime.runner.catalog', {})
      const model = catalog.models.find(value => value.runtime === 'codex' && value.is_default)
      assert.ok(model, 'The real Runtime must advertise its default Codex model')
      const created = await rpc('runtime.tasks.create', {
        taskId: TASK_ID,
        title: MARKER,
        workspacePath,
        runtime: 'codex',
        message: MARKER,
        executionRequest: {
          task_id: TASK_ID,
          subtask_id: `${TASK_ID}-initial`,
          user_id: userId,
          prompt: MARKER,
          new_session: true,
          bot: [{ shell_type: 'Codex', name: MARKER }],
          model_config: {
            model_id: model.local_model_id,
            model_provider: model.provider,
            runtime_config: { codex: { use_user_config: true, configured: true } },
          },
        },
      })
      assert.equal(created.accepted, true)
      if (cloud) assert.equal(created.deviceId, cloud.deviceId)
      const address = {
        deviceId: created.deviceId,
        taskId: TASK_ID,
        workspacePath,
        runtime: 'codex',
      }
      const target = cloud ? { address } : { taskId: TASK_ID }
      const readTask = async () => (await rpc('runtime.tasks.get', target)).task
      try {
        await waitForValue(
          async () => requested,
          Boolean,
          'The model request never started',
          uiTimeoutMs
        )
        const running = await waitForValue(
          readTask,
          task => task?.executionState?.phase === 'running',
          'The native task did not enter running state',
          uiTimeoutMs
        )
        let runningRevision = BigInt(running.executionState.revision)
        const systemIssue = cloud
          ? await waitForValue(
              async () => readDefaultRuntimeIssue(cloud.executorHome, address),
              issue => Boolean(issue?.id),
              'The cloud Executor did not persist a My Tasks binding',
              uiTimeoutMs
            )
          : {
              id: (
                await rpc('runtime_tasks.system_context', {
                  device_id: created.deviceId,
                  task_id: TASK_ID,
                })
              ).loop_item_id,
            }
        assert.ok(systemIssue.id, 'The task must have a real persisted My Tasks binding')
        const name = `${MARKER} unrelated project`
        const project = cloud
          ? await cloud.createProject(name)
          : await rpc('projects.create', { name })
        const cardId = cloud
          ? `runtime:${encodeURIComponent(created.deviceId)}:${encodeURIComponent(TASK_ID)}`
          : systemIssue.id
        const card = `[data-testid="cloud-todo-card-${cardId}"]`

        for (const projectId of [String(project.id), MY_TASKS]) {
          const myTasks = projectId === MY_TASKS
          const cloudProject = cloud && !myTasks
          const rule = boardReadRule(
            projectId,
            cloudProject ? 'deliveries.board_snapshot' : undefined
          )
          if (cloudProject) {
            await gates.arm(rule)
            await gates.arm({ ...rule, id: 'board-refresh-loaded', kind: 'response' })
          }
          await control.command('navigate', 'body', {
            value: `/todo?projectStore=${cloudProject ? 'backend' : 'local'}&projectId=${encodeURIComponent(projectId)}`,
          })
          const owner = myTasks ? 'cloud-todo-workspace' : 'collaboration-root'
          await control.command('waitFor', `${CONTENT} [data-testid="${owner}"]`)
          if (myTasks) {
            // This fixture starts the remote task outside the desktop composer.
            // Load the board's runtime inventory before observing metadata-only updates.
            if (cloud) await control.command('refreshRuntimeWork', 'body')
            await control.command(
              'waitFor',
              `${CONTENT} [data-testid="cloud-todo-column-in_progress"] ${card}`,
              { timeoutMs: uiTimeoutMs }
            )
          }
          if (cloudProject) {
            await gates.wait(rule.id)
            await gates.wait('board-refresh-loaded')
            await gates.save(resultDir, `board-initial-load-${projectId}.json`, [
              rule.id,
              'board-refresh-loaded',
            ])
            await gates.reset()
          }
          await waitForQuietBoard(gates, rule, uiTimeoutMs)
          runningRevision = await assertBoardIgnoresGoalUpdate({
            projectId,
            runningRevision,
            async observeUpdate() {
              await gates.arm({
                id: 'board-refresh-native-event',
                kind: 'event',
                name: 'runtime.turn.updated',
                where: [
                  { path: 'payload.taskId', equals: TASK_ID },
                  { path: 'payload.deviceId', equals: created.deviceId },
                ],
              })
              const updated = await rpc('runtime.tasks.goal.set', {
                ...target,
                objective: `${MARKER} ${projectId}`,
                status: 'active',
              })
              assert.equal(updated.success, true)
              const event = await gates.wait('board-refresh-native-event')
              const { task } = event.value.payload.data
              // Deliver the original native event before observing the board.
              await gates.release('board-refresh-native-event')
              if (cloud) {
                await waitForValue(
                  async () =>
                    JSON.parse(
                      await control.command('getRuntimeLifecycleState', 'body', {
                        value: JSON.stringify(address),
                      })
                    ),
                  snapshot => {
                    const state = snapshot?.task?.executionState
                    return (
                      state?.phase === 'running' &&
                      BigInt(state.revision) >= BigInt(task.executionState.revision)
                    )
                  },
                  'The desktop did not apply the remote task metadata revision',
                  uiTimeoutMs
                )
              }
              return task
            },
            readObservedBoardRequest: () => gates.read('board-refresh-read'),
          })
          await gates.save(resultDir, `board-refresh-${projectId}.json`, [
            'board-refresh-read',
            'board-refresh-native-event',
          ])
          boards.push({ projectId, executionRevision: runningRevision.toString() })
          await gates.reset()
        }

        const completedGoal = await rpc('runtime.tasks.goal.set', {
          ...target,
          status: 'complete',
        })
        assert.equal(completedGoal.success, true)
        await gates.arm(boardReadRule(MY_TASKS))
        release()
        if (cloud) await waitForCompletedOwnerTaskThread(readTask, TASK_ID, uiTimeoutMs)
        else await waitForCompletedRuntimeTaskThread(control, TASK_ID, uiTimeoutMs)
        await gates.wait('board-refresh-read')
        await control.command('waitFor', `${CONTENT} [data-testid="cloud-todo-column-in_review"]`, {
          text: MARKER,
        })
        await control.command(
          'waitFor',
          `${CONTENT} [data-testid="cloud-todo-column-in_review"] ${card}`,
          { timeoutMs: uiTimeoutMs }
        )
        const persisted = cloud
          ? await waitForValue(
              async () => readDefaultRuntimeIssue(cloud.executorHome, address),
              issue => issue?.status === 'in_review',
              'The cloud Executor did not persist completion in its bound Issue',
              uiTimeoutMs
            )
          : await rpc('todos.get', { project_id: MY_TASKS, task_id: systemIssue.id })
        assert.equal(
          persisted.status,
          'in_review',
          'Real completion must still persist Issue review'
        )
        await gates.save(resultDir, 'board-refresh-completion.json', ['board-refresh-read'])
        boards.push({ issueId: systemIssue.id, status: persisted.status })
      } finally {
        release()
        await gates.reset()
        await rpc('runtime.tasks.goal.clear', target)
      }
    },
  }
}
