import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from '../e2e/desktop/modules/executor-rpc.mjs'
import { writeDiagnosticFile } from './ai-verify-devtools.mjs'
import { cpuSnapshot } from './profile-renderer-cpu.mjs'
import {
  readTaskStoreSqliteEvents,
  summarizeTaskStoreSqlite,
} from './profile-renderer-bound-refresh.mjs'

// Match the populated inventory and the burst of deferred retries in the macOS sample.
export const pluginHistoryTaskCount = 156
export const pluginSyncExecutorCpuBudgetMs = 125
// Half of the 390 ms recorded by the passing macOS gate in run 47269959817.
export const taskListExecutorCpuBudgetMs = 195
const pluginSyncRequests = 48
const taskListRequests = 12
const minimumTaskListBytes = 1024 * 1024

function executorCpuMs(before, after) {
  assert.ok(after.executorSeconds >= before.executorSeconds, 'Executor CPU counter moved backwards')
  return Math.round((after.executorSeconds - before.executorSeconds) * 1000)
}

export function executorHistoryHandle(taskId) {
  return {
    userMessagePresentations: Array.from({ length: 128 }, (_, turn) => ({
      turnId: `fixture-turn-${taskId}-${turn}`,
      source: { source: 'manual', taskId },
      displayText: 'A saved user message in this conversation. '.repeat(6),
    })),
    connectionEventSubscriptions: Array.from({ length: 6 }, (_, subscription) => ({
      subscription_key: `fixture-observation-${subscription}`,
      // Active subscriptions retain their snapshots in the inventory.
      status: 'armed',
      source: { profile: 'fixture', kind: 'fixture', name: 'Fixture observation' },
      resource_events: Array.from({ length: 9 }, (_, event) => {
        const key = createHash('sha256').update(`${taskId}:${subscription}:${event}`).digest('hex')
        return {
          key,
          topicId: `fixture-event-${event}`,
          external: { headSha: key.slice(0, 40), objectKind: 'pull_request', status: 'success' },
        }
      }),
    })),
  }
}

export async function measureDeferredPluginSync({ control, resultDir, executorPid, timeoutMs }) {
  const pluginName = 'executor-performance-fixture'
  const root = join(resultDir, 'executor-performance-marketplace')
  const marketplacePath = join(root, '.agents/plugins/marketplace.json')
  const source = join(root, 'plugins', pluginName)
  await mkdir(join(root, '.agents/plugins'), { recursive: true })
  await mkdir(join(source, '.codex-plugin'), { recursive: true })
  await writeFile(
    marketplacePath,
    JSON.stringify({
      name: 'wework-personal',
      plugins: [
        {
          name: pluginName,
          source: { source: 'local', path: `./plugins/${pluginName}` },
          policy: { installation: 'INSTALLED_BY_DEFAULT' },
        },
      ],
    })
  )
  await writeFile(
    join(source, '.codex-plugin/plugin.json'),
    JSON.stringify({ name: pluginName, version: '1.0.0' })
  )
  const origin = await control.command('getLocationOrigin', 'body')
  const requestIds = []
  const runtimeBurst = Symbol()
  const sync = requestId =>
    requestExecutor(
      control,
      'runtime.codex.plugin.sync_bundled',
      { pluginName, marketplacePath },
      timeoutMs,
      { origin, runtimeBurst, requestId }
    )
  const checkDeferred = result => {
    assert.deepEqual(result, { status: 'deferred', updated: false })
  }
  checkDeferred(await sync())
  const executorLog = join(resultDir, 'executor.log')
  const { size: start } = await stat(executorLog)
  const before = await cpuSnapshot([], executorPid)
  for (let requests = 0; requests < pluginSyncRequests; requests += 4) {
    const batch = Array.from({ length: 4 }, () => `desktop-e2e-plugin-sync-${randomUUID()}`)
    requestIds.push(...batch)
    const results = await Promise.all(batch.map(sync))
    results.forEach(checkDeferred)
  }
  const after = await cpuSnapshot([], executorPid)
  const measurement = {
    requests: pluginSyncRequests,
    historyTasks: pluginHistoryTaskCount,
    cpuMs: executorCpuMs(before, after),
    wallMs: after.time - before.time,
    budgetMs: pluginSyncExecutorCpuBudgetMs,
    taskStoreSqliteStatements: summarizeTaskStoreSqlite(
      await readTaskStoreSqliteEvents(executorLog, start, requestIds),
      requestIds
    ),
  }
  await writeDiagnosticFile(join(resultDir, 'executor-plugin-sync-performance.json'), measurement)
  console.log('[executor-plugin-sync-profile]', JSON.stringify(measurement))
  return measurement
}

export async function measureLargeTaskLists({ control, resultDir, executorPid, timeoutMs }) {
  const origin = await control.command('getLocationOrigin', 'body')
  const runtimeBurst = Symbol()
  const list = requestId =>
    requestExecutor(control, 'runtime.tasks.list', {}, timeoutMs, {
      origin,
      runtimeBurst,
      requestId,
    })
  const initial = await list()
  assert.equal(initial.success, true, 'The seeded task inventory could not be loaded')
  const taskCount = result =>
    result.workspaces.reduce((sum, workspace) => sum + workspace.tasks.length, 0)
  const initialTaskCount = taskCount(initial)
  assert.ok(initialTaskCount >= pluginHistoryTaskCount, 'The task inventory missed seeded tasks')
  const decodedBytes = Buffer.byteLength(JSON.stringify(initial))
  assert.ok(
    decodedBytes > minimumTaskListBytes,
    'The task inventory missed the app IPC gzip threshold'
  )
  const executorLog = join(resultDir, 'executor.log')
  const { size: start } = await stat(executorLog)
  const requestIds = []
  const before = await cpuSnapshot([], executorPid)
  for (let requests = 0; requests < taskListRequests; requests += 3) {
    const batch = Array.from({ length: 3 }, () => `desktop-e2e-task-list-${randomUUID()}`)
    requestIds.push(...batch)
    const results = await Promise.all(batch.map(list))
    for (const result of results) {
      assert.equal(result.success, true, 'The Executor did not return the inventory')
      assert.equal(
        result.workspaces.length,
        initial.workspaces.length,
        'Inventory coverage changed'
      )
      assert.equal(taskCount(result), initialTaskCount, 'Inventory size changed during profiling')
    }
  }
  const after = await cpuSnapshot([], executorPid)
  const measurement = {
    requests: taskListRequests,
    tasks: initialTaskCount,
    decodedBytes,
    cpuMs: executorCpuMs(before, after),
    wallMs: after.time - before.time,
    budgetMs: taskListExecutorCpuBudgetMs,
    taskStoreSqliteStatements: summarizeTaskStoreSqlite(
      await readTaskStoreSqliteEvents(executorLog, start, requestIds),
      requestIds
    ),
  }
  await writeDiagnosticFile(join(resultDir, 'executor-task-list-performance.json'), measurement)
  console.log('[executor-task-list-profile]', JSON.stringify(measurement))
  return measurement
}
