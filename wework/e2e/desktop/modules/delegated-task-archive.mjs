import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  handleModelMaintenanceRequest,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { waitForValue } from './wait.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const userId = 0
const dispatch = 'Delegate the implementation and verification in parallel.'
const jobs = [
  { roleId: 'archive-dev', title: 'Implement feature', message: 'ARCHIVE_DELEGATED_DEVELOPMENT' },
  { roleId: 'archive-qa', title: 'Verify feature', message: 'ARCHIVE_DELEGATED_VERIFICATION' },
]

function delegate(body, tasks) {
  for (const job of jobs) {
    const id = job.roleId
    if (!requestContainsToolOutput(body, id)) {
      return mcpToolRequestEvents(body, {
        toolName: 'delegate_role_task',
        directToolName: 'mcp__wework_stand_in__delegate_role_task',
        argumentsValue: { ...job, requestId: id },
        searchCallId: id + '-search',
        toolCallId: id,
      }).events
    }
    const result = JSON.parse(readMcpToolOutput(body, id))
    assert.equal(result.accepted, true, JSON.stringify(result))
    assert.ok(result.taskId)
    tasks.set(id, result.taskId)
  }
  return [assistantMessage('Both tasks delegated.')]
}

function rpcGroup(control, uiTimeoutMs) {
  const runtimeBurst = Symbol()
  return (method, params, timeout = uiTimeoutMs) =>
    requestExecutor(control, method, params, timeout, { runtimeBurst })
}

async function startDelegations(rpc, workspace) {
  const settings = await rpc('runtime.stand_in.personal.get', { userId })
  const catalog = await rpc('runtime.runner.catalog', {})
  const selected = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
  assert.ok(selected, 'Expected a default Codex route for delegated work')
  const { runtime, provider, model_id } = selected
  const model = { runtime, provider, model_id }
  await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...settings,
      primary: { enabled: true, prompt: '', preferences: '', ...settings.primary, model },
      roles: jobs.map(job => ({
        ...standInRoleFixture(settings.executionDeviceId, job.roleId),
        enabled: true,
        workspace,
        name: job.title,
        prompt: job.title,
        model,
      })),
    },
  })
  const parent = await rpc('runtime.stand_in.conversation', { userId, message: dispatch })
  assert.ok(parent.taskId, 'The dispatcher must have a real session')
  return parent.taskId
}

async function checkActiveList(rpc, target, sibling, running) {
  const { workspaces } = await rpc('runtime.tasks.list', {})
  const active = workspaces.flatMap(workspace => workspace.tasks)
  assert.ok(!active.some(item => item.taskId === target.taskId), 'Archived child returned')
  const other = active.find(item => item.taskId === sibling.taskId)
  assert.ok(other, 'Archiving one child removed its sibling')
  if (running) {
    assert.equal(other.running, true)
    const { task } = await rpc('runtime.tasks.get', { taskId: other.taskId })
    assert.equal(task.executionState.turnId, sibling.executionState.turnId)
  }
  const archived = await rpc('runtime.tasks.get', { taskId: target.taskId })
  assert.equal(archived.code, 'task_archived')
}

async function gatedArchive(rpc, gate, task, timeout) {
  const {
    taskId,
    threadId,
    executionState: { turnId },
  } = task
  assert.ok(threadId && turnId)
  await gate.arm({ threadId, turnId })
  let finished = false
  const archive = rpc('runtime.tasks.archive', { taskId }, 15_000).finally(() => {
    finished = true
  })
  try {
    const held = await Promise.race([
      gate.wait(),
      archive.then(result =>
        assert.fail('Archive returned before interruption: ' + JSON.stringify(result))
      ),
    ])
    assert.equal(held.notification, 'turn/completed')
    assert.equal(held.threadId, threadId)
    assert.equal(held.turnId, turnId)
    assert.equal(held.status, 'interrupted')
    const current = await rpc('runtime.tasks.get', { taskId })
    assert.equal(current.task.executionState.turnId, turnId)
    assert.equal(finished, false, 'Archive completed with the native terminal frame held')
    if (timeout) {
      const refused = await archive
      assert.equal(refused.accepted, false)
      assert.equal(refused.code, 'runtime_task_stop_timeout')
      assert.equal((await rpc('runtime.tasks.get', { taskId })).success, true)
    }
  } finally {
    await gate.release()
  }
  const result = await archive
  assert.equal(result.accepted, !timeout, JSON.stringify(result))
}

