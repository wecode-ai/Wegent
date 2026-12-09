import assert from 'node:assert/strict'

export async function moveTaskToProject(control, projectName, address, timeoutMs) {
  const { taskId } = address
  const row = '[data-testid="runtime-local-task-row-' + taskId + '"]'
  await control.command('contextMenu', row)
  await control.command('click', '[data-testid="runtime-local-task-menu-move-' + taskId + '"]')
  const prefix = 'runtime-local-task-move-' + taskId + '-'
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  let targetId
  for (const id of snapshot.testIds.filter(id => id.startsWith(prefix))) {
    if ((await control.command('getText', '[data-testid="' + id + '"]')) === projectName) {
      targetId = id
      break
    }
  }
  assert.ok(targetId, 'The task move menu did not offer the destination project')
  const projectKey = targetId.slice(prefix.length)
  await control.command('click', '[data-testid="' + targetId + '"]')
  await assertMovedProject(control, projectKey, address, timeoutMs)
  return { projectKey, address }
}

export async function assertMovedProject(control, projectKey, address, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).workbench
    if (state?.activeTaskProjectKey === projectKey) {
      assert.equal(state.currentRuntimeTask.taskId, address.taskId)
      assert.equal(state.currentRuntimeTask.workspacePath, address.workspacePath)
      assert.equal(state.currentRuntimeTask.deviceId, address.deviceId)
      assert.equal(state.activeTask?.threadId, address.threadId)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The task did not remain in its destination project')
}
