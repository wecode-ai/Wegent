import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createEnrolledPersonalTask,
  createTranscriptTarget,
  exportExecutorTranscript,
  readExecutorTurn,
  respondToPersonalApproval,
  sendWithPersonalAccount,
} from './index.js'

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')

test('routes a personal creation through account admission without retrying ambiguous failures', async () => {
  const params = { taskId: 'new-conversation' }
  const attempts = []
  const normal = async () => attempts.push('normal')
  const create = (method, body, reason) =>
    createEnrolledPersonalTask(
      method,
      body,
      {
        async createPersonalTask(input) {
          attempts.push(input)
          if (reason) throw Object.assign(new Error(reason), { code: reason })
          return { accepted: true }
        },
      },
      normal
    )
  assert.deepEqual(await create('runtime.tasks.create', params), { accepted: true })
  assert.deepEqual(attempts, [{ createParams: params }])
  await assert.rejects(create('runtime.tasks.create', params, 'executor_disconnected'))
  assert.deepEqual(attempts, [{ createParams: params }, { createParams: params }])
  await create('runtime.tasks.create', params, 'sync_account_unavailable')
  await create('runtime.tasks.create', params, 'invalid_sync_admission')
  await create('runtime.tasks.create', { ...params, origin: { type: 'issue_dispatch' } })
  assert.deepEqual(attempts.slice(2), [
    { createParams: params },
    'normal',
    { createParams: params },
    'normal',
    'normal',
  ])
})

test('keeps native approvals local when account binding is unavailable and never repeats a sent decision', async () => {
  const response = { requestId: 'pending', interactionScope: 'first', answers: {} }
  const params = {
    address: { taskId: 'task-1', runtime: 'acp' },
    requestUserInputResponse: response,
  }
  const offline = Object.assign(new Error('Offline'), { code: 'sync_account_unavailable' })
  const unknown = Object.assign(new Error('Connection lost'), { code: 'executor_disconnected' })
  const successes = { accepted: true }
  let normalSends = 0
  const normal = async () => {
    normalSends++
    return successes
  }
  const host = error => ({
    async respondToPersonalApproval(input) {
      assert.deepEqual(input, { taskId: 'task-1', requestUserInputResponse: response })
      if (error) throw error
      return successes
    },
  })
  assert.equal(await respondToPersonalApproval(params, host(), normal), successes)
  await assert.rejects(respondToPersonalApproval(params, host(unknown), normal), unknown)
  assert.equal(normalSends, 0)
  assert.equal(await respondToPersonalApproval(params, host(offline), normal), successes)
  const asyncParams = { ...params, requestUserInputResponse: { ...response, delivery: 'async' } }
  assert.equal(await respondToPersonalApproval(asyncParams, host(unknown), normal), successes)
  assert.equal(normalSends, 2)
})

test('routes a local continuation once and uses ordinary send only after pre-admission rejection', async () => {
  const params = {
    taskId: 'task-1',
    address: { taskId: 'task-1', runtimeHandle: { runtime: 'acp' } },
    executionRequest: { task_id: 'task-1', subtask_id: 'native-turn' },
    message: 'Continue',
  }
  const sent = []
  const execute = async () => {
    sent.push('local')
    return { accepted: true }
  }
  let failure
  const cloudSync = {
    async sendPersonalMessage(input) {
      sent.push(input)
      if (failure) throw Object.assign(new Error(failure), { code: failure })
      return { accepted: true }
    },
  }
  assert.deepEqual(await sendWithPersonalAccount(params, cloudSync, execute), { accepted: true })
  assert.deepEqual(sent, [{ sendParams: params }])
  failure = 'executor_disconnected'
  await assert.rejects(sendWithPersonalAccount(params, cloudSync, execute), /executor_disconnected/)
  assert.deepEqual(sent, [{ sendParams: params }, { sendParams: params }])
  failure = 'invalid_sync_continuation'
  await sendWithPersonalAccount(params, cloudSync, execute)
  await sendWithPersonalAccount({ ...params, cloudProjectId: 'project' }, cloudSync, execute)
  assert.deepEqual(sent.slice(2), [{ sendParams: params }, 'local', 'local'])

  failure = undefined
  const codex = { ...params, address: { taskId: 'task-1', runtime: 'codex' } }
  assert.deepEqual(await sendWithPersonalAccount(codex, cloudSync, execute), { accepted: true })
  assert.deepEqual(sent.at(-1), { sendParams: codex })
})