async function captureSidebar(control, resultDir, name, timeoutMs) {
  if (process.env.WEWORK_E2E_SCREENSHOTS !== 'all') return
  // Capture the renderer surface even when macOS keeps the isolated window behind other apps.
  const { location } = JSON.parse(await control.command('snapshot', 'body'))
  const client = await createDevtoolsClient(resultDir, timeoutMs)
  const target = (await client({ action: 'targets' })).find(
    entry => entry.type === 'window' && entry.url === location
  )?.id
  assert.ok(target, 'The active archive window must be available for capture')
  try {
    const { data } = await client({
      action: 'command',
      target,
      method: 'Page.captureScreenshot',
      params: { format: 'png', fromSurface: true },
    })
    await writeFile(join(resultDir, name), Buffer.from(data, 'base64'))
  } finally {
    await client({ action: 'detach', target })
  }
}

export function createDelegatedArchive({
  gate,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
  restartDesktopApp,
}) {
  const tasks = new Map()
  let active = false
  let sequence = 0
  return {
    prompts: jobs.map(job => job.message),
    handleModel(body, response) {
      if (!active) return
      if (handleModelMaintenanceRequest(body, response)) return true
      const text = modelMessageText(body.input.findLast(item => item.role === 'user'))
      const worker = jobs.find(job => text.includes(job.message))
      if (worker) return worker.message
      const events = text.includes(dispatch) ? delegate(body, tasks) : [assistantMessage('Noted.')]
      const id = 'archive-dispatch-' + ++sequence
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control, streams, workspace) {
      const rpc = rpcGroup(control, uiTimeoutMs)
      active = true
      await control.command('navigate', 'body', { value: '/' })
      const parent = await startDelegations(rpc, workspace)
      await waitForValue(
        () =>
          jobs.map(job => ({
            id: tasks.get(job.roleId),
            streams: streams.get(job.message)?.length,
          })),
        workers => workers.every(worker => worker.id && worker.streams),
        'Both real delegated tasks must reach the model',
        modelResponseTimeoutMs
      )
      const [target, sibling] = await Promise.all(
        jobs.map(async job => {
          const taskId = tasks.get(job.roleId)
          const { task } = await rpc('runtime.tasks.get', { taskId })
          assert.equal(task.running, true)
          assert.equal(task.runtimeHandle.origin.type, 'stand_in_task')
          assert.equal(task.runtimeHandle.origin.sourceTaskId, parent)
          return task
        })
      )
      assert.notEqual(target.taskId, sibling.taskId)
      const row = task => testId('runtime-local-task-row-' + task.taskId)
      const visible = task => control.command('waitFor', row(task), { visible: true })
      await reloadMainWindow(control)
      await visible(target)
      await visible(sibling)
      await captureSidebar(control, resultDir, 'delegated-running.png', uiTimeoutMs)
      await gatedArchive(rpc, gate, target, false)
      await checkActiveList(rpcGroup(control, uiTimeoutMs), target, sibling, true)
      await reloadMainWindow(control)
      await visible(sibling)
      await control.command('waitFor', row(target), { visible: false })
      await checkActiveList(rpcGroup(control, uiTimeoutMs), target, sibling, true)
      await captureSidebar(control, resultDir, 'delegated-reload.png', uiTimeoutMs)
      await gatedArchive(rpc, gate, sibling, true)
      await waitForValue(
        async () =>
          (await rpc('runtime.tasks.get', { taskId: sibling.taskId })).task?.executionState,
        state => state?.phase === 'idle' && state.latestTurnId === sibling.executionState.turnId,
        'Late completion must settle the unarchived sibling',
        uiTimeoutMs
      )
      await restartDesktopApp()
      await visible(sibling)
      await control.command('waitFor', row(target), { visible: false })
      await checkActiveList(rpcGroup(control, uiTimeoutMs), target, sibling, false)
      await captureSidebar(control, resultDir, 'delegated-restart.png', uiTimeoutMs)
    },
  }
}
