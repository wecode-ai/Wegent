import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchClient, type Installation, type WorkbenchParams } from '../client'
import { syncProjectFeed, type FeedModel, type FeedTarget } from './deviceFeed'
import { projectFeed } from './feedController'
import { subscribeToIssueChanges } from '../events'
import { fileURLToPath } from 'node:url'
import { bundleIntegration } from '../../../../../packages/smart-app-sdk/build-integration.mjs'
import manifest from '../../../../../examples/project-workbench/weibo-hot-editor/project-app.json'
vi.mock('../../project-integrations/sandbox', async () => ({
  execute: (await import('../../project-integrations/isolate')).evaluate,
}))
const { program } = await bundleIntegration(
  fileURLToPath(
    new URL('../../../../../examples/project-integrations/weibo-editor/', import.meta.url)
  )
)
const bundle = {
  entry: manifest.entry,
  files: { [manifest.projectFeed]: Buffer.from(program).toString('base64') },
}
import { editionStore } from '../../../../../examples/project-workbench/weibo-hot-editor/lib/weiboEdition.js'
import { matchBindings } from './bindings'
import { createFeedQueue } from './feedQueue'
import { projectBatch } from '../../../../../examples/project-workbench/weibo-hot-editor/lib/weiboBatch.js'

const capabilities = ['data.read', 'data.write', 'agents.invoke', 'connectors.invoke']
const source = { rankHistory: 'history', popular: 'posts', rising: 'rising' }
const settings = { connectors: { hot: source } }
const release = {
  id: 'v1',
  appId: 'weibo',
  name: 'editor',
  version: manifest.version,
  owned: true,
  granted: true,
  manifest: { ...manifest, surface: 'project', runtime: 'web', required: capabilities },
} as const
const installation: Installation = {
  id: 'i',
  name: 'editor',
  revision: 1,
  enabled: true,
  approved: capabilities,
  release,
  settings,
}

function sample(offset = 0) {
  const rows = Array.from({ length: 50 }, (_, i) => ({ word: 'topic' + i, num: 100 - i }))
  const history = Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [
      '2026-12-18 20:' + String(i + offset).padStart(2, '0') + ':00',
      i < 9 ? rows : [{ word: 'new', num: 101 + offset }, ...rows.slice(1)],
    ])
  )
  return {
    history,
    rising: [{ word: 'rising' }],
    popular: [{ weibo_id: '9', score: 8, text: '#new# story' }],
  }
}

const model: FeedModel = {
  id: 'm',
  label: 'Model',
  generate: async () =>
    JSON.stringify([
      {
        topic: 'new',
        postIds: ['P0'],
        angle: 'new perspective',
        blocked: false,
        verify: 'source',
        drafts: [
          { label: 'one', text: 'first' },
          { label: 'two', text: 'second' },
        ],
      },
    ]),
}

function fixture(race = false) {
  const account = new AbortController()
  let ready!: () => void
  const bothRead = new Promise<void>(resolve => {
    ready = resolve
  })
  let readers = 0
  const saved = new Map<string, { revision: number; value: unknown }>()
  const context = {
    user: { role: 'Maintainer', id: '1' },
    project: { id: 'p' },
    installationId: 'i',
    version: manifest.version,
    capabilities,
    settings,
  }
  const raw = sample()
  const connections = { rankHistory: raw.history, popular: raw.popular, rising: raw.rising }
  let calls = 0
  const client = createWorkbenchClient('p', async <T>(path: string, init?: RequestInit) => {
    if (!init?.body) return { canManage: true, installations: [installation] } as T
    if (path.endsWith('/sessions')) return { sessionId: 's', context, bundle } as T
    const { method, params } = JSON.parse(String(init.body)) as {
      method: string
      params: WorkbenchParams
    }
    const key = String(params.collection) + '/' + params.key
    const current = saved.get(key)
    if (method === 'data.get') {
      // Hold both readers at the same absent edition so the two CAS operations
      // necessarily use the same revision, independent of request timing.
      if (race && params.collection === editionStore.collection && readers < 2) {
        if (++readers === 2) ready()
        await bothRead
      }
      return { result: current ?? null } as T
    }
    if (method === 'data.put') {
      const revision = current?.revision ?? 0
      if (params.revision !== revision) throw Object.assign(new Error('CONFLICT'), { status: 409 })
      const record = { revision: revision + 1, value: params.value }
      saved.set(key, record)
      return { result: record } as T
    }
    if (method === 'connectors.invoke') {
      calls++
      const data =
        params.operation === 'rankHistory' && calls > 3
          ? sample(2).history
          : connections[params.operation as keyof typeof connections]
      return { result: { structured_content: { data } } } as T
    }
    if (method === 'session.close') return { result: null } as T
    throw new Error('unexpected method ' + method)
  })
  const target: FeedTarget = {
    installation,
    client,
    device: { userId: '1', account: account.signal, models: async () => [] },
  }
  const sync = (engine = model) =>
    syncProjectFeed(target, engine, raw, new AbortController().signal, () => {})
  const editions = () =>
    [...saved.entries()].filter(([key]) => key.startsWith(editionStore.collection + '/'))
  return {
    target,
    account,
    context,
    sync,
    editions,
    reads: () => calls,
    board: () => saved.get('hot_desk_state_v1/board'),
  }
}

