// These checkpoints materialize packaged runtimes or repeatedly reload the full
// renderer. Run them alone so Chromium's network service stays stable on the
// four-vCPU desktop E2E runners. CI shard estimates must account for this prefix.
export const RESOURCE_EXCLUSIVE_CHECKPOINTS = new Set([
  'release-package-startup',
  // Native development approval starts a second complete Electron/Core runtime.
  'security-boundaries',
  'collaboration-issue-task-discovery',
  // Its strict latency budget must observe the product rather than four
  // unrelated Electron workloads saturating the CI runner.
  'runtime-load-performance',
  // Its partial-inventory guard must run through the real system-idle scheduler.
  // Parallel Electron workloads keep CPU pressure above the production limit.
  'plugin-uninstall-lost-response',
  // The final Native logout retry has a 2.7–3s dispatch window. Four concurrent
  // desktop sessions exhausted that window on a saturated runner in run 46897860537.
  'plugin-account-auth-password',
  // Three Backend starts competed with parallel Electron sessions in run 49239542849.
  // Recovery passed with only 2.5s left for teardown before the 900s watchdog.
  'cloud-model-recovery',
  // Multiple Electron reloads, remote/cold executors, and 35 model turns ran on a
  // saturated four-vCPU runner (CPU >= 90% in 42 of 61 samples, load1 18.35) in run
  // 49577841078, hitting the 900s watchdog right after writing final evidence.
  'stand-in-cloud-device',
  // Run 49729215734 hit the watchdog during teardown after 58 of 59 CPU samples
  // reached 90% utilization on the four-worker Cloud runner.
  'stand-in-assignment-notifications',
])

export const LINUX_CORE_HISTORY_CHECKPOINT = 'running-conversation-history'

const LINUX_CORE_EXCLUSIVE_CHECKPOINTS = new Set([
  LINUX_CORE_HISTORY_CHECKPOINT,
  // The real task flow took 241s alone and 548s alongside other Electron sessions.
  'core-task-flow',
  'human-interactions-hidden',
  // The trace gate timed out at 10s with the real cleanup still pending while
  // the four-vCPU runner was saturated (run 46745905680, Core extra shard 1).
  'idle-filesystem-io',
  // Concurrent desktop sessions inflate these CPU samples on four-vCPU runners.
  'idle-executor-requests',
  'executor-stream-recovery',
])

export function isResourceExclusiveCheckpoint(checkpoint, linuxCore = false) {
  return (
    RESOURCE_EXCLUSIVE_CHECKPOINTS.has(checkpoint) ||
    (linuxCore && LINUX_CORE_EXCLUSIVE_CHECKPOINTS.has(checkpoint))
  )
}

// Backend startup and concurrent Electron sessions can delay the 200ms Python
// descriptor request. Keep the workloads observed during descriptor timeouts
// off the same runner as Python startup.
const PYTHON_RUNTIME_STARTUP_PEERS = [
  'collaboration-shared-core',
  'collaboration-templates',
  'collaboration-template-app-device-routing',
  'claude-runtime',
  'conversation-state',
  'stand-in-sessions',
  'stand-in-cli',
  'quota-recovery',
  'permission-modes',
  'model-routing',
  'human-interactions',
  'runtime-task-queue',
  'desktop-device-identity',
  'stand-in',
  'goal-state-sync',
  // These three were active during the descriptor body timeout in run 46648011939.
  'claude-runtime-personal-team',
  'project-automation',
  'collaboration-personal-issues',
  // These workloads overlapped a descriptor header timeout.
  'workbench-control',
  'collaboration-issue-assignment-activity',
  'codex-cloud-config-recovery',
  // Run 49821847550 hit the 200ms header deadline while these sessions were active.
  'transcript-sync',
  'task-board-association',
  'renderer-storage',
]

export function linuxCoreCheckpointResources(checkpoint) {
  if (checkpoint === 'python-runtime' || checkpoint === 'plugin-development') {
    return PYTHON_RUNTIME_STARTUP_PEERS
  }
  return PYTHON_RUNTIME_STARTUP_PEERS.includes(checkpoint) ? [checkpoint] : []
}

export async function runWithCheckpointResources({
  checkpoints,
  workerCount,
  resourceFor,
  exclusiveFor = () => false,
  run,
}) {
  const exclusiveCheckpoints = checkpoints.filter(checkpoint => exclusiveFor(checkpoint))
  for (const checkpoint of exclusiveCheckpoints) {
    await run(checkpoint)
  }
  const parallelCheckpoints = checkpoints.filter(checkpoint => !exclusiveFor(checkpoint))
  const resourcesByCheckpoint = new Map(
    parallelCheckpoints.map(checkpoint => {
      const configuredResources = resourceFor(checkpoint)
      const resources = Array.isArray(configuredResources)
        ? configuredResources
        : configuredResources
          ? [configuredResources]
          : []
      return [checkpoint, [...new Set(resources)]]
    })
  )
  const constrainedResources = new Set()
  const resourceCounts = new Map()
  for (const checkpoint of parallelCheckpoints) {
    for (const resource of resourcesByCheckpoint.get(checkpoint)) {
      const count = (resourceCounts.get(resource) ?? 0) + 1
      resourceCounts.set(resource, count)
      if (count > 1) constrainedResources.add(resource)
    }
  }
  const pending = [
    ...parallelCheckpoints.filter(checkpoint =>
      resourcesByCheckpoint.get(checkpoint).some(resource => constrainedResources.has(resource))
    ),
    ...parallelCheckpoints.filter(
      checkpoint =>
        !resourcesByCheckpoint.get(checkpoint).some(resource => constrainedResources.has(resource))
    ),
  ]
  const activeResources = new Set()
  const waiters = new Set()

  const wakeWorkers = () => {
    for (const wake of waiters) wake()
    waiters.clear()
  }

  const nextCheckpoint = async () => {
    while (pending.length > 0) {
      const index = pending.findIndex(checkpoint => {
        const resources = resourcesByCheckpoint.get(checkpoint)
        return resources.every(resource => !activeResources.has(resource))
      })
      if (index >= 0) {
        const [checkpoint] = pending.splice(index, 1)
        const resources = resourcesByCheckpoint.get(checkpoint)
        for (const resource of resources) activeResources.add(resource)
        return { checkpoint, resources }
      }
      await new Promise(resolve => waiters.add(resolve))
    }
    return null
  }

  const worker = async () => {
    while (true) {
      const item = await nextCheckpoint()
      if (!item) return
      try {
        await run(item.checkpoint)
      } finally {
        for (const resource of item.resources) activeResources.delete(resource)
        wakeWorkers()
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
}
