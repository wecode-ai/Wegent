// @vitest-environment node

import { createCloudRuntimeIpcClient as createSharedCloudRuntimeIpcClient } from '@wegent/chat-core'
import {
  armRuntimeTransportGate,
  readRuntimeTransportGate,
  releaseRuntimeTransportGate,
  resetRuntimeTransportGates,
} from '@/e2e/runtime-transport-gates'
import { describe, expect, it, vi } from 'vitest'
import { createCloudRuntimeIpcClient, RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS } from './runtimeIpc'

vi.mock('@wegent/chat-core', () => ({
  createCloudRuntimeIpcClient: vi.fn(() => ({ request: vi.fn(), dispose: vi.fn() })),
  RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS: 15_000,
}))

describe('desktop runtime IPC adapter', () => {
  it('uses the shared client with the desktop socket configuration and token', () => {
    let token: string | null = 'desktop-token'
    const client = createCloudRuntimeIpcClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => token,
    })
    const shared = vi.mocked(createSharedCloudRuntimeIpcClient)
    const options = shared.mock.calls[0][0]
    expect(options.socketBaseUrl).toBe('https://cloud.example.com')
    expect(options.socketPath).toBe('/socket.io')
    expect(options.getToken()).toBe('desktop-token')
    token = 'refreshed'
    expect(options.getToken()).toBe('refreshed')
    token = null
    expect(options.getToken()).toBeNull()
    expect(client).toBe(shared.mock.results[0].value)
    expect(RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS).toBe(15_000)
  })

  it('holds the cloud MCP initialize response until the E2E gate releases it', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    try {
      const result = { protocolVersion: '2026-01-26' }
      const request = vi.fn().mockResolvedValue(result)
      const dispose = vi.fn()
      vi.mocked(createSharedCloudRuntimeIpcClient).mockReturnValueOnce({ request, dispose })
      const client = createCloudRuntimeIpcClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'desktop-token',
      })
      const method = 'runtime.mcp_apps.request'
      const params = { method: 'initialize', callId: 'call-1', sessionId: 'session-1' }
      armRuntimeTransportGate({
        id: 'initialize',
        kind: 'response',
        name: method,
        where: [{ path: 'params.method', equals: 'initialize' }],
      })

      const delivered = vi.fn()
      const pending = client.request(method, params, 'cloud-device', 500).then(delivered)
      await vi.waitFor(() => {
        expect(request).toHaveBeenCalledWith(method, params, 'cloud-device', 500)
        expect(readRuntimeTransportGate('initialize')?.value).toEqual({
          params,
          result,
          deviceId: 'cloud-device',
        })
      })
      expect(delivered).not.toHaveBeenCalled()
      releaseRuntimeTransportGate('initialize')
      await pending
      expect(delivered).toHaveBeenCalledWith(result)
    } finally {
      resetRuntimeTransportGates()
      vi.unstubAllEnvs()
    }
  })

  it('rejects an armed request before Socket dispatch and forwards the retry', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    try {
      const request = vi.fn().mockResolvedValue({ accepted: true })
      vi.mocked(createSharedCloudRuntimeIpcClient).mockReturnValueOnce({
        request,
        dispose: vi.fn(),
      })
      const client = createCloudRuntimeIpcClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'desktop-token',
      })
      const method = 'runtime.tasks.send'
      const params = { taskId: 'task-1' }
      armRuntimeTransportGate({
        id: 'send-failure',
        kind: 'request',
        name: method,
        rejectRequest: 'intentional transport failure',
      })
      await expect(client.request(method, params, 'cloud-device')).rejects.toThrow(
        'intentional transport failure'
      )
      expect(request).not.toHaveBeenCalled()
      expect(readRuntimeTransportGate('send-failure')?.dropped).toBe(true)
      await expect(client.request(method, params, 'cloud-device')).resolves.toEqual({
        accepted: true,
      })
      expect(request).toHaveBeenCalledOnce()
    } finally {
      resetRuntimeTransportGates()
      vi.unstubAllEnvs()
    }
  })

  it('loses an acknowledgement only after the Socket operation succeeds', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    try {
      const result = { accepted: true, taskId: 'task-1' }
      const request = vi.fn().mockResolvedValue(result)
      vi.mocked(createSharedCloudRuntimeIpcClient).mockReturnValueOnce({
        request,
        subscribe: vi.fn(),
        reconnect: vi.fn(),
        dispose: vi.fn(),
      })
      const client = createCloudRuntimeIpcClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'desktop-token',
      })
      const method = 'runtime.tasks.send'
      const params = { taskId: 'task-1' }
      armRuntimeTransportGate({
        id: 'lost-cloud-ack',
        kind: 'response',
        name: method,
        drop: true,
      })

      await expect(client.request(method, params, 'cloud-device')).rejects.toThrow(
        `${method} timed out`
      )
      expect(request).toHaveBeenCalledExactlyOnceWith(method, params, 'cloud-device', undefined)
      expect(readRuntimeTransportGate('lost-cloud-ack')).toMatchObject({
        dropped: true,
        value: { params, result, deviceId: 'cloud-device' },
      })
    } finally {
      resetRuntimeTransportGates()
      vi.unstubAllEnvs()
    }
  })
})
