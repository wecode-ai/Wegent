import type { RuntimeTaskAddress } from '@/types/api'
import {
  beginRuntimeTokenMetrics,
  clearAllRuntimeTokenMetrics,
  clearRuntimeTokenMetrics,
  resumeRuntimeTokenMetrics,
  runtimeTokenMetricsCollectionEnabled,
  runtimeTokenMetricsKey,
  settleRuntimeTokenMetrics,
} from '@wegent/chat-core/runtime-token-metrics'
import type { RuntimeContextUsage } from '@wegent/chat-core/runtime'

const MAX_RETAINED_TOKEN_METRICS_TASKS = 64

interface SharedTokenMetricTask {
  address: RuntimeTaskAddress
  turnId: string | null
  baselineUsage: RuntimeContextUsage | null
}

/**
 * Retained workspace tabs share one parsed task stream, and the coordinator
 * hands callbacks to whichever tab is active. Metric turn ownership therefore
 * has to be task-scoped, not tab-scoped, or switching tabs mid-turn discards
 * the remaining deltas and settlement for the task.
 */
const sharedTokenMetricTasks = new Map<string, SharedTokenMetricTask>()

const settledMetricKeys = new Set<string>()

function rememberTokenMetricsTask(address: RuntimeTaskAddress) {
  const key = runtimeTokenMetricsKey(address)
  settledMetricKeys.delete(key)
  let task = sharedTokenMetricTasks.get(key)
  if (!task) {
    task = { address, turnId: null, baselineUsage: null }
    sharedTokenMetricTasks.set(key, task)
  }
  return task
}

// Only completed turns compete for baseline retention. Live turns can move
// between tabs even while collection is disabled.
function finishMetricTask(key: string, task: SharedTokenMetricTask) {
  task.turnId = null
  settledMetricKeys.add(key)
  if (settledMetricKeys.size <= MAX_RETAINED_TOKEN_METRICS_TASKS) return
  const oldest = settledMetricKeys.values().next().value
  if (oldest === undefined) return
  settledMetricKeys.delete(oldest)
  const expired = sharedTokenMetricTasks.get(oldest)
  sharedTokenMetricTasks.delete(oldest)
  if (expired) clearRuntimeTokenMetrics(expired.address)
}

export function resumeMetricTurn(address: RuntimeTaskAddress, turnId: string) {
  if (!runtimeTokenMetricsCollectionEnabled()) return false
  const task = sharedTokenMetricTasks.get(runtimeTokenMetricsKey(address))
  return (
    task?.turnId === turnId && resumeRuntimeTokenMetrics({ address, turnId }, task.baselineUsage)
  )
}

export function startMetricTurn(address: RuntimeTaskAddress, turnId: string) {
  const task = rememberTokenMetricsTask(address)
  if (task.turnId === turnId) return false
  task.turnId = turnId
  const baseline = task.baselineUsage
  task.baselineUsage = null
  beginRuntimeTokenMetrics({ address, turnId }, baseline)
  return true
}

export function updateMetricBaseline(
  address: RuntimeTaskAddress,
  usage: RuntimeContextUsage | null
) {
  if (!runtimeTokenMetricsCollectionEnabled()) return
  const task = sharedTokenMetricTasks.get(runtimeTokenMetricsKey(address))
  if (task && !task.turnId) task.baselineUsage = usage
}

export function settleMetricTurn(address: RuntimeTaskAddress, turnId: string) {
  const key = runtimeTokenMetricsKey(address)
  const task = sharedTokenMetricTasks.get(key)
  if (task?.turnId !== turnId) return
  finishMetricTask(key, task)
  settleRuntimeTokenMetrics({ address, turnId })
}

export function recoverMetricTask(address: RuntimeTaskAddress) {
  const key = runtimeTokenMetricsKey(address)
  const task = sharedTokenMetricTasks.get(key)
  if (task) {
    task.baselineUsage = null
    finishMetricTask(key, task)
  }
  clearRuntimeTokenMetrics(address)
}

export function resetStreamMetrics() {
  sharedTokenMetricTasks.clear()
  settledMetricKeys.clear()
  clearAllRuntimeTokenMetrics()
}
