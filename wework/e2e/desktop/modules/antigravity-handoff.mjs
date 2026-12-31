import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  OPEN_CODE_MODEL_LABEL,
  OPEN_CODE_MODEL_PATH,
  registerOpenCodeProvider,
  writeOpenCodeText,
} from '../scenarios/acp-conversation.scenario.mjs'
import { deleteArchivedHandoff } from './handoff-archive.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { modelMessageText, readRequestBody } from './response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

const PROMPT = 'Continue the saved Antigravity conversation in OpenCode.'
const REPLY = 'OpenCode received the saved Antigravity history.'

export function managedProfileDir(executorHome, taskId) {
  const profile = createHash('sha256').update(taskId).digest('hex')
  return join(executorHome, 'runtime-work', 'antigravity-profiles', 'wework', profile)
}

export async function handleOpenCodeHandoff(request, response, url, sourceMarker) {
  if (request.method !== 'POST' || url.pathname !== OPEN_CODE_MODEL_PATH) return false
  const body = await readRequestBody(request)
  assert.equal(body.model, 'e2e')
  assert.equal(body.stream, true)
  const title = body.messages.some(
    message =>
      message.role === 'system' && modelMessageText(message).includes('You are a title generator.')
  )
  if (!title) {
    const text = modelMessageText(body.messages.findLast(message => message.role === 'user'))
    assert.ok(text.includes(PROMPT))
    assert.ok(text.includes('<wework_portable_handoff from="acp"'))
    assert.ok(
      sourceMarker && text.includes(sourceMarker),
      'OpenCode must receive the saved local turn'
    )
  }
  writeOpenCodeText(response, 'handoff', title ? 'Conversation history' : REPLY)
  return true
}

async function switchToOpenCode(control, deviceId, taskId) {
  const { id } = await registerOpenCodeProvider(control)
  assert.ok(id)
  await control.command('openWeworkScheme', 'body', {
    value: `wework://tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}`,
  })
  await waitForWorkbenchDebugState(
    control,
    state =>
      state.pane?.currentRuntimeTask?.taskId === taskId && state.pane.transcript?.loading === false,
    'The saved Antigravity conversation did not reopen'
  )
  const trigger = testId('model-selector-button')
  const tool = testId('workbench-conversation-tool-acp:' + id)
  await control.command('clickWhenEnabled', trigger)
  await control.command('clickWhenEnabled', tool)
  await control.command('waitFor', tool + '[aria-pressed="true"]', { visible: true })
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('waitFor', `${trigger}[data-model-provider-id="${id}"]`, {
    text: OPEN_CODE_MODEL_LABEL,
  })
  await control.command('waitFor', testId('pending-handoff-banner'), { visible: true })
  return id
}

export async function verifyManagedHandoffArchive({
  control,
  deviceId,
  executorHome,
  managedTasks,
  rpc,
  sendTask,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const { local, cloud } = managedTasks
  const { taskId } = local
  assert.notEqual(taskId, cloud.taskId)
  const profile = managedProfileDir(executorHome, taskId)
  const config = join(profile, 'config', 'config.json')
  const siblingConfig = join(managedProfileDir(executorHome, cloud.taskId), 'config', 'config.json')
  const original = await readFile(config)
  const sibling = await readFile(siblingConfig)
  const providerId = await switchToOpenCode(control, deviceId, taskId)
  await sendTask(PROMPT)
  await control.command('waitFor', testId('message-assistant'), {
    text: REPLY,
    timeoutMs: modelResponseTimeoutMs,
  })
  await waitForWorkbenchDebugState(
    control,
    state =>
      state.pane?.currentRuntimeTask?.taskId === taskId &&
      state.pane.status?.canSendQueuedMessage === true,
    'The OpenCode turn did not settle in the original conversation'
  )
  const { segments } = await rpc('runtime.tasks.handoff.segments', { taskId })
  const [source, active] = segments
  const handle = readPersistedRuntimeWorkTask(executorHome, taskId).runtime_handle
  assert.equal(segments.length, 2)
  assert.equal(source.runtime, 'acp')
  assert.equal(source.providerInstanceId, 'antigravity')
  assert.equal(source.providerRevision, 'antigravity-wework-v1')
  assert.equal(source.nativeSessionId, local.session)
  assert.equal(active.executionState, 'completed')
  assert.equal(active.runtime, 'acp')
  assert.equal(active.providerInstanceId, providerId)
  assert.ok(active.providerRevision)
  assert.ok(active.nativeSessionId)
  assert.notEqual(active.nativeSessionId, local.session)
  assert.equal(handle.providerInstanceId, providerId)
  assert.equal(handle.executorSession.sessionId, active.nativeSessionId)
  assert.equal(handle.providerRevision, active.providerRevision)
  assert.notEqual(handle.providerRevision, source.providerRevision)

  assert.equal((await rpc('runtime.tasks.archive', { taskId })).accepted, true)
  assert.equal(readPersistedRuntimeWorkTask(executorHome, taskId).archived, true)
  assert.ok(original.equals(await readFile(config)), 'Archiving must preserve the old profile')
  assert.equal((await rpc('runtime.archived_conversations.unarchive', { taskId })).accepted, true)
  const restored = readPersistedRuntimeWorkTask(executorHome, taskId)
  assert.equal(restored.archived, false)
  assert.equal(restored.runtime_handle.providerInstanceId, providerId)
  assert.equal(restored.runtime_handle.executorSession.sessionId, active.nativeSessionId)
  assert.equal((await rpc('runtime.tasks.archive', { taskId })).accepted, true)
  assert.ok(original.equals(await readFile(config)), 'Restoring must preserve the old profile')
  await deleteArchivedHandoff(control, rpc, taskId, uiTimeoutMs)
  await assert.rejects(lstat(profile), { code: 'ENOENT' })
  assert.ok(sibling.equals(await readFile(siblingConfig)), 'Deletion changed the other profile')
  assert.equal(
    readPersistedRuntimeWorkTask(executorHome, cloud.taskId).runtime_handle.executorSession
      .sessionId,
    cloud.session
  )
}
