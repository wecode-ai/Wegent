import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readRuntimeTranscript } from '../../../../packages/chat-core/src/runtime-transcript-transport.ts'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { inputUserMessageTexts } from './desktop-server.mjs'
import { loadMobileLocalPayloadBuilders } from './mobile-local-payload-builders.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import {
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  fetchJson,
} from './shared.mjs'
import { withTimeout } from './wait.mjs'

const prompts = ['MOBILE_NOTIFICATION_FIRST_ACCOUNT', 'MOBILE_NOTIFICATION_SECOND_ACCOUNT']
const preferences = '/v1/wework-notifications/preferences'

// Only the model reply is scripted. Both desktop executors must publish their own live result.
export async function handleNotificationModel(req, res, url) {
  if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) return false
  const messages = inputUserMessageTexts(await readRequestBody(req))
  const prompt = prompts.find(value => messages.some(message => message.includes(value)))
  if (!prompt) return false
  const id = randomUUID()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(
    createSse([responseCreated(id), assistantMessage(prompt + '_DONE'), responseCompleted(id)])
  )
  return true
}

async function createNotification({ mobile, socket, request, deviceId, prompt, scope }) {
  const taskId = randomUUID()
  const result = Promise.withResolvers()
  const receive = envelope => {
    if (envelope.payload?.taskId === taskId && envelope.event === 'response.completed')
      result.resolve(envelope)
  }
  socket.on('runtime:event', receive)
  try {
    const created = await request('/runtime-work/create', 'POST', {
      schemaVersion: 2,
      deviceId,
      taskId,
      standaloneChatWorkspace: true,
      workspaceKind: 'chat',
      runtime: 'codex',
      message: prompt,
      modelId: CLOUD_PUBLIC_MODEL_NAME,
      modelType: 'public',
      modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
      modelSelection: {
        modelName: CLOUD_PUBLIC_MODEL_NAME,
        modelType: 'public',
        options: CLOUD_PUBLIC_MODEL_OPTIONS,
      },
    })
    assert.equal(created.accepted, true)
    assert.equal(created.taskId, taskId)
    const { event, payload } = await withTimeout(
      result.promise,
      MODEL_REQUEST_TIMEOUT_MS,
      prompt + ' completion'
    )
    assert.equal(payload.deviceId, deviceId)
    const reminder = mobile.liveTaskReminder(created, { name: event, payload })
    assert.equal(reminder?.kind, 'completed')
    assert.equal(reminder.deferred, undefined)
    assert.equal((await request(preferences)).tasks.system, true)
    const content = mobile.taskNotificationContent({ scope, deviceId, taskId }, reminder.kind)
    assert.deepEqual(content.data, { type: 'task', scope, deviceId, taskId })
    return { data: content.data, workspacePath: created.workspacePath, prompt }
  } finally {
    socket.off('runtime:event', receive)
  }
}

async function tap({ mobile, rpc, socket, scope, devices, request }, notification, own) {
  const target = mobile.taskNotificationTarget(notification.data)
  assert.ok(target)
  const reads = []
  const device = devices.onlineById.get(target.deviceId)
  const observe = (event, envelope) => {
    if (event === 'runtime:request')
      reads.push([envelope.method, envelope.device_id, envelope.params])
  }
  socket.onAnyOutgoing(observe)
  let opened
  try {
    const result = await mobile.openTaskNotification(target, {
      scope,
      deviceName: device?.name,
      active: () => socket.connected,
      readTask: (deviceId, taskId) =>
        mobile.notificationTask(
          taskId,
          device?.device_type === 'app',
          (method, params) => rpc(method, params, deviceId),
          async () => (await rpc('runtime.tasks.get', { taskId }, deviceId)).task
        ),
      async open({ address }) {
        opened = address
        const transcript = await readRuntimeTranscript(
          { ...address, limit: 5 },
          query => {
            reads.push('history')
            return request('/runtime-work/transcript', 'POST', query)
          },
          { readAhead: false }
        )
        const { messages } = mobile.projectMobileRuntimeTranscript(transcript)
        assert.equal(transcript.taskId, target.taskId)
        assert.ok(messages.some(row => row.role === 'user' && row.content === notification.prompt))
        assert.ok(
          messages.some(
            row => row.role === 'assistant' && row.content === notification.prompt + '_DONE'
          )
        )
      },
    })
    if (!own) {
      assert.equal(result, 'discard', 'A foreign notification must not wait for device discovery')
      assert.equal(opened, undefined)
      assert.deepEqual(reads, [])
      return
    }
    assert.equal(opened?.taskId, target.taskId)
    assert.equal(opened.deviceId, target.deviceId)
    assert.equal(opened.workspacePath, notification.workspacePath)
    assert.deepEqual(reads, [
      ['runtime.tasks.transcript', target.deviceId, { taskId: target.taskId, identityOnly: true }],
      'history',
    ])
  } finally {
    socket.offAnyOutgoing(observe)
  }
}

// Reconnect as each signed-in user. Only the notification data survives a session change.
export async function verifyMobileTaskNotifications(cloud, participantToken) {
  const mobile = await loadMobileLocalPayloadBuilders()
  const config = mobile.normalizeBackendUrl(cloud.backendUrl)
  const accounts = [cloud.authToken, participantToken]
  const notifications = []
  const users = []
  for (const index of [0, 1, 0, 1]) {
    const authToken = accounts[index]
    const request = (path, method = 'GET', body) =>
      fetchJson(config.apiBaseUrl + path, {
        method,
        headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
      })
    const user = await request('/users/me')
    assert.ok(Number.isSafeInteger(user.id) && user.id > 0)
    assert.notEqual(user.id, users[1 - index])
    users[index] ??= user.id
    assert.equal(user.id, users[index])
    const scope = mobile.notificationScope('backend', mobile.backendAccountScope(config, user.id))
    const devices = mobile.runtimeDeviceIndex(
      mobile.mobileCreatableDevices((await request('/devices')).items)
    )
    const apps = devices.onlineDevices.filter(device => device.device_type === 'app')
    assert.equal(apps.length, 1, 'Each account must have its own consenting desktop')
    const deviceId = apps[0].device_id
    await withCloudRuntimeRequest(
      { backendUrl: cloud.backendUrl, authToken },
      async (rpc, _, socket) => {
        const session = { mobile, rpc, socket, scope, devices, request }
        const previous = notifications[1 - index]
        if (previous) {
          assert.notEqual(previous.data.deviceId, deviceId)
          await tap(session, previous, false)
        }
        if (!notifications[index]) {
          await request(preferences, 'PUT', { category: 'tasks', channel: 'system', enabled: true })
          notifications[index] = await createNotification({
            mobile,
            socket,
            request,
            deviceId,
            prompt: prompts[index],
            scope,
          })
        }
        await tap(session, notifications[index], true)
      }
    )
  }
  console.log(
    '[desktop-e2e] Mobile notifications A/B/A/B: 4 own transcripts, 3 foreign taps with zero RPCs'
  )
}
