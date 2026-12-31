import { expect, it, vi } from 'vitest'
import { createAuthenticatedSocketClient } from '@wegent/chat-core'
import { createRemoteTerminalClient } from './remote-terminal-socket'

vi.mock('@wegent/chat-core', () => ({ createAuthenticatedSocketClient: vi.fn() }))
vi.mock('@/api/auth', () => ({ getToken: () => null }))
vi.mock('@/config/runtime', () => ({ getRuntimeConfig: () => ({}) }))

it.each([0, 7])('releases the remote shell after a disconnect at sequence %i', async sequence => {
  let retired = 0
  let running = true
  let consumer: string | undefined
  const socket = {
    connected: false,
    on: vi.fn(),
    off: vi.fn(),
    emit(event: string, payload: Record<string, unknown>, reply: (result: object) => void) {
      if (event === 'terminal:attach') {
        if (payload.last_acked_sequence !== retired) return reply({ error: 'Replay unavailable' })
        consumer = String(payload.consumer_id)
      } else if (!consumer || payload.consumer_id !== consumer) {
        return reply({ error: 'Consumer is not attached' })
      } else if (event === 'terminal:ack') {
        retired = Number(payload.sequence)
      } else if (event === 'terminal:close') {
        running = false
      }
      reply({ success: true, protocol_version: 2 })
    },
  }
  vi.mocked(createAuthenticatedSocketClient).mockReturnValue({
    socket,
    ensureConnected: async () => {
      socket.connected = true
    },
    dispose: vi.fn(),
  } as unknown as ReturnType<typeof createAuthenticatedSocketClient>)

  const terminal = createRemoteTerminalClient('session')
  if (sequence) {
    await terminal.attach()
    await terminal.ack(sequence)
    consumer = undefined
    socket.connected = false
  }
  await terminal.close()
  terminal.dispose()
  expect(retired).toBe(sequence)
  expect(running).toBe(false)
})
