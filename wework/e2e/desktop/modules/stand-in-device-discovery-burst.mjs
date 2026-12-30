import assert from 'node:assert/strict'

export async function verifyStandInDeviceDiscoveryBurst(control, readTraffic) {
  const before = (await readTraffic()).length
  const taskIds = [
    'inventory-waiting',
    ...Array.from({ length: 29 }, (_, index) => `missing-stand-in-task-${index}`),
  ]
  const results = JSON.parse(
    await control.command('readStandInTasksThroughColdDeviceRoute', 'body', {
      value: JSON.stringify(taskIds),
    })
  )
  assert.equal(results.length, taskIds.length)
  assert.equal(results[0].task?.taskId, taskIds[0], 'The real local task must still resolve')
  assert.ok(
    results.slice(1).every(result => !result.success && !result.task),
    'Missing local tasks must remain missing'
  )
  const burst = (await readTraffic()).slice(before)
  // Idle identity checks also emit executor.describe during this window.
  assert.equal(
    burst.filter(row => row.method === 'runtime.tasks.get').length,
    taskIds.length,
    'Each stand-in task must be read exactly once'
  )
  assert.equal(
    burst.filter(row => row.method === 'runtime.worktrees.capabilities').length,
    0,
    'Routing stand-in tasks must not probe optional worktree capabilities'
  )
}