test('exports a native segment with a separate structured summary', async () => {
  const client = {
    async request(method, params, timeoutMs) {
      if (method === 'runtime.tasks.transcript') {
        assert.equal(timeoutMs, undefined)
        assert.deepEqual(params, { taskId: 'task-1', limit: 100 })
        return {
          turns: [
            {
              id: 'turn-5',
              status: 'done',
              items: [
                {
                  id: 'user-item',
                  type: 'user_message',
                  message: { id: 'user-1', content: 'Continue' },
                },
                { id: 'reasoning', type: 'reasoning', summary: ['Checked'] },
                { id: 'assistant', type: 'assistant_text', content: 'Done' },
              ],
            },
          ],
        }
      }
      assert.equal(method, 'runtime.tasks.transcript.export')
      assert.equal(timeoutMs, 10 * 60 * 1000)
      assert.deepEqual(params, {
        transcriptId: 'transcript-1',
        taskId: 'task-1',
        baseSequence: 4,
        sequence: 5,
        snapshot: false,
        encryptionKey: TEST_ENCRYPTION_KEY,
      })
      return {
        path: '/tmp/segment.tgz.aes256gcm',
        sha256: 'a'.repeat(64),
        sizeBytes: 100,
        format: 'codex-delta.v1.tgz.aes256gcm',
        rolloutEnd: 2048,
      }
    },
  }
  const result = await exportExecutorTranscript(
    client,
    {
      transcriptId: 'transcript-1',
      taskId: 'task-1',
      executorTurnId: 'turn-5',
    },
    {
      baseSequence: 4,
      sequence: 5,
      snapshot: false,
      encryptionKey: TEST_ENCRYPTION_KEY,
    }
  )
  assert.equal(result.path, '/tmp/segment.tgz.aes256gcm')
  assert.deepEqual(result.summary, {
    userMessages: [{ id: 'user-1', text: 'Continue' }],
    assistantMessage: 'Done',
    reasoning: 'Checked',
    completion: { kind: 'completed' },
  })
})

test('routes restore and acknowledgement through native transcript RPCs', async () => {
  const requests = []
  const client = {
    async request(method, params) {
      requests.push({ method, params })
      return { available: true, importedThrough: params.sequence ?? 2 }
    },
  }
  const target = createTranscriptTarget(client)
  const transcript = { transcriptId: 'shared', taskId: 'local-task' }
  const segments = [
    {
      path: '/tmp/1.tgz.aes256gcm',
      sha256: 'b'.repeat(64),
      sequence: 1,
      format: 'codex-snapshot.v1.tgz.aes256gcm',
    },
  ]
  await target.status(transcript)
  await target.restore(transcript, segments, { encryptionKey: TEST_ENCRYPTION_KEY })
  await target.acknowledge({
    ...transcript,
    cloudSequence: 2,
    rolloutEnd: 4096,
    parentTranscriptId: 'main',
  })
  assert.deepEqual(requests, [
    {
      method: 'runtime.tasks.transcript.sync_status',
      params: { transcriptId: 'shared', taskId: 'local-task' },
    },
    {
      method: 'runtime.tasks.transcript.restore',
      params: {
        transcriptId: 'shared',
        taskId: 'local-task',
        segments,
        encryptionKey: TEST_ENCRYPTION_KEY,
      },
    },
    {
      method: 'runtime.tasks.transcript.acknowledge',
      params: {
        transcriptId: 'shared',
        taskId: 'local-task',
        sequence: 2,
        rolloutEnd: 4096,
        parentTranscriptId: 'main',
      },
    },
  ])
})

test('distinguishes a deleted task from a missing turn in an existing task', async () => {
  await assert.rejects(
    readExecutorTurn(
      {
        async request() {
          return { taskId: 'deleted-task', runtime: 'runtime', workspacePath: '', turns: [] }
        },
      },
      { taskId: 'deleted-task', executorTurnId: 'turn-1' }
    ),
    error => error.code === 'transcript_task_missing'
  )

  await assert.rejects(
    readExecutorTurn(
      {
        async request() {
          return { taskId: 'active-task', runtime: 'Codex', workspacePath: '/workspace', turns: [] }
        },
      },
      { taskId: 'active-task', executorTurnId: 'turn-1' }
    ),
    error => error.code === 'transcript_turn_missing'
  )
})
