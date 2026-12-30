import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { coreRunnerSlots } from './core-runner-slots.mjs'

import { CHECKPOINT_RESOURCE_BUDGETS, expandDesktopCheckpoints } from '../../wework/e2e/desktop/checkpoints.mjs'

const measurements = JSON.parse(
  readFileSync(new URL('../ci/wework-windows-checkpoint-durations.json', import.meta.url))
)

const linuxOnlyCheckpoints = new Set([
  // Native sandbox probes require a Unix workspace and shell.
  'stand-in-role-delegation-cross-device',
  // Smart App publishing uses the Linux Legacy image. Keep both in Linux Core
  // until a native Windows publisher is available.
  'harness-app-lifecycle',
  'harness-app-models',
])

const preparationGroups = {
  'local-harness': [
    'claude-runtime',
    'claude-runtime-personal-team',
    'claude-runtime-message-sequence',
    'acp-conversation',
    'local-harness',
    'transcript-sync',
    'workbench-mode',
    'startup-fault-isolation',
  ],
  'object-storage': ['collaboration-issue-mcp-comments', 'collaboration-delivery-editing'],
  'dingtalk-protocol-fixture': [
    'stand-in-identities',
    'stand-in-connections',
    'stand-in-cli',
    'stand-in-self-learning',
  ],
}

function preparationTasks(checkpoints) {
  const pending = new Map(checkpoints.map(checkpoint => [checkpoint.segment, checkpoint]))
  const tasks = []
  // These checkpoints shared expensive preparation in the original Core matrix.
  for (const [preparation, group] of Object.entries(preparationGroups)) {
    const members = group.map(segment => pending.get(segment)).filter(Boolean)
    if (!members.length) continue
    tasks.push({
      segments: members.map(checkpoint => checkpoint.segment),
      seconds: members.reduce(
        (total, checkpoint) => total + checkpoint.seconds,
        measurements.preparationSeconds[preparation]
      ),
    })
    for (const checkpoint of members) pending.delete(checkpoint.segment)
  }
  for (const checkpoint of pending.values()) {
    tasks.push({ segments: [checkpoint.segment], seconds: checkpoint.seconds })
  }
  return tasks.sort((a, b) => b.seconds - a.seconds || a.segments[0].localeCompare(b.segments[0]))
}

export function checkpointSeconds(segment, seconds = measurements.seconds) {
  const checkpoints = expandDesktopCheckpoints([segment])
  if (checkpoints.some(checkpoint => seconds[checkpoint] === undefined)) return null
  return checkpoints.reduce((total, checkpoint) => total + seconds[checkpoint], 0)
}

function assignTask(shard, task) {
  shard.segments.push(...task.segments)
  shard.seconds += task.seconds
}

function leastLoaded(shards) {
  return shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best))
}

function needsCloud(segments) {
  return expandDesktopCheckpoints(segments).some(
    checkpoint => CHECKPOINT_RESOURCE_BUDGETS.get(checkpoint) !== 'local'
  )
}

function balanceMeasuredWork(shards, ordinary, unmeasured, checkpoints, durations) {
  const origins = new Map(checkpoints.map(checkpoint => [checkpoint.segment, checkpoint.origin]))
  // Move cloud work off otherwise local runners first to avoid extra runtime setup.
  const localOnly = new Set(shards.filter(shard => !needsCloud(shard.segments)))
  const retained = []
  for (const task of preparationTasks(checkpoints)) {
    const source = shards.find(
      shard =>
        unmeasured.has(shard.id) &&
        task.segments.every(segment => origins.get(segment) === shard.id)
    )
    if (source) {
      assignTask(source, task)
      retained.push({ source, task, releaseCloud: localOnly.has(source) && needsCloud(task.segments) })
    } else {
      assignTask(leastLoaded(ordinary), task)
    }
  }
  const active = [...new Set([...ordinary, ...retained.map(entry => entry.source)])]
  const knownLoad = shard =>
    shard.segments.reduce((total, segment) => total + (durations.get(segment) ?? 0), 0)
  retained.sort((a, b) =>
    Number(b.releaseCloud) - Number(a.releaseCloud) ||
    b.source.seconds - a.source.seconds || b.task.seconds - a.task.seconds
  )
  for (const { source, task } of retained) {
    const target = leastLoaded(ordinary)
    const knownCost = task.segments.reduce((total, segment) => total + durations.get(segment), 0)
    // Unknown costs are not estimated. Only move original measured work away,
    // without raising either known checkpoint or preparation-inclusive peaks.
    if (
      target.seconds + task.seconds > Math.max(...active.map(shard => shard.seconds)) ||
      knownLoad(target) + knownCost > Math.max(...active.map(knownLoad))
    )
      continue
    source.segments = source.segments.filter(segment => !task.segments.includes(segment))
    source.seconds -= task.seconds
    assignTask(target, task)
  }
}

