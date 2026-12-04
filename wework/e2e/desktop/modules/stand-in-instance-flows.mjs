import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import {
  closeStandInSettingsAfterBinding,
  openStandInManualCreate,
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

export async function stopBoundStandIn(control, _timeoutMs) {
  if ((await control.command('getElementCount', testId('stand-in-instance-stop'))) === '0') {
    if (Number(await control.command('getElementCount', testId('stand-in-close'))) > 0)
      await control.command('clickWhenEnabled', testId('stand-in-close'))
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
    await openStandInSettings(control)
  }
  await control.command('clickWhenEnabled', testId('stand-in-instance-stop'))
  await control.command('clickWhenEnabled', testId('stand-in-instance-stop-confirm'))
  await control.command('waitFor', testId('stand-in-instance-stopped'))
}

export async function bindStoppedStandIn(control, userId, deviceId, timeoutMs, cloud) {
  await control.command('clickWhenEnabled', testId(`stand-in-instance-bind-${userId}-${deviceId}`))
  await control.command('waitFor', testId('stand-in-overview'), { timeoutMs })
  await assertStandInAccountDevice(userId, deviceId, timeoutMs, cloud)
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

export async function createStandInRole(
  control,
  {
    name,
    deviceId,
    readProfile,
    findRole = (profile, name) => profile.roles.find(role => role.name === name),
  }
) {
  await openStandInManualCreate(control)
  assert.equal(
    await control.command('getElementCount', testId('stand-in-device')),
    '0',
    'Role creation must not expose a primary binding switch'
  )
  await control.command('waitFor', testId('stand-in-role-device'))
  if (deviceId) await control.command('select', testId('stand-in-role-device'), { value: deviceId })
  await control.command('fill', testId('stand-in-role-name'), { value: name })
  await control.command('clickWhenEnabled', testId('stand-in-save'))
  await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false })
  const profile = await readProfile()
  const role = findRole(profile, name)
  assert.ok(role, `The owning Executor must persist the role ${name}`)
  return { profile, role }
}

export async function sendStandInChat(
  control,
  selector,
  message,
  uiTimeoutMs,
  composer = `${selector} [data-testid="chat-message-input"]`
) {
  await control.command('waitFor', composer, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('fill', composer, { value: message })
  // Model selection can still disable submission while the composer is mounted.
  await control.command('clickWhenEnabled', `${selector} [data-testid="send-message-button"]`, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
}

/** Drive the same role conversation through the Executor that owns it. */
export function createStandInRoleConversation({
  control,
  request,
  userId,
  roleId,
  owner,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const selector = testId('stand-in-conversation')
  const taskId = `stand-in-chat-${userId}-role-${roleId}`
  const open = () => control.command('clickWhenEnabled', testId(`stand-in-overview-role-${roleId}`))
  const waitForReply = (completion, timeoutMs) =>
    control.command('waitFor', selector, { text: completion, timeoutMs })
  const send = prompt => sendStandInChat(control, selector, prompt, uiTimeoutMs)
  const verifyTurn = (prompt, completion) =>
    verifyStandInDeviceTurn(request, taskId, prompt, completion, owner, modelResponseTimeoutMs)
  const openConversation = async () => {
    await open()
    await control.command('waitFor', selector)
  }
  const sendAndVerify = async (prompt, completion) => {
    await send(prompt)
    await waitForReply(completion, modelResponseTimeoutMs)
    return verifyTurn(prompt, completion)
  }

  return {
    selector,
    taskId,
    send,
    verifyTurn,
    async openAndSend(prompt) {
      await openConversation()
      await send(prompt)
    },
    async firstTurn(prompt, completion) {
      await openConversation()
      return sendAndVerify(prompt, completion)
    },
    async followUp(previousCompletion, prompt, completion) {
      await openConversation()
      await waitForReply(previousCompletion)
      return sendAndVerify(prompt, completion)
    },
  }
}
