import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { coreRunnerSlots } from './core-runner-slots.mjs'

import {
  DESKTOP_CHECKPOINTS,
  CHECKPOINT_RESOURCE_BUDGETS,
  expandDesktopCheckpoints,
} from '../../wework/e2e/desktop/checkpoints.mjs'
import {
  LINUX_CORE_HISTORY_CHECKPOINT,
  isResourceExclusiveCheckpoint,
  linuxCoreCheckpointResources,
} from '../../wework/e2e/desktop/checkpoint-scheduler.mjs'

const measurements = JSON.parse(
  readFileSync(
    new URL('../ci/wework-linux-checkpoint-durations.json', import.meta.url),
    'utf8',
  ),
)

const fullCloudRunnerScale = 1.75

// These checkpoints timed out when four cold Electron starts unpacked Core plugins
// on the same four-vCPU Cloud runner.
const cloudColdStartPeers = new Set([
  'plugin-package-integrity-recovery',
  'plugin-periodic-reconcile',
  'plugin-runtime-path-recovery',
  'stand-in-sharing',
])

export function balanceLinuxCoreMatrix(
  matrix,
  seconds = measurements.scopes.core,
  runnerScale = 1,
  scope = 'core',
) {
  if (!Array.isArray(matrix?.include))
    throw new Error('Invalid Linux Core matrix')
  const include = matrix.include.map((entry) => ({ ...entry }))
  const history = include.find((entry) =>
    entry.segments.split(',').includes(LINUX_CORE_HISTORY_CHECKPOINT),
  )
  if (!history && scope === 'core' && runnerScale === 1) return { ...matrix, include }
  const checkpoints = (entry) =>
    expandDesktopCheckpoints(entry.segments.split(','))
  const before = include.flatMap(checkpoints).sort()
  const reuseCore9 = (entry) =>
    scope === 'core' && runnerScale > 1 && entry.id === 'core-9' &&
    checkpoints(entry)[0] === 'human-interactions-hidden'
  const pinnedCheckpoint = (entry) => {
    if (scope === 'cloud') {
      // Cloud conversation-state spent 11m12s on a four-worker runner, with
      // CPU busy >=90% in 21 of 45 samples (run 46628780071, Cloud shard 2).
      // Use the existing expanded capacity to give this serial flow its own runner.
      return checkpoints(entry).find(checkpoint =>
        checkpoint === 'plugin-write-coordination' ||
        (runnerScale > 1 && checkpoint === 'conversation-state'),
      )
    }
    if (scope !== 'core') return undefined
    if (entry === history) return LINUX_CORE_HISTORY_CHECKPOINT
    if (['core-9', 'core-10'].includes(entry.id)) return checkpoints(entry)[0]
    return undefined
  }
  const taskCount = include.reduce(
    (total, entry) => total + (pinnedCheckpoint(entry) ? 1 : checkpoints(entry).length),
    0,
  )
  include.push(...coreRunnerSlots(include, taskCount, runnerScale, scope))
  // Keep the dedicated latency benchmarks on their original runners.
  const receivers = include.filter((entry) => !pinnedCheckpoint(entry) || reuseCore9(entry))
  if (!receivers.length)
    return { ...matrix, include }
  const selectedCheckpoints = new Set(before)
  if (selectedCheckpoints.size !== before.length)
    throw new Error('Overlapping Linux Core checkpoints')
  // This serial flow shares its source shard with plugin-write-coordination.
  // Run 49729419397 hit 15 minutes with CPU >=95% in 55/60 samples.
  // Use one of the slots transferred from Core only in the full matrix.
  const assignment = 'stand-in-assignment-notifications'
  const isolateAssignment = scope === 'cloud' && runnerScale === fullCloudRunnerScale &&
    receivers.length > 1 && selectedCheckpoints.has(assignment)
  const pending = include
    .filter((entry) => entry.segments.length)
    .flatMap((entry) => {
      const selected = checkpoints(entry)
      const pinned = pinnedCheckpoint(entry)
      if (pinned) entry.segments = pinned
      if (!pinned && !isolateAssignment) return selected
      return selected.filter((checkpoint) =>
        checkpoint !== pinned && !(isolateAssignment && checkpoint === assignment),
      )
    })
    .sort((a, b) => a.localeCompare(b))
  if (isolateAssignment) receivers.pop().segments = assignment
  const exclusiveFor = (checkpoint) => isResourceExclusiveCheckpoint(checkpoint, scope === 'core')
  // Place isolated prefixes before allocating any work to the parallel workers.
  const ordered = orderLinuxCheckpoints(pending, scope, seconds).sort(
    (a, b) => Number(exclusiveFor(b)) - Number(exclusiveFor(a)),
  )
  const assignments = receivers.map((entry) => ({
    entry,
    checkpoints: reuseCore9(entry) ? ['human-interactions-hidden'] : [],
    workers: Array(measurements.workers).fill(
      reuseCore9(entry) ? seconds['human-interactions-hidden'] ?? 180 : 0,
    ),
  }))
  // Exclusive checkpoints precede the worker queue and occupy the whole runner.
  // Add their duration to every worker, retaining the same runtime isolation.
  const resources = (checkpoint) =>
    scope === 'core'
      ? linuxCoreCheckpointResources(checkpoint)
      : cloudColdStartPeers.has(checkpoint) ? ['cloud-core-plugins-extraction'] : []
  const databaseWork = (checkpoint) =>
    CHECKPOINT_RESOURCE_BUDGETS.get(checkpoint)?.mysqlStatements?.expected ?? 0
  for (const checkpoint of ordered) {
    const exclusive = exclusiveFor(checkpoint)
    const duration = seconds[checkpoint] ?? 180
    const load = (assignment) =>
      exclusive
        ? Math.max(...assignment.workers)
        : Math.min(...assignment.workers)
    const conflicts = (assignment) => {
      const occupied = new Set(assignment.checkpoints.flatMap(resources))
      return Number(resources(checkpoint).some((resource) => occupied.has(resource)))
    }
    // Concurrent long desktop sessions compete for the same CPU. Spread them
    // before filling each runner with shorter checkpoints.
    const longPeers = (assignment) =>
      !exclusive && duration >= 280
        ? assignment.checkpoints.filter(
            (peer) => !exclusiveFor(peer) && (seconds[peer] ?? 0) >= 280,
          ).length
        : 0
    // Score the worker receiving this checkpoint. The longest existing worker
    // must not prevent other workers on the same runner from starting work.
    // The load already includes each runner's exclusive prefix.
    const projectedFinish = (assignment) =>
      load(assignment) + duration +
      longPeers(assignment) * duration * 0.25
    // During the first wave, equally loaded workers should spread real database
    // workloads instead of starting several database stacks on the same runner.
    const databaseLoad = (assignment) =>
      databaseWork(checkpoint) > 0
        ? assignment.checkpoints.reduce((sum, peer) => sum + databaseWork(peer), 0)
        : 0
    assignments.sort(
      (a, b) =>
        conflicts(a) - conflicts(b) ||
        projectedFinish(a) - projectedFinish(b) ||
        load(a) - load(b) ||
        databaseLoad(a) - databaseLoad(b) ||
        a.workers.reduce((sum, value) => sum + value, 0) -
          b.workers.reduce((sum, value) => sum + value, 0) ||
        a.entry.id.localeCompare(b.entry.id),
    )
    const target = assignments[0]
    const worker = target.workers.indexOf(Math.min(...target.workers))
    if (exclusive)
      target.workers = target.workers.map((value) => value + duration)
    else target.workers[worker] += duration
    target.checkpoints.push(checkpoint)
  }
  for (const { entry, checkpoints: selected } of assignments) {
    if (!selected.length)
      throw new Error('Cannot leave a Linux Core runner empty')
    entry.segments = selected.join(',')
  }
  if (
    JSON.stringify(include.flatMap(checkpoints).sort()) !==
    JSON.stringify(before)
  ) {
    throw new Error('Linux Core checkpoint coverage changed')
  }
  return { ...matrix, include }
}