export function selectWindowsCheckpoints(matrix) {
  return {
    ...matrix,
    include: matrix.include
      .map(entry => ({
        ...entry,
        segments: entry.segments
          .split(',')
          .filter(segment => !linuxOnlyCheckpoints.has(segment))
          .join(','),
      }))
      .filter(entry => entry.segments),
  }
}

export function balanceWindowsMatrix(matrix, seconds = measurements.seconds, runnerScale = 1) {
  return balanceSelectedMatrix(selectWindowsCheckpoints(matrix), seconds, runnerScale)
}

// Historical replays must retain the checkpoints present when timings were captured.
export function balanceSelectedMatrix(matrix, seconds = measurements.seconds, runnerScale = 1) {
  // Preserve the two exclusive benchmark shards when adding runner capacity.
  const fixed = new Set(['core-9', 'core-10'])
  const unmeasured = new Set()
  const durations = new Map()
  const pinned = new Set()
  const setup = new Map()
  for (const entry of matrix.include) {
    const segments = entry.segments.split(',')
    for (const segment of segments) {
      if (durations.has(segment)) throw new Error(`Duplicate Windows Core segment: ${segment}`)
      durations.set(segment, checkpointSeconds(segment, seconds))
    }
    if (fixed.has(entry.id)) continue
    const unknown = new Set(segments.filter(segment => durations.get(segment) === null))
    if (!unknown.size) continue
    unmeasured.add(entry.id)
    // Pin only siblings sharing setup with an unknown checkpoint on this runner.
    for (const [name, group] of Object.entries(preparationGroups)) {
      if (!group.some(segment => unknown.has(segment))) continue
      setup.set(entry.id, (setup.get(entry.id) ?? 0) + measurements.preparationSeconds[name])
      for (const segment of group) if (segments.includes(segment)) pinned.add(segment)
    }
  }
  const taskCount = matrix.include.reduce(
    (count, entry) => count + (fixed.has(entry.id) ? 1 : entry.segments.split(',').length),
    0
  )
  const entries = [...matrix.include, ...coreRunnerSlots(matrix.include, taskCount, runnerScale)]
  const shards = entries.map(entry => ({
    ...entry,
    segments: [],
    seconds: setup.get(entry.id) ?? 0,
  }))
  // Never add new measured work to a shard whose remaining cost is unknown.
  const ordinary = shards.filter(entry => !fixed.has(entry.id) && !unmeasured.has(entry.id))
  if (!ordinary.length) {
    // A partial selection with no measured destination retains its original work.
    for (const id of unmeasured) fixed.add(id)
  }
  const pending = []
  for (const [index, entry] of matrix.include.entries()) {
    for (const segment of entry.segments.split(',')) {
      const duration = durations.get(segment)
      if (fixed.has(entry.id) || pinned.has(segment) || duration === null) {
        shards[index].segments.push(segment)
        shards[index].seconds += duration ?? 0
      } else {
        pending.push({ segment, seconds: duration, origin: entry.id })
      }
    }
  }
  balanceMeasuredWork(shards, ordinary, unmeasured, pending, durations)
  return {
    include: shards
      .filter(shard => shard.segments.length)
      .map(({ seconds: _, ...entry }) => ({
        ...entry,
        segments: entry.segments.join(','),
      })),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matrix = balanceWindowsMatrix(
    JSON.parse(process.env.CORE_MATRIX),
    measurements.seconds,
    Number(process.env.CORE_RUNNER_SCALE ?? 1)
  )
  console.log(`matrix=${JSON.stringify(matrix)}`)
  if (process.argv.includes('--cloud-shards')) {
    const cloud = matrix.include.filter(shard => needsCloud(shard.segments.split(',')))
    console.log(`cloud=${JSON.stringify(cloud.map(shard => shard.id))}`)
  }
}
