import { expect, it, vi } from 'vitest'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { customMcp } from './customMcp'

vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: vi.fn(),
  requestLocalExecutor: vi.fn(),
}))

it('reports reserved and duplicate names without attempting to overwrite either', async () => {
  const request = vi.mocked(requestLocalExecutor).mockReset()
  request
    .mockResolvedValueOnce({ version: 'current', reserved: true, exists: false })
    .mockResolvedValueOnce({ version: 'current', exists: true })
  await expect(customMcp.create('wegent_apps', { command: 'test' })).rejects.toMatchObject({
    code: 'reserved',
  })
  await expect(customMcp.create('system', { command: 'test' })).rejects.toMatchObject({
    code: 'duplicate',
  })
  expect(request.mock.calls.some(([, data]) => data?.method === 'config/value/write')).toBe(false)
})

it('keeps native variable sources and unedited tool policy when clearing connection fields', async () => {
  const policy = { enabled: false, tools: { send: { approval_mode: 'prompt' } } }
  const variable = { name: 'REGION', source: 'remote' }
  const request = vi.mocked(requestLocalExecutor).mockReset()
  request.mockResolvedValueOnce({
    version: 'current',
    server: {
      command: 'example',
      env: { OLD: 'removed' },
      env_vars: ['OTHER', variable],
      ...policy,
    },
  })
  const edit = await customMcp.read('local.example')
  expect(edit.config.env_vars).toEqual(['OTHER', 'REGION'])
  await edit.save({ command: 'updated', env_vars: ['REGION', 'NEW'] })
  expect(request).toHaveBeenLastCalledWith('codex.app_server_request', {
    method: 'config/value/write',
    customMcp: { name: 'local.example' },
    params: {
      expectedVersion: 'current',
      value: { command: 'updated', env_vars: [variable, 'NEW'], ...policy },
    },
  })
})

it.each([
  {
    server: {
      type: 'streamable-http',
      url: 'https://example.test',
      scopes: ['read'],
      http_headers: { Authorization: 'old' },
    },
    connection: { command: 'local' },
  },
  {
    server: { type: 'stdio', command: 'local', env: { TOKEN: 'old' } },
    connection: { url: 'https://example.test' },
  },
])(
  'clears the old $server.type transport and its credentials when switching',
  async ({ server, connection }) => {
    const request = vi.mocked(requestLocalExecutor).mockReset()
    const policy = { enabled: false, tools: { send: { approval_mode: 'prompt' } } }
    request.mockResolvedValueOnce({ version: 'previous', server: { ...server, ...policy } })
    const edit = await customMcp.read('docs')
    await edit.save(connection)
    expect(request.mock.lastCall?.[1]?.params).toEqual({
      expectedVersion: 'previous',
      value: { ...connection, ...policy },
    })
  }
)
