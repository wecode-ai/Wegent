import assert from 'node:assert/strict'
import { ACTIVE_WORKBENCH_SELECTOR } from './shared.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { verifyStandInDeviceTurn } from './stand-in-instance-flows.mjs'

export async function verifyCloudRoleArchive({
  control,
  deviceId,
  sendChat,
  remoteRpc,
  userId,
  roleId,
  taskId,
  threadId,
  previousPrompt,
  freshPrompt,
  completion,
  reopenAndSend,
  modelResponseTimeoutMs,
}) {
  await until(
    () => remoteRpc('runtime.tasks.get', { taskId }),
    value => value.task?.status === 'done' && value.task.running === false,
    'The cloud role must finish its previous turn before archiving',
    modelResponseTimeoutMs
  )
  const archived = await remoteRpc('runtime.tasks.archive', { taskId })
  assert.equal(archived.accepted, true)
  const { conversationTaskId } = await remoteRpc('runtime.stand_in.conversation', {
    userId,
    roleId,
    resolveOnly: true,
  })
  assert.ok(conversationTaskId)
  assert.notEqual(conversationTaskId, taskId)
  await reopenAndSend(freshPrompt)
  const replacement = await verifyStandInDeviceTurn(
    remoteRpc,
    conversationTaskId,
    freshPrompt,
    completion,
    'Cloud Executor replacement conversation',
    modelResponseTimeoutMs
  )
  assert.notEqual(replacement.threadId, threadId)
  const history = await remoteRpc('runtime.tasks.transcript', {
    taskId: conversationTaskId,
    includeFullContent: true,
  })
  assert.ok(!history.messages.some(item => item.role === 'user' && item.content === previousPrompt))
  const archives = await remoteRpc('runtime.archived_conversations.list', {})
  assert.ok(archives.items.some(item => item.taskId === taskId && item.threadId === threadId))
  const replacementArchive = await remoteRpc('runtime.tasks.archive', {
    taskId: conversationTaskId,
  })
  assert.equal(replacementArchive.accepted, true)
  const deleted = await remoteRpc('runtime.archived_conversations.delete', {
    taskId: conversationTaskId,
  })
  assert.equal(deleted.accepted, true)
  await until(
    () => remoteRpc('runtime.archived_conversations.list', {}),
    value =>
      value.items.some(item => item.taskId === taskId) &&
      !value.items.some(item => item.taskId === conversationTaskId),
    'Deleting the replacement must preserve the original cloud archive',
    modelResponseTimeoutMs
  )
  const next = await remoteRpc('runtime.stand_in.conversation', {
    userId,
    roleId,
    resolveOnly: true,
  })
  assert.ok(next.conversationTaskId)
  assert.ok(![taskId, conversationTaskId].includes(next.conversationTaskId))
  const afterDelete = freshPrompt + '_AFTER_DELETE'
  await reopenAndSend(afterDelete)
  const nextTurn = await verifyStandInDeviceTurn(
    remoteRpc,
    next.conversationTaskId,
    afterDelete,
    completion,
    'Cloud Executor after deletion',
    modelResponseTimeoutMs
  )
  assert.ok(![threadId, replacement.threadId].includes(nextTurn.threadId))
  const restored = await remoteRpc('runtime.archived_conversations.unarchive', { taskId })
  assert.equal(restored.accepted, true)
  const original = await remoteRpc('runtime.tasks.transcript', { taskId, includeFullContent: true })
  assert.equal(original.threadId, threadId)
  assert.ok(original.messages.some(item => item.role === 'user' && item.content === previousPrompt))
  assert.ok(!original.messages.some(item => item.role === 'user' && item.content === freshPrompt))
  const route = new URLSearchParams({ deviceId, taskId })
  await control.command('navigate', 'body', { value: '/runtime-tasks?' + route })
  await waitForWorkbenchDebugState(
    control,
    snapshot => {
      const task = snapshot.workbench?.currentRuntimeTask
      return task?.taskId === taskId && task.threadId === threadId && task.deviceId === deviceId
    },
    'The restored cloud task and original thread must be open',
    modelResponseTimeoutMs
  )
  const afterRestore = freshPrompt + '_AFTER_RESTORE'
  await sendChat(control, ACTIVE_WORKBENCH_SELECTOR, afterRestore)
  const continued = await verifyStandInDeviceTurn(
    remoteRpc,
    taskId,
    afterRestore,
    completion,
    'Restored cloud role task',
    modelResponseTimeoutMs
  )
  assert.equal(continued.threadId, threadId)
  const current = await remoteRpc('runtime.stand_in.conversation', {
    userId,
    roleId,
    resolveOnly: true,
  })
  assert.equal(current.conversationTaskId, next.conversationTaskId)
  const currentHistory = await remoteRpc('runtime.tasks.transcript', {
    taskId: next.conversationTaskId,
  })
  assert.ok(
    !currentHistory.messages.some(item => item.role === 'user' && item.content === afterRestore)
  )
  await control.command('navigate', 'body', { value: '/stand-in' })
}
