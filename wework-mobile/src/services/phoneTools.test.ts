import { afterEach, expect, it, vi } from 'vitest'
import {
  communitySkills,
  downloadSkill,
  githubSkillUrl,
  skillManifest,
  listSkills,
  toggleSkill,
} from './phoneSkills'
import { parseServers, phoneMcp } from './phoneMcp'
import { EnvironmentRefreshRequired, environmentStore, parseVariables } from './phoneEnvironment'
import type { LocalRuntime } from './localRuntime'

const secrets = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => secrets.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    secrets.set(key, value)
  },
  deleteItemAsync: async (key: string) => secrets.delete(key),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
}))
vi.mock('expo/fetch', () => ({
  fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}))
afterEach(() => {
  vi.unstubAllGlobals()
  secrets.clear()
})

function fixture() {
  const request = vi.fn()
  const guard = vi.fn()
  const runtime = {
    request,
    status: { deviceId: 'phone', generation: 1 },
    accountScope: 'phone-scope',
    createRequestGuard: () => guard,
  } as unknown as LocalRuntime
  return { runtime, request, guard }
}

it('imports variables privately, never adopts preexisting shell values and revokes only owned names', async () => {
  const { runtime, request } = fixture()
  let vars: Record<string, string> = { EXISTING: 'same' }
  request.mockImplementation(async (_, body) => {
    if (body.method === 'config/read')
      return {
        layers: [
          {
            name: { type: 'user' },
            config: { shell_environment_policy: { set: vars } },
            version: 'current',
          },
        ],
      }
    expect(body.params).toMatchObject({
      keyPath: 'shell_environment_policy.set',
      expectedVersion: 'current',
      mergeStrategy: 'replace',
    })
    vars = body.params.value
  })
  const store = environmentStore(runtime)
  const imported = parseVariables('EXISTING=same\nexport EXAMPLE="a=b"')
  await store.save(await store.read(), imported)
  const before = await store.read()
  expect(before.entries.every(row => !row.shell)).toBe(true)
  await expect(store.save(before, [{ ...imported[0], shell: true }])).rejects.toThrow(/已由/)
  const active = await store.save(before, [{ ...imported[1], shell: true }])
  expect(vars).toEqual({ EXISTING: 'same', EXAMPLE: 'a=b' })
  expect(active.entries[0].shell).toBe(true)
  await store.save(active, [])
  expect(vars).toEqual({ EXISTING: 'same' })
  expect(parseVariables('[{"name":"NEW","value":"a","note":"n","shell":true}]')[0].shell).toBe(
    false
  )
  expect(() => parseVariables('X=1\nX=2')).toThrow(/重复/)
})

it('retains the original keychain record if a concurrent Codex change rejects the write', async () => {
  const { runtime, request } = fixture()
  request
    .mockResolvedValueOnce({ layers: [{ name: { type: 'user' }, version: 'r', config: {} }] })
    .mockRejectedValueOnce(
      new Error('Configuration was modified since last read. Fetch latest version and retry.')
    )
  const store = environmentStore(runtime)
  const first = await store.save(await store.read(), parseVariables('TOKEN=kept'))
  await expect(
    store.save(first, [{ ...first.entries[0], value: 'new', shell: true }])
  ).rejects.toThrow(/配置已变化/)
  expect(JSON.parse([...secrets.values()][0])[0]).toMatchObject({ value: 'kept', shell: false })
})

it.each(['late write', 'refresh failure'])(
  'keeps a shell grant revocable after %s',
  async failure => {
    const { runtime, request } = fixture()
    const variables = parseVariables('TOKEN=sample')
    let values: Record<string, string> = {}
    let write: Record<string, string> | undefined
    let version = 1
    let failRead = false
    request.mockImplementation(async (_, { method, params }) => {
      if (method === 'config/read') {
        if (failRead) throw new Error('refresh failed')
        return {
          layers: [
            {
              name: { type: 'user' },
              version: String(version),
              config: { shell_environment_policy: { set: values } },
            },
          ],
        }
      }
      expect(params.expectedVersion).toBe(String(version))
      if (params.value.TOKEN && failure === 'late write') {
        write = params.value
        throw new Error('runtime_timeout')
      }
      values = params.value
      version++
      failRead = Boolean(values.TOKEN)
    })
    const store = environmentStore(runtime)
    const privateSnapshot = await store.save(await store.read(), variables)
    await expect(store.save(privateSnapshot, [{ ...variables[0], shell: true }])).rejects.toThrow(
      EnvironmentRefreshRequired
    )
    failRead = false
    await expect(store.save(privateSnapshot, [])).rejects.toThrow(EnvironmentRefreshRequired)
    if (failure === 'late write') {
      await expect(environmentStore(runtime).read()).rejects.toThrow(EnvironmentRefreshRequired)
      values = write!
      version++
    }
    const reopened = environmentStore(runtime)
    const recovered = await reopened.read()
    expect(recovered.entries[0]).toMatchObject({ name: 'TOKEN', shell: true })
    await reopened.save(recovered, [])
    expect(values).toEqual({})
    expect((await reopened.read()).entries).toEqual([])
  }
)

