import assert from 'node:assert/strict'
import { waitForValue } from '../modules/collaboration-cloud-story-checks.mjs'

export async function verifyPrivate({ rpc, userId, model, marker, kind, begin, results }) {
  const profile = await rpc('runtime.stand_in.personal.get', { userId })
  await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...profile,
      primary: { prompt: '', preferences: '', ...profile.primary, enabled: true, connections: [] },
    },
  })
  const options = {
    modelId: model.local_model_id,
    modelType: 'runtime',
    modelOptions: { runnerModelProvider: model.provider },
  }
  async function finished(stage, taskId) {
    await waitForValue(
      async () =>
        results[stage] && (await rpc('runtime.tasks.get', { taskId })).task?.status === 'done',
      Boolean,
      'private knowledge renewal and completion: ' + stage,
      45000
    )
  }
  async function open(stage) {
    begin(stage)
    const address = await rpc('runtime.stand_in.conversation', {
      userId,
      message: marker + ' ' + stage,
      options,
    })
    assert.ok(address.taskId)
    await finished(stage, address.taskId)
    return address.taskId
  }
  const first = await open('private-first')
  assert.equal(first, 'stand-in-chat-' + userId + '-primary')
  const archived = await rpc('runtime.tasks.archive', { taskId: first })
  assert.equal(archived.accepted, true)
  const taskId = await open('private-reopened')
  assert.ok(taskId.startsWith(first + '-session-'))
  const stage = 'private-followup'
  begin(stage, taskId)
  const message = marker + ' ' + stage
  const origin = {
    type: 'stand_in_identity',
    userId,
    standInId: null,
    runtimeTaskId: taskId,
    conversationIdentityTaskId: first,
  }
  const sent = await rpc('runtime.tasks.send', {
    ...(kind === 'remote' ? { task_id: taskId } : { address: { task_id: taskId } }),
    message,
    clientUserMessageId: crypto.randomUUID(),
    executionRequest: {
      user_id: userId,
      task_id: taskId,
      prompt: message,
      origin,
      bot: [{ shell_type: 'Codex', name: 'Life' }],
      model_config: { model_id: model.local_model_id, model_provider: model.provider },
    },
  })
  assert.ok(sent.accepted)
  assert.equal(sent.taskId, taskId)
  await finished(stage, taskId)
}