describe('project device feed', () => {
  it('uses qualified runtime names only for a complete unambiguous installation', () => {
    const tools = [
      'trend_history',
      'rising_terms',
      'popular_posts',
    ].map(raw_tool_name => ({ raw_tool_name, name: 'hot__' + raw_tool_name }))
    const hot = { slug: 'hot', enabled: true, callable: true, tool_summaries: tools }
    expect(
      matchBindings(
        [
          hot,
          { ...hot, callable: false },
          { ...hot, tool_summaries: tools.slice(1) },
          { ...hot, tool_summaries: [...tools, tools[0]] },
        ],
        manifest.readOperations
      )
    ).toEqual([
      {
        slug: 'hot',
        name: 'hot',
        tools: { rankHistory: tools[0].name, rising: tools[1].name, popular: tools[2].name },
      },
    ])
  })
  it('serializes simultaneous claims, remembers completed samples and never rewrites editorial changes', async () => {
    const test = fixture(true)
    const generate = vi.fn(model.generate!)
    const engine = { ...model, generate }
    const results = await Promise.all([test.sync(engine), test.sync(engine)])
    expect(results.sort()).toEqual(['occupied', 'updated'])
    expect(test.editions()).toHaveLength(1)
    const [, saved] = test.editions()[0]
    expect(saved.value).toMatchObject({
      origin: 'snapshot',
      model: 'Model',
      stories: [{ topic: 'new', facts: expect.arrayContaining(['热门微博 9 · 分值 8']) }],
    })
    saved.value = { editorial: 'keep' }
    saved.revision++
    expect(await test.sync(engine)).toBe('same')
    expect(test.editions()[0][1]).toEqual({ revision: 2, value: { editorial: 'keep' } })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(test.reads()).toBe(0)
  })

  it('does not steal a live claim after a wall clock jump and eventually reclaims a crashed one', async () => {
    vi.useFakeTimers()
    try {
      const observed = new Map()
      const current = { revision: 7, value: { pending: true } }
      const call = async (method: string, params: WorkbenchParams) =>
        method === 'data.put'
          ? { revision: 8 }
          : params.collection === editionStore.collection
            ? null
            : current
      const check = () => projectBatch(call, 'live', observed).has('abc', '2026-12-18 20:09:00')
      expect(await check()).toBe(true)
      vi.setSystemTime(Date.now() + 600_000)
      expect(await check()).toBe(true)
      await vi.advanceTimersByTimeAsync(126_000)
      expect(await check()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds parallel work across projects and removes cancelled waiters', async () => {
    const schedule = createFeedQueue()
    const controllers = Array.from({ length: 5 }, () => new AbortController())
    const admitted: number[] = []
    let release!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const jobs = controllers.map((item, i) =>
      schedule(item.signal, async () => {
        admitted.push(i)
        await blocked
      })
    )
    const finished = Promise.allSettled(jobs)
    await Promise.resolve()
    expect(admitted).toEqual([0, 1])
    controllers[3].abort()
    release()
    await finished
    expect(admitted).toEqual([0, 1, 2, 4])
  })

  it('discards results after sign-out and rejects both a different user and an invented post', async () => {
    const first = fixture()
    await expect(
      first.sync({
        ...model,
        generate: async (request, signal) => {
          first.account.abort()
          return model.generate!(request, signal)
        },
      })
    ).rejects.toThrow()
    expect(first.editions()).toEqual([])
    const second = fixture()
    second.context.user.id = '2'
    await expect(second.sync()).rejects.toThrow('FEED_UNAUTHORIZED')
    second.context.user.id = '1'
    await expect(
      second.sync({
        ...model,
        generate: async (request, signal) =>
          (await model.generate!(request, signal)).replace('"P0"', '"P999"'),
      })
    ).rejects.toThrow()
    expect(second.editions()).toEqual([])
  })

  it('announces a confirmed live ranking once when all suggestions fail citation checks', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T20:10:00+08:00'))
    const test = fixture()
    const changed = vi.fn()
    const unsubscribe = subscribeToIssueChanges(test.target.client, changed)
    const feed = projectFeed(test.target)
    try {
      const finished = new Promise<void>(resolve => {
        feed.subscribe(() => {
          if (!feed.read().active) resolve()
        }, test.target.client)
      })
      feed.start(
        test.target,
        {
          ...model,
          generate: async (request, signal) =>
            (await model.generate!(request, signal)).replace('"P0"', '"P999"'),
        },
        false
      )
      await finished
      expect(feed.read().failed).toBe('analyzing')
      expect(test.board()).toMatchObject({ revision: 1 })
      expect(test.editions()).toEqual([])
      expect(changed).toHaveBeenCalledTimes(1)
      expect(changed.mock.calls[0][0].type).toBe('data.changed')
    } finally {
      unsubscribe()
      test.account.abort()
      vi.useRealTimers()
    }
  })

  it('checks after leaving the page, shares one timer on remount and stops on disconnect', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T20:10:00+08:00'))
    try {
      const test = fixture()
      const feed = projectFeed(test.target)
      let done!: () => void
      let fail!: (reason: Error) => void
      const first = new Promise<void>((resolve, reject) => {
        done = resolve
        fail = reject
      })
      const unsub = feed.subscribe(() => {
        const status = feed.read()
        if (status.failed) fail(new Error(status.failed))
        if (status.outcome === 'updated') done()
      }, test.target.client)
      const generate = vi.fn(model.generate!)
      feed.start(test.target, { ...model, generate }, true)
      await first
      unsub()
      await vi.advanceTimersByTimeAsync(119_999)
      const reopened = projectFeed(test.target)
      const rechecked = new Promise<void>((resolve, reject) => {
        const remove = reopened.subscribe(() => {
          const status = reopened.read()
          if (status.failed) {
            remove()
            reject(new Error(status.failed))
          } else if (status.outcome && test.reads() === 6) {
            remove()
            resolve()
          }
        }, test.target.client)
      })
      expect(reopened).toBe(feed)
      expect(test.reads()).toBe(3)
      expect(test.editions()[0][1].value).toMatchObject({ origin: 'live' })
      await vi.advanceTimersByTimeAsync(1)
      await rechecked
      expect(reopened.read().outcome).toBe('same')
      expect(generate).toHaveBeenCalledTimes(1)
      expect(test.board()).toMatchObject({
        revision: 2,
        value: {
          end: '2026-12-18 20:11:00',
          topics: expect.arrayContaining([
            { topic: 'new', trail: expect.arrayContaining([[1, 103]]) },
          ]),
        },
      })
      expect(test.editions()).toHaveLength(1)
      expect(test.reads()).toBe(6)
      test.account.abort()
      expect(reopened.read().active).toBe(false)
      await vi.advanceTimersByTimeAsync(240_000)
      expect(test.reads()).toBe(6)
    } finally {
      vi.useRealTimers()
    }
  })
})