it('recovers a pending revocation which never reached the previous executor', async () => {
  const { runtime, request } = fixture()
  const store = environmentStore(runtime)
  const rows = [{ ...parseVariables('TOKEN=sample')[0], shell: true }]
  secrets.set('wework.mobile.environment.phone-scope', JSON.stringify(rows))
  request.mockImplementation(async (_, { method }) => {
    if (method === 'config/value/write') throw new Error('runtime_timeout')
    return {
      layers: [
        {
          name: { type: 'user' },
          version: 'original',
          config: { shell_environment_policy: { set: { TOKEN: 'sample' } } },
        },
      ],
    }
  })
  await expect(store.save(await store.read(), [])).rejects.toThrow(EnvironmentRefreshRequired)
  await expect(store.read()).rejects.toThrow(EnvironmentRefreshRequired)
  runtime.status.generation++
  expect((await environmentStore(runtime).read()).entries).toEqual(rows)
})

it('normalizes both server transports without silently overwriting conflicts or dropping policy', async () => {
  const items = parseServers(
    JSON.stringify({
      mcpServers: {
        docs: { url: 'https://example.test/mcp', headers: { Accept: 'application/json' } },
        tool: { command: 'tool', args: ['--flag', ''] },
      },
    })
  )
  expect(items[0].config.http_headers).toEqual({ Accept: 'application/json' })
  expect(items[1].config.args).toEqual(['--flag', ''])
  expect(() => parseServers('{"docs":{"url":"https://example.test","command":"node"}}')).toThrow()
  expect(() =>
    parseServers(
      '{"docs":{"url":"https://example.test","headers":{"Authorization":"x"},"bearer_token_env_var":"KEY"}}'
    )
  ).toThrow()
  const { runtime, request } = fixture()
  const { service } = phoneMcp(runtime)
  request.mockResolvedValueOnce({
    version: 'v1',
    server: { enabled: false, command: 'old', disabled_tools: ['unsafe'] },
  })
  const editor = await service.read('tool')
  await editor.save(items[1].config)
  expect(request.mock.lastCall?.[1]).toMatchObject({
    customMcp: { name: 'tool' },
    params: {
      expectedVersion: 'v1',
      value: { enabled: false, disabled_tools: ['unsafe'], command: 'tool' },
    },
  })
})

it('retains disabled skills in management and rejects a toggle the executor did not apply', async () => {
  const { runtime, request } = fixture()
  request.mockResolvedValueOnce({
    data: [{ skills: [{ path: '/home/skill/SKILL.md', name: 'skill', enabled: false }] }],
  })
  const [item] = await listSkills(runtime)
  expect(item.enabled).toBe(false)
  request.mockResolvedValueOnce({ effectiveEnabled: false })
  await expect(toggleSkill(runtime, item, true)).rejects.toThrow(/未生效/)
})

it('binds a community preview to the chosen owner and rejects unsafe destinations', async () => {
  const file = '---\nname: pdf\ndescription: Read PDFs\n---\nInstructions'
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ results: [{ ownerHandle: 'owner', slug: 'pdf', version: '1.0.0' }] })
      )
    )
    .mockResolvedValueOnce(new Response(file))
  vi.stubGlobal('fetch', request)
  const { signal } = new AbortController()
  const [item] = await communitySkills('pdf', signal)
  expect(await skillManifest(await downloadSkill(item, signal))).toMatchObject({
    name: 'pdf',
    content: file,
  })
  expect(request.mock.lastCall?.[0]).toContain('ownerHandle=owner&version=1.0.0')
  await expect(skillManifest(file.replace('pdf', '../target'))).rejects.toThrow()
  expect(githubSkillUrl('github.com/user/repo/blob/main/path/SKILL.md')).toBe(
    'https://raw.githubusercontent.com/user/repo/main/path/SKILL.md'
  )
  expect(() => githubSkillUrl('https://github.com.evil.test/org/repo/blob/main/SKILL.md')).toThrow()
})