export function balanceLinuxMatrices(core, cloud) {
  const baseline = {
    core: balanceLinuxCoreMatrix(core, measurements.scopes.core, 1.5, 'core'),
    cloud: balanceLinuxCoreMatrix(cloud, measurements.scopes.cloud, 1.5, 'cloud'),
  }
  // Reallocate two of the full-suite Core slots to Cloud after the Assistant
  // checkpoints moved there. Narrow selections keep their existing capacity.
  if (baseline.core.include.length !== 15 || baseline.cloud.include.length !== 12)
    return baseline

  const balanced = {
    core: balanceLinuxCoreMatrix(core, measurements.scopes.core, 1.3, 'core'),
    cloud: balanceLinuxCoreMatrix(cloud, measurements.scopes.cloud, fullCloudRunnerScale, 'cloud'),
  }
  return balanced.core.include.length === 13 && balanced.cloud.include.length === 14
    ? balanced
    : baseline
}

export function orderLinuxCheckpoints(
  segments,
  scope,
  seconds = measurements.scopes[scope],
) {
  if (!['core', 'cloud'].includes(scope))
    throw new Error(`Unknown Linux E2E scope: ${scope}`)
  const checkpoints = expandDesktopCheckpoints(segments)
  for (const checkpoint of checkpoints) {
    if (!DESKTOP_CHECKPOINTS.includes(checkpoint)) {
      throw new Error(`Unknown desktop E2E checkpoint: ${checkpoint}`)
    }
    const duration = seconds[checkpoint]
    if (
      duration !== undefined &&
      (!Number.isFinite(duration) || duration <= 0)
    ) {
      throw new Error(
        `Invalid Linux E2E duration for ${checkpoint}: ${duration}`,
      )
    }
  }
  // Start unmeasured additions first so a new long checkpoint cannot become a tail.
  // Stable sorting retains selection order for equal or unknown durations.
  return checkpoints.sort(
    (a, b) => (seconds[b] ?? Infinity) - (seconds[a] ?? Infinity),
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === '--balance-linux') {
    if (!process.env.CORE_MATRIX || !process.env.CLOUD_MATRIX)
      throw new Error('CORE_MATRIX and CLOUD_MATRIX are required')
    const matrices = balanceLinuxMatrices(
      JSON.parse(process.env.CORE_MATRIX),
      JSON.parse(process.env.CLOUD_MATRIX),
    )
    for (const [scope, matrix] of Object.entries(matrices)) {
      console.log(`${scope}=${JSON.stringify(matrix)}`)
    }
  } else if (['--balance-core', '--balance-cloud'].includes(process.argv[2])) {
    const scope = process.argv[2] === '--balance-cloud' ? 'cloud' : 'core'
    if (!process.env.CORE_MATRIX) throw new Error('CORE_MATRIX is required')
    console.log(
      `matrix=${JSON.stringify(balanceLinuxCoreMatrix(
        JSON.parse(process.env.CORE_MATRIX),
        measurements.scopes[scope],
        Number(process.env.CORE_RUNNER_SCALE ?? 1),
        scope,
      ))}`,
    )
  } else {
    const segments = (process.env.WEWORK_E2E_SEGMENTS ?? '')
      .split(',')
      .filter(Boolean)
    if (!segments.length)
      throw new Error('WEWORK_E2E_SEGMENTS must select at least one checkpoint')
    console.log(
      orderLinuxCheckpoints(
        segments,
        process.env.WEWORK_E2E_PARALLEL_SCOPE,
      ).join(','),
    )
  }
}
