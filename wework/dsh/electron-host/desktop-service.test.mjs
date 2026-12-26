import assert from 'node:assert/strict'
import test from 'node:test'
import { ElectronHostError } from './electron-host-client.js'
import { createWeworkDesktopService } from './desktop-service.js'

test('cancellation during navigation consumes the private ticket without posting', async () => {
  const abort = new AbortController()
  let sent = false
  const { service } = createWeworkDesktopService({
    async invoke(_capability, params) {
      if (params.phase === 'prepare') {
        abort.abort()
        return { ticket: 'once' }
      }
      sent = params.phase === 'send'
      return { notSent: !sent }
    },
  })
  const response = await service.browser.projectPost({}, abort.signal)
  assert.equal(response.notSent, true)
  assert.equal(sent, false)
})

test('maps the typed desktop service to narrow Electron capabilities', async () => {
  const invocations = []
  const client = {
    describe: () => ({
      protocolVersion: 1,
      capabilities: ['window.getState', 'rendererHealth.getState'],
    }),
    invoke: async (capability, params) => {
      invocations.push({ capability, params })
      return { capability }
    },
  }
  const generation = createWeworkDesktopService(client)

  assert.deepEqual(await generation.service.window.getState(), {
    capability: 'window.getState',
  })
  assert.deepEqual(await generation.service.rendererHealth.getState(), {
    capability: 'rendererHealth.getState',
  })
  await generation.service.shell.openExternal('https://example.com')
  await generation.service.preferences.update({ appearanceMode: 'dark' })
  await generation.service.deviceDiagnostics.microphone()
  await generation.service.deviceDiagnostics.microphone({ inputDeviceKind: 'external' })
  await generation.service.weworkSync.accountScope({ apiBaseUrl: 'https://cloud.example.com/api' })
  await generation.service.weworkSync.createPersonalTask({ createParams: { taskId: 'task-a' } })
  await generation.service.weworkSync.request({
    apiBaseUrl: 'https://cloud.example.com/api',
    accountScope: 'example-scope',
    path: '/wework-transcripts',
    method: 'GET',
  })
  assert.deepEqual(invocations, [
    { capability: 'window.getState', params: {} },
    { capability: 'rendererHealth.getState', params: {} },
    {
      capability: 'shell.openExternal',
      params: { url: 'https://example.com' },
    },
    {
      capability: 'preferences.update',
      params: { patch: { appearanceMode: 'dark' } },
    },
    { capability: 'deviceDiagnostics.microphone', params: {} },
    { capability: 'deviceDiagnostics.microphone', params: { inputDeviceKind: 'external' } },
    {
      capability: 'weworkSync.accountScope',
      params: { apiBaseUrl: 'https://cloud.example.com/api' },
    },
    {
      capability: 'weworkSync.createPersonalTask',
      params: { createParams: { taskId: 'task-a' } },
    },
    {
      capability: 'weworkSync.request',
      params: {
        apiBaseUrl: 'https://cloud.example.com/api',
        accountScope: 'example-scope',
        path: '/wework-transcripts',
        method: 'GET',
      },
    },
  ])
})

test('rejects references retained after the owning DSH generation is disposed', async () => {
  const generation = createWeworkDesktopService({
    describe: () => ({ protocolVersion: 1, capabilities: [] }),
    invoke: async () => null,
  })
  const retainedWindow = generation.service.window

  generation.dispose()

  await assert.rejects(
    () => generation.service.deviceDiagnostics.microphone(),
    error => error.code === 'service_disposed'
  )
  await assert.rejects(
    () => retainedWindow.getState(),
    error => error instanceof ElectronHostError && error.code === 'service_disposed'
  )
  await assert.rejects(
    () => generation.service.describe(),
    error => error instanceof ElectronHostError && error.code === 'service_disposed'
  )
})
