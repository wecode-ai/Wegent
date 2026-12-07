import assert from 'node:assert/strict'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

export async function captureQueuedTeamRestart({
  targetRpc,
  deviceId,
  queuedId,
  parentTaskId,
  readTeamBranches,
  taskPermissions,
  executions,
  deliveries,
  timeoutMs,
  userId,
}) {
  const readBranch = async () =>
    (await readTeamBranches()).items.find(branch => branch.taskId === queuedId)
  const readTask = async () => (await targetRpc('runtime.tasks.get', { taskId: queuedId })).task
  assert.ok(queuedId)
  // The coordinator accepts the delegation before the target durably admits it.
  const sourceBranch = await storyUntil(
    readBranch,
    branch => Boolean(branch?.taskAddress || branch?.errorCode),
    timeoutMs,
    'The source Team did not receive the target admission for the queued child'
  )
  assert.ok(sourceBranch?.root)
  assert.equal(sourceBranch.deviceId, deviceId)
  assert.equal(sourceBranch.parentTaskId, parentTaskId)
  assert.equal(sourceBranch.attempt, 0)
  assert.ok(!sourceBranch.errorCode, `Target admission failed: ${sourceBranch.errorCode}`)
  assert.deepEqual(sourceBranch.taskAddress, { deviceId, taskId: queuedId })
  assert.ok(taskPermissions, 'The Team specialist must have a saved account grant')
  const commandId = `${queuedId}:create`
  const readReceipt = () =>
    targetRpc('runtime.tasks.commands.get', { taskId: queuedId, commandId, userId })
  const task = await readTask()
  assert.equal(task.status, 'queued')
  assert.equal(task.running, false)
  assert.ok(task.queuePosition > 0)
  assert.equal(task.runtimeHandle.origin.sourceTaskId, parentTaskId)
  assert.deepEqual(task.runtimeHandle.taskPermissions, taskPermissions)
  const originalReceipt = await readReceipt()
  assert.equal(originalReceipt.commandId, commandId)
  assert.equal(originalReceipt.state, 'queued')
  assert.ok(originalReceipt.commandFingerprint)
  assert.equal(executions(), 0)
  const targetQueue = {
    taskId: queuedId,
    queuePosition: task.queuePosition,
    workspacePath: task.workspacePath,
    sourceBranch,
    receipt: originalReceipt,
  }
  return {
    afterStop() {
      assert.equal(executions(), 0, 'Team child ran in the old target process')
    },
    async verify() {
      const resumed = await storyUntil(
        readTask,
        task => task?.status === 'done' && Boolean(task.threadId),
        timeoutMs,
        'The admitted Team child did not finish on the restarted target'
      )
      assert.equal(resumed.taskId, queuedId)
      assert.equal(resumed.workspacePath, targetQueue.workspacePath)
      assert.deepEqual(resumed.runtimeHandle.taskPermissions, taskPermissions)
      const receipt = await readReceipt()
      assert.equal(receipt.commandId, commandId)
      assert.equal(receipt.commandFingerprint, originalReceipt.commandFingerprint)
      assert.equal(receipt.acceptedAt, originalReceipt.acceptedAt)
      await storyUntil(
        deliveries,
        count => count === 1,
        timeoutMs,
        'The resumed target did not return exactly one original Team result'
      )
      assert.equal(executions(), 1)
      const completedBranch = await storyUntil(
        readBranch,
        branch => branch?.status === 'done',
        timeoutMs,
        'The source Team did not settle the original branch'
      )
      assert.equal(completedBranch.root, sourceBranch.root)
      assert.equal(completedBranch.attempt, sourceBranch.attempt)
      return {
        targetQueue,
        taskPermissions,
        completedBranch,
        resumed: { taskId: resumed.taskId, threadId: resumed.threadId, receipt },
        executions: executions(),
        deliveries: deliveries(),
      }
    },
  }
}
