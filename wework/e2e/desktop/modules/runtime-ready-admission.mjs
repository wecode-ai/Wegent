import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import { waitForRequestCount } from './runtime-queue-controls.mjs'
import { waitForValue } from './wait.mjs'

export const ADMISSION_PROMPTS = {
  source: 'ADMISSION_SOURCE_DESKTOP_E2E',
  follow: 'ADMISSION_FOLLOW_DESKTOP_E2E',
  independent: 'ADMISSION_INDEPENDENT_DESKTOP_E2E',
  earlier: 'ADMISSION_EARLIER_DESKTOP_E2E',
  later: 'ADMISSION_LATER_DESKTOP_E2E',
}

export async function verifyReadyAdmission({
  control,
  workspacePath,
  uiTimeoutMs,
  requests,
  releases,
}) {
  const origin = await control.command('getLocationOrigin', 'body')
  const rpc = (method, params = {}) =>
    requestExecutor(control, method, params, uiTimeoutMs, { origin })
  const { models } = await rpc('runtime.runner.catalog')
  const model = models.find(item => item.runtime === 'codex' && item.is_default)
  assert.ok(model, 'Ready admission needs the default Codex route')
  const personal = async () => (await rpc('runtime.capacity.get')).categories.personal
  const prompts = ADMISSION_PROMPTS
  const offset = requests.length
  const expected = []
  const started = async key => {
    expected.push(prompts[key])
    await waitForRequestCount(requests, offset + expected.length, uiTimeoutMs, prompts[key])
    assert.deepEqual(
      requests.slice(offset),
      expected,
      'Only runnable turns should start in FIFO order'
    )
  }
  const tasks = []
  const submit = async key => {
    const follow = key === 'follow'
    const taskId = 'ready-admission-' + (follow ? 'source' : key)
    const prompt = prompts[key]
    const result = await rpc(follow ? 'runtime.tasks.send' : 'runtime.tasks.create', {
      taskId,
      message: prompt,
      ...(follow
        ? { queueIfBusy: true, clientUserMessageId: taskId + '-follow' }
        : { title: prompt, runtime: 'codex', workspacePath }),
      executionRequest: {
        task_id: taskId,
        subtask_id: taskId + '-' + key,
        user_id: 9001,
        prompt,
        new_session: !follow,
        bot: [{ shell_type: 'Codex', name: 'Ready admission' }],
        model_config: {
          model_id: model.local_model_id,
          model_provider: model.provider,
          runtime_config: { codex: { use_user_config: true, configured: true } },
        },
      },
    })
    assert.equal(result.accepted, true, prompt)
    if (!follow) tasks.push(taskId)
    return result
  }

  try {
    assert.equal((await personal()).limit, 2)
    await submit('source')
    await started('source')
    await submit('follow')
    await waitForValue(
      personal,
      state => state.active === 1 && state.queued === 1,
      'Follow-up was not queued behind the active session',
      uiTimeoutMs
    )
    // Check the admission receipt: a later asynchronous drain could mask an incorrect reservation.
    assert.equal((await submit('independent')).status, 'running')
    await started('independent')
    for (const key of ['earlier', 'later']) {
      assert.equal((await submit(key)).status, 'queued')
    }
    for (const [release, next] of [
      ['independent', 'earlier'],
      ['earlier', 'later'],
      ['source', 'follow'],
    ]) {
      releases.get(prompts[release])()
      await started(next)
    }
    releases.get(prompts.later)()
    releases.get(prompts.follow)()
    await waitForValue(
      personal,
      state => state.active === 0 && state.queued === 0,
      'Admission tasks did not drain',
      uiTimeoutMs
    )
    assert.deepEqual(requests.slice(offset), expected)
  } finally {
    for (const prompt of Object.values(prompts)) releases.get(prompt)()
    for (const taskId of tasks) await rpc('runtime.tasks.cancel', { taskId })
  }
}
