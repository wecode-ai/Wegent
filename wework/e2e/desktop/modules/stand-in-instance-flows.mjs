import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import {
  closeStandInSettingsAfterBinding,
  openStandInSettings,
} from './stand-in-profile-navigation.mjs'
import { fetchJson } from './shared.mjs'
import { until } from './plugin-regression-fixture.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

export function readStandInBinding(control, timeoutMs) {
  return requestExecutor(control, 'runtime.stand_in.binding', { operation: 'get' }, timeoutMs)
}

export async function finishStandInOnboarding(control) {
  if (!Number(await control.command('getElementCount', testId('stand-in-onboarding')))) return
  await control.command('clickWhenEnabled', testId('stand-in-onboarding-complete'))
  await control.command('waitFor', testId('stand-in-onboarding'), { visible: false })
}

export async function stopBoundStandIn(control, timeoutMs, capture) {
  await control.command('navigate', 'body', { value: '/cloud-work' })
  if (capture) {
    await control.command('waitFor', testId('stand-in-instance-stop'), { timeoutMs })
    await capture('device-flow-01-active.png')
    await control.command('clickWhenEnabled', testId('cloud-work-filter-offline'), { timeoutMs })
    await control.command('waitFor', testId('stand-in-instance-stop'), { timeoutMs })
  }
  await control.command('clickWhenEnabled', testId('stand-in-instance-stop'), { timeoutMs })
  if (capture) {
    await control.command('waitFor', testId('stand-in-instance-stop-confirm'), { timeoutMs })
    await capture('device-flow-02-stop-confirmation.png')
  }
  await control.command('clickWhenEnabled', testId('stand-in-instance-stop-confirm'))
  await control.command('waitFor', testId('stand-in-device-stopped'), { timeoutMs })
  await capture?.('device-flow-03-stopped.png')
  await control.command('navigate', 'body', { value: '/stand-in' })
  await control.command('waitFor', testId('stand-in-instance-stopped'), { timeoutMs })
}

export async function bindStoppedStandIn(control, userId, deviceId, timeoutMs, cloud, capture) {
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('clickWhenEnabled', testId('stand-in-instance-resume'), { timeoutMs })
  await control.command('select', testId('stand-in-instance-recovery-device'), {
    value: deviceId,
    timeoutMs,
  })
  await capture?.('device-flow-04-choose-restore-device.png')
  return confirmStandInDevice(control, userId, deviceId, timeoutMs, cloud, capture)
}

export async function bindStandInDevice(control, userId, deviceId, timeoutMs, cloud) {
  await control.command('navigate', 'body', { value: '/cloud-work' })
  return confirmStandInDevice(control, userId, deviceId, timeoutMs, cloud)
}

async function confirmStandInDevice(control, userId, deviceId, timeoutMs, cloud, capture) {
  const choice = `${testId('stand-in-device-controls')} ${testId(`stand-in-instance-bind-${userId}-${deviceId}`)}`
  await control.command('clickWhenEnabled', choice, { timeoutMs })
  await control.command('waitFor', testId(`stand-in-device-active-${deviceId}`), { timeoutMs })
  await assertStandInAccountDevice(userId, deviceId, timeoutMs, cloud)
  await capture?.('device-flow-05-restored.png')
  await control.command('navigate', 'body', { value: '/stand-in' })
  await control.command('waitFor', testId('stand-in-overview'), { timeoutMs })
  assert.equal(await control.command('getElementCount', testId('stand-in-workspace-location')), '0')
}

export async function assertStandInAccountDevice(userId, deviceId, timeoutMs, cloud) {
  const request = (path, signal = AbortSignal.timeout(timeoutMs)) =>
    fetchJson(`${cloud.backendUrl}/api${path}`, {
      headers: { Authorization: `Bearer ${cloud.authToken}` },
      signal,
    })
  const user = await request('/users/me')
  assert.equal(user.id, userId, 'The fixture session must own the selected assistant')
  const message = `The account primary assistant must select execution device ${deviceId}`
  const deadline = performance.now() + timeoutMs
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    await until(
      () => request('/v1/personal-assistant', signal),
      ({ assistant }) =>
        performance.now() < deadline &&
        assistant?.definitions?.find(entry => entry.roleId === '@primary')?.bot?.spec
          ?.execution_policy?.environment_id === deviceId,
      message,
      timeoutMs
    )
  } catch (cause) {
    if (signal.aborted || performance.now() >= deadline) throw new Error(message, { cause })
    throw cause
  }
}

export async function chooseStandInExecutionDevice(control, deviceId, timeoutMs, waitForSaved) {
  await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
  await openStandInSettings(control)
  const select = testId('personal-assistant-execution-device')
  if ((await control.command('getElementCount', select)) === '0')
    await control.command('clickWhenEnabled', testId('stand-in-primary-execution-toggle'))
  await control.command('clickWhenEnabled', select, { timeoutMs })
  await control.command(
    'clickWhenEnabled',
    `[role="listbox"] [role="option"][data-value=${JSON.stringify(deviceId)}]`,
    { timeoutMs }
  )
  if (waitForSaved) await waitForSaved()
  await closeStandInSettingsAfterBinding(control, timeoutMs)
}

export async function verifyStandInDeviceTurn(
  request,
  taskId,
  prompt,
  completion,
  owner,
  timeoutMs
) {
  const transcript = await until(
    () => request('runtime.tasks.transcript', { taskId, limit: 20, refresh: true }),
    value => {
      const user = value.messages?.find(
        message => message.role === 'user' && message.content === prompt
      )
      return Boolean(
        user?.turnId &&
        value.messages.some(
          message =>
            message.role === 'assistant' &&
            message.content?.includes(completion) &&
            message.turnId === user.turnId
        )
      )
    },
    `${owner} must persist the new request and response in the same turn: ${prompt}`,
    timeoutMs
  )
  const finished = await until(
    () => request('runtime.tasks.get', { taskId }),
    result => result.task?.status === 'done' && result.task.running === false,
    `${owner} must finish the new turn: ${prompt}`,
    timeoutMs
  )
  assert.equal(finished.success, true, finished.error)
  assert.ok(transcript.threadId, `${owner} transcript must expose a native thread`)
  assert.equal(finished.task.threadId, transcript.threadId)
  const turnId = transcript.messages.find(
    message => message.role === 'user' && message.content === prompt
  ).turnId
  return { turnId, threadId: transcript.threadId }
}
