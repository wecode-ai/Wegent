import { afterEach, expect, test, vi } from 'vitest'
import { createHttpClient } from './http'
import { createWegentSkillSource } from './wegentSkillSource'

afterEach(() => {
  vi.unstubAllGlobals()
})

test('accounts for system ownership, binding and uncertain grants before download', async () => {
  const items = [
    { publisher_user_id: 0, is_installed: false },
    { publisher_user_id: 0, is_installed: true },
    { publisher_user_id: 7, is_installed: false },
    { publisher_user_id: 8, is_installed: false },
    { publisher_user_id: 8 },
  ].map((item, id) => ({
    ...item,
    id,
    publisher_namespace: 'default',
    current_version: { version: '1' },
  }))
  vi.stubGlobal('fetch', async () => Response.json({ items }))
  const client = createHttpClient({
    baseUrl: 'https://wegent.example/api',
    redirectOnUnauthorized: false,
  })
  async function access(role: 'admin' | 'user') {
    const source = createWegentSkillSource(client, 'account', { id: 7, role })
    const page = await source.list('market', '', '', new AbortController().signal)
    return page.items.map(item => item.downloadHint)
  }
  expect(await access('user')).toEqual(['restricted', 'likely', 'likely', 'restricted', 'check'])
  expect(await access('admin')).toEqual(['likely', 'likely', 'likely', 'restricted', 'check'])
})

test('browses both sources under the signed-in account without changing cloud installs', async () => {
  const baseUrl = 'https://wegent.example/api'
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json([
        { id: 1, name: 'disabled', is_active: false, namespace: 'default' },
        { id: 2, name: 'hidden', visible: false, is_active: true, namespace: 'default' },
        {
          id: 3,
          name: 'shared',
          is_active: true,
          namespace: 'design',
          is_group_shared: true,
          bindShells: ['Chat'],
          availability: { in_my_default: true },
          version: '1',
        },
      ])
    )
    .mockResolvedValueOnce(
      Response.json({
        items: [
          {
            id: 55,
            name: 'published',
            display_name: 'Published',
            publisher_namespace: 'demo team',
            publisher_user_id: 86,
            is_installed: false,
            current_version: { version: '2', updated_at: '2026-01-01' },
          },
          ...['1', '2'].map(version => ({
            id: 3,
            name: 'shared',
            publisher_namespace: 'design',
            is_installed: false,
            publisher_user_id: 22,
            current_version: { version },
          })),
          {
            id: 9,
            name: 'external',
            publisher_namespace: 'default',
            publisher_user_id: 22,
            is_installed: false,
            current_version: { version: '1' },
          },
          {
            id: 10,
            name: 'official',
            publisher_namespace: 'default',
            publisher_user_id: 0,
            is_installed: false,
            current_version: { version: '1' },
          },
        ],
        next_cursor: 'next',
      })
    )
    .mockResolvedValueOnce(new Response('zip'))
    .mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
  vi.stubGlobal('fetch', request)
  const source = createWegentSkillSource(
    createHttpClient({ baseUrl, getToken: () => 'test-account', redirectOnUnauthorized: false }),
    'account',
    { id: 7 }
  )
  const signal = new AbortController().signal
  const available = await source.list('available', '100', '', signal)
  expect(available.items.map(x => [x.name, x.origin])).toEqual([['shared', 'team']])
  expect(available.items[0].downloadHint).toBe('likely')
  const market = await source.list('market', 'a+b', 'one & two', signal)
  expect(market.next).toBe('next')
  expect(market.items[0]).toMatchObject({
    id: 55,
    namespace: 'demo team',
    version: '2',
    origin: 'published',
  })
  expect(market.items.map(item => item.downloadHint)).toEqual([
    'check',
    'check',
    'check',
    'restricted',
    'check',
  ])
  expect(market.items[1].bindShells).toEqual(['Chat'])
  expect(market.items[2].bindShells).toBeUndefined()
  expect((await source.download(market.items[0])).size).toBe(3)
  await expect(source.download(available.items[0])).rejects.toMatchObject({ status: 403 })
  expect(request.mock.calls.map(([url]) => String(url).slice(baseUrl.length))).toEqual([
    '/v1/kinds/skills/unified?scope=all&skip=100&limit=100',
    '/resource-library/listings?resource_type=skill&limit=30&cursor=a%2Bb&keyword=one+%26+two',
    '/v1/kinds/skills/55/download?namespace=demo+team',
    '/v1/kinds/skills/3/download?namespace=design',
  ])
  for (const [, options] of request.mock.calls) {
    expect(options?.method ?? 'GET').toBe('GET')
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer test-account')
  }
})
