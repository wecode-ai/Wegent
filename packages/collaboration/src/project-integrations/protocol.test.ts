import { describe, expect, it } from 'vitest'
import {
  accessChanges,
  parameterHint,
  portableDraft,
  proposal,
  retainedBinding,
  splitDefinition,
} from './authoring'
import { defineIntegration } from '../../../smart-app-sdk/integration.js'
import { definition, httpRequest, sourceGrant } from './definition'
import { deviceList, job } from './controller'
import { restorePool } from './recovery'
import type { Target, Binding } from './contract'
import { canRenderEvidence, evidencePageSize, textPages } from './jsonDisplay'
import { saveDocuments, sessionData } from './workbench'
import { newReport } from './report'
import { evaluate } from './isolate'
import { validatePlan, permissions, digest } from './projection'
import { IntegrationError } from './contract'
import { tableProgram, suggestFields } from './tableProgram'
import { agentProgram } from './crawlerProgram'
import { request, applyPlan, type Run } from './effects'

const input = {
  run: { mode: 'sync' as const, revision: 1 },
  project: { id: '12', name: 'Test', statuses: ['open'], model: false, now: 0 },
  state: { cursor: 3 },
}
const binding = {
  definition: definition({
    version: 1,
    id: 'sync',
    name: 'Example',
    program: { url: 'https://internal.example/data' },
    issues: true,
  }),
  revision: 1,
}

describe('project integration protocol', () => {
  it('keeps browser POST declarative in preview, limits its target and binds approved fields', async () => {
    const action = {
      kind: 'browserPost',
      id: 'label',
      sourceId: 'catalog',
      encoding: 'json',
      path: '/labels',
      account: { selector: '#user', fromBinding: 'account' },
      fields: {
        text: { type: 'string', required: true, maxLength: 12 },
        desk: { fromBinding: 'deskId' },
      },
      resultFields: ['code'],
    }
    const source = { kind: 'browser', id: 'catalog', url: 'https://catalog.example/list' }
    const create = (changes = {}, access = 'site') =>
      definition({
        version: 1,
        id: 'catalog',
        name: 'Catalog',
        program: 'async () => ({})',
        sources: [{ ...source, access }],
        actions: [{ ...action, ...changes }],
      })
    for (const path of [
      'https://other.invalid/',
      '//other.invalid',
      '/a/../b',
      '/%2fother',
      '/x?y',
      '/a\\b',
      '/x#fragment',
    ]) {
      expect(() => create({ path })).toThrow()
    }
    for (const access of ['page', 'interact']) expect(() => create({}, access)).toThrow()
    expect(() => create({ url: 'https://other.invalid/' })).toThrow()
    expect(() => create({ resultFields: ['token'] })).toThrow()
    expect(() => create({ resultFields: ['data.length'] })).not.toThrow()
    expect(() => create({ resultFields: ['token.length'] })).toThrow()
    expect(() => create({ resultFields: ['data.items.length'] })).toThrow()
    const draft = {
      definition: create(),
      revision: 0,
      automatic: ['label'],
      postValues: { deskId: 'fixed', account: 'operator' },
    }
    const plan = (body: object) =>
      validatePlan({ actions: [{ id: 'label', key: 'abc', body }] }, draft, new Set(), {})
    const expanded = {
      ...draft,
      definition: create({
        fields: Object.fromEntries(
          Array.from({ length: 64 }, (_, i) => ['value' + i, { fromBinding: 'deskId' }])
        ),
      }),
      postValues: { account: 'operator', deskId: 'x'.repeat(256) },
    }
    const batch = Array.from({ length: 130 }, (_, i) => ({
      id: 'label',
      key: String(i),
      body: {},
    }))
    expect(() => validatePlan({ actions: batch }, expanded, new Set(), {})).toThrowError(
      expect.objectContaining({ code: 'limit' })
    )
    for (const invalid of [
      {},
      { text: 42 },
      { text: 'value', desk: 'other' },
      { text: 'value', extra: 'bogus' },
    ])
      expect(() => plan(invalid)).toThrow()
    const run = {
      binding: draft,
      grants: permissions(draft),
      report: newReport('preview'),
      signal: new AbortController().signal,
      target: { device: { scope: 'local' } },
    } as unknown as Run
    const preview = await applyPlan(run, plan({ text: 'sample' }), {}, true)
    expect(preview.outgoing[0]).toMatchObject({
      status: 'preview',
      event: {
        body: { text: 'sample', desk: 'fixed' },
        eventId: digest(['local', 'catalog', 'browserPost', 'label', 'abc']),
      },
    })
    const key = { id: 'label', key: 'abc' }
    expect(await request(run, 'actions.result', key)).toEqual({ status: 'none' })
    run.binding = { ...draft, revision: 1 }
    const receipt = { status: 'sent' as const, httpStatus: 200, fields: { code: 1 } }
    run.target.device.postResult = async () => receipt
    expect(await request(run, 'actions.status', key)).toEqual('sent')
    expect(await request(run, 'actions.result', key)).toEqual(receipt)
    await expect(request(run, 'browser.post', { id: 'catalog', path: '/labels' })).rejects.toThrow()
  })

  it('keeps code-only AI repairs scoped to the draft and exposes added permissions', () => {
    const source = splitDefinition({
      ...binding.definition,
      issues: false,
      program: 'async () => ({})',
    })
    const fixed = proposal('async () => ({state:{runs:1}})', source)
    expect(fixed.manifest).toBe(source.manifest)
    expect(accessChanges(source, fixed, false)).toEqual([])
    const expanded = proposal(
      JSON.stringify({ ...binding.definition, program: fixed.program }),
      source
    )
    expect(accessChanges(source, expanded, false)).toEqual(['Issue access'])
    expect(() =>
      proposal(
        JSON.stringify({
          ...binding.definition,
          actions: [{ id: 'send', url: '/status' }],
        }),
        source
      )
    ).toThrow('invalidURL')
  })

  it('carries only source to another device even when the program revision matches', () => {
    const def = definition({
      ...binding.definition,
      sources: [
        {
          id: 'primary',
          kind: 'mcp',
          url: 'https://example.org/mcp',
          tool: 'read',
          auth: 'device',
        },
      ],
      model: true,
      collections: ['events'],
    })
    const original: Binding = {
      definition: def,
      revision: 2,
      model: 'device-model',
      mcp: { primary: 'device-reference' },
      installation: { id: 'installation', revision: 1 },
      automatic: ['notify'],
    }
    const draft = portableDraft({
      binding: original,
      steps: ['mcp.primary'],
      error: new IntegrationError('auth'),
    })
    expect(draft).toEqual({ binding: { definition: def, revision: 0 } })
    expect(retainedBinding(draft.binding, def, 2)).toEqual({
      definition: def,
      revision: 2,
    })
    expect(retainedBinding(original, def, 2).mcp).toEqual(original.mcp)
  })

  it('identifies missing SDK parameters from source coordinates without copying data into hints', async () => {
    const program = 'async ({ state }) => {\n  await debug("private", state)\n}'
    const error = await evaluate(program, input, async () => null).catch(e => e)
    expect(error).toBeInstanceOf(IntegrationError)
    const editor = {
      binding: {
        ...binding,
        definition: { ...binding.definition, program, sdk: true },
      },
      error,
    }
    const hint = parameterHint(editor, false)
    expect(hint).toContain('debug')
    expect(hint).not.toContain('private')
    expect(
      parameterHint({ ...editor, error: new IntegrationError('program', 'private') }, true)
    ).toBeUndefined()
  })

  it('shows where an input guard failed without copying private values or helper names', async () => {
    const script = `async () => {
      function privateGuard() { throw Object.assign(new Error('private value'), {name: 'InputError'}) }
      privateGuard()
    }`
    await expect(evaluate(script, input, async () => null)).rejects.toMatchObject({
      code: 'program',
      source: expect.stringMatching(/^InputError L2:\d+ L3:\d+(?: L\d+:\d+)?$/),
    })
  })

  it('stops cyclic pagination, stages changes, and keeps samples out of saved diagnostics', async () => {
    const program = defineIntegration(async ({ sources, model, state, debug }) => {
      const value = await model.json('answer', {})
      await debug('sample', value)
      for await (const page of sources.pages('feed', { cursor: 1 }, page => page)) {
        state.changed('cursor', page.cursor)
      }
    })
    const run = {
      report: newReport('preview'),
      signal: new AbortController().signal,
    } as Run
    const ctx = {
      ...input,
      run: { ...input.run, mode: 'preview' as const },
      call: async (op, args) => {
        if (op === 'model.generate') return '\x60\x60\x60json\n{"ok":true}\n\x60\x60\x60'
        if (op === 'sources.read') return { cursor: 1 }
        return request(run, op, args)
      },
    }
    await expect(program(ctx)).rejects.toThrow('Repeated cursor')
    expect(run.report.samples).toEqual([{ label: 'sample', value: { ok: true } }])
    expect(run.report.steps).toEqual(['debug.inspect'])
    run.report = newReport('sync')
    await request(run, 'debug.inspect', {
      label: 'sample',
      value: 'sensitive value',
    })
    expect(run.report.samples).toBeUndefined()
    expect(JSON.stringify(run.report)).not.toContain('sensitive')
  })

  it('runs ordinary JavaScript without an SDK or ambient browser, shell or module access', async () => {
    const output = await evaluate(
      `async ({call,state})=>{
      const results=await Promise.all([call("test",{n:state.cursor}),call("test",{n:10})])
      return {results,ambient:[typeof process,typeof fetch,typeof globalThis.document,typeof require]}
    }`,
      input,
      async (_, params) => (params as { n: number }).n + 1
    )
    expect(output).toEqual({
      results: [4, 11],
      ambient: Array(4).fill('undefined'),
    })
  })
  it('lets a program recover from read failures without turning access denials into data', async () => {
    const script = `async ({call}) => {
      try { return await call('sources.read', { id: 'probe' }) }
      catch (error) { return { code: error.code, source: error.source } }
    }`
    const fail = (error: IntegrationError) => async () => {
      throw error
    }
    const error = new IntegrationError('tool', 'probe')
    expect(await evaluate(script, input, fail(error))).toEqual({
      code: 'tool',
      source: 'probe',
    })
    await expect(
      evaluate('async ({call}) => call("sources.read", {})', input, fail(error))
    ).rejects.toMatchObject({ code: 'tool', source: 'probe' })
    await expect(evaluate(script, input, fail(new IntegrationError('permission')))).rejects.toThrow(
      'permission'
    )
  })
  it('overlaps only independent source reads, preserving attribution and the per-call budget', async () => {
    let active = 0
    let peak = 0
    const program = `async ({call}) => {
      const read = id => call('sources.read',{id}).catch(e => e.source)
      return Promise.all([read('a'), read('b'), read('c'), call('data.get',{})])
    }`
    const result = await evaluate(program, input, async (method, params) => {
      const { id } = params as { id?: string }
      if (method !== 'sources.read') {
        expect(active).toBe(0)
        return 'data'
      }
      peak = Math.max(peak, ++active)
      try {
        if (id === 'a') {
          await Promise.resolve()
          throw new IntegrationError('tool', 'a failed')
        }
        return id
      } finally {
        active--
      }
    })
    expect(result).toEqual(['a failed', 'b', 'c', 'data'])
    expect(peak).toBe(2)
    let count = 0
    await expect(
      evaluate(
        'async ({call})=>Promise.all(Array.from({length:130},()=>call("sources.read",{})))',
        input,
        async () => ++count
      )
    ).rejects.toThrow('limit')
    expect(count).toBe(128)
  })
  it('bounds recursive microtasks even if JavaScript does not return to the host', async () => {
    await expect(
      evaluate('async()=>{while(true) await 1}', input, async () => null)
    ).rejects.toThrow()
  })
  it('stops before dispatching any request beyond the call budget', async () => {
    let requests = 0
    await expect(
      evaluate(
        'async ({browser}) => { const page=browser("site"); for(let i=0;i<129;i++) await page.click("button"); return {} }',
        input,
        async () => ++requests
      )
    ).rejects.toThrow('limit')
    expect(requests).toBe(128)
  })
  it('does not pay for an unusable extraction when a truncated page cannot be narrowed', async () => {
    let decisions = 0
    await expect(
      evaluate(agentProgram('Read all records', false), input, async method => {
        if (method === 'browser.waitFor') return true
        if (method === 'browser.inspect')
          return { text: 'Short preview', controls: [], truncated: true }
        if (method !== 'model.generate') throw Error('unexpected request')
        decisions++
        return '{"action":"finish"}'
      })
    ).rejects.toThrow('program')
    expect(decisions).toBe(1)
  })
  it('validates the entire output before any writes and rejects undeclared destinations', () => {
    const row = {
      key: 'a',
      status: 'open',
      title: 'Example',
      description: 'Review',
    }
    const plan = { issues: [row] }
    const parse = (value: unknown) =>
      validatePlan(value, binding, new Set(input.project.statuses), input.state)
    expect(parse(plan)).toMatchObject({ ...plan, state: input.state })
    expect(() => parse({ issues: [row, row] })).toThrow('invalidOutput')
    expect(() => parse({ ...plan, actions: [{ id: 'new', key: 'k', body: {} }] })).toThrow(
      'permission'
    )
    expect(() =>
      parse({
        ...plan,
        data: [{ collection: 'other', key: 'a', value: {}, revision: 0 }],
      })
    ).toThrow('permission')
  })
  it('orders machine snapshots after one competing write, without rebasing ordinary drafts or deletions', async () => {
    const simulate = (next: number, newerBy?: string, deleted = false) => {
      let reads = 0
      const writes: number[] = []
      const data = sessionData(
        async (method, params) => {
          if (method === 'data.get') {
            reads++
            if (deleted && reads > 1) return null
            return { revision: reads, value: { at: reads === 1 ? 1 : 3 } }
          }
          const revision = Number(params.revision)
          writes.push(revision)
          if (revision === 1) throw new IntegrationError('conflict')
          return { revision: revision + 1, value: params.value }
        },
        new Set(['signals']),
        new Map()
      )
      const write = data.put({
        collection: 'signals',
        key: 'board',
        revision: 1,
        value: { at: next },
        newerBy,
      })
      return { write, writes }
    }
    const lost = simulate(2, 'at')
    await expect(lost.write).resolves.toBe(false)
    expect(lost.writes).toEqual([1])
    const latest = simulate(4, 'at')
    await expect(latest.write).resolves.toBe(true)
    expect(latest.writes).toEqual([1, 2])
    const edit = simulate(4)
    await expect(edit.write).rejects.toThrow('conflict')
    expect(edit.writes).toEqual([1])
    const deleted = simulate(4, 'at', true)
    await expect(deleted.write).rejects.toThrow('conflict')
    expect(deleted.writes).toEqual([1])
  })

  it('preserves only validated snapshots after an analysis error, without advancing state', async () => {
    const app = {
      ...binding,
      definition: { ...binding.definition, collections: ['snapshots'] },
      installation: { id: 'test', revision: 1 },
    }
    const parse = (plan: unknown) => validatePlan(plan, app, new Set(['open']), input.state)
    const program = defineIntegration(async ({ data, state }) => {
      data.put('snapshots', 'board', { end: 42 }, 0, { newerBy: 'end' })
      state.set('cursor', 4)
      return { incomplete: 'model' }
    })
    const output = await program(input as Parameters<typeof program>[0])
    const plan = parse(output)
    const store = new Map<string, unknown>()
    const session = sessionData(
      async (method, params) => {
        if (method === 'data.get') return null
        store.set(String(params.key), params.value)
        return { revision: 1, value: params.value }
      },
      new Set(['snapshots']),
      new Map()
    )
    await session.claim({
      collection: 'snapshots',
      key: 'live',
      signature: 'batch',
      output: { collection: 'snapshots', key: 'advice' },
    })
    const advice = { ...plan.data[0], key: 'advice' }
    await expect(saveDocuments(session, { ...plan, data: [...plan.data, advice] })).rejects.toThrow(
      'invalidOutput'
    )
    expect(store.has('board')).toBe(false)
    expect(store.has('advice')).toBe(false)
    await expect(saveDocuments(session, plan)).rejects.toThrow('model')
    expect(store.get('board')).toEqual({ end: 42 })
    expect(plan.state).toEqual({ cursor: 3 })
    expect(() => parse({ ...output, state: { cursor: 4 } })).toThrow('invalidOutput')
    expect(() => parse({ ...output, data: [{ ...output.data![0], newerBy: undefined }] })).toThrow(
      'invalidOutput'
    )
    expect(() =>
      parse({ ...output, issues: [{ key: 'i', title: 'unsafe', description: '', status: 'open' }] })
    ).toThrow('invalidOutput')
  })

  it('reports failed, empty and written batches without advancing failed input or adding writes', async () => {
    const saved = new Map<string, { revision: number; value: unknown }>()
    const bucket = 'batches'
    const check = {
      collection: bucket,
      key: 'position',
      signature: 'next',
      output: { collection: bucket, key: 'out' },
    }
    const run = () =>
      sessionData(
        async (method, params) => {
          const key = String(params.key)
          const row = saved.get(key)
          if (method === 'data.get') return row ?? null
          const revision = row?.revision ?? 0
          expect(params.revision).toBe(revision)
          const record = { revision: revision + 1, value: params.value }
          saved.set(key, record)
          return record
        },
        new Set([bucket]),
        new Map()
      )
    const empty = run()
    expect(await empty.claim({ ...check, signature: 'previous' })).toBe(true)
    await empty.finish(true)
    expect(saved.get(check.key)).toMatchObject({
      revision: 2,
      value: { signature: 'previous', outcome: 'empty' },
    })
    const failed = run()
    expect(await failed.claim(check)).toBe(true)
    await failed.finish(false)
    expect(saved.get(check.key)).toMatchObject({
      revision: 4,
      value: { signature: 'previous', outcome: 'failed' },
    })
    const retry = run()
    expect(await retry.claim(check)).toBe(true)
    await retry.put({ ...check.output, value: { text: 'new' }, revision: 0 })
    await retry.finish(true)
    expect(saved.get(check.key)).toMatchObject({
      revision: 6,
      value: { signature: 'next', outcome: 'written', finishedAt: expect.any(Number) },
    })
    expect(saved.size).toBe(2)
  })

  it('distinguishes an occupied workbench claim from a completed one and keeps its cursor retryable', async () => {
    const data = sessionData(
      async () => ({
        revision: 2,
        value: { pending: true, signature: 'saved' },
      }),
      new Set(['events']),
      new Map()
    )
    const detail = {
      collection: 'events',
      key: 'position',
      signature: 'next',
      output: { collection: 'events', key: 'out' },
      detail: true,
    }
    const run = {
      report: newReport('sync'),
      signal: new AbortController().signal,
      binding,
      grants: permissions(binding),
      target: { device: {}, api: { issues: {} } },
      progress: () => {},
      data,
    } as unknown as Run
    const result = await request(run, 'data.claim', detail)
    const plan = { actions: [], issues: [], data: [], state: { cursor: 2 } }
    const after = await applyPlan(run, plan, { cursor: 1 }, false)
    expect(after.state).toEqual({ cursor: 1 })
    expect(after.report.outcome).toBe('waiting')
    expect(result).toBe('occupied')
    expect(
      await request(run, 'data.claim', {
        ...detail,
        key: 'other',
        signature: 'saved',
      })
    ).toBe('processed')
    const race = sessionData(
      async method => {
        if (method === 'data.put') throw new IntegrationError('conflict')
        return null
      },
      new Set(['events']),
      new Map()
    )
    expect(await race.claim(detail)).toBe('occupied')
  })
  it('preserves complete evidence links without activating examples in a split code block', () => {
    const link = '[doc (QA)](https://example.org/1)'
    const context = 'x'.repeat(evidencePageSize - 17) + ' '
    const source = context + link
    expect(canRenderEvidence(source)).toBe(true)
    expect(textPages(source, evidencePageSize)).toEqual([context, link])
    expect(canRenderEvidence('```text\n' + source + '\n```')).toBe(false)
    expect(canRenderEvidence(context + '!' + link)).toBe(false)
    const unicode = '😀'.repeat(evidencePageSize)
    expect(textPages('a' + unicode, evidencePageSize).join('')).toBe('a' + unicode)
  })
  it('keeps fixed HTTP parameters and the approved origin intact for per-record reads', () => {
    const url = 'https://desk.example/items?tenant=a%20b'
    const source = { id: 'desk', kind: 'http' as const, url, query: ['order'] }
    const build = (query: string[]) =>
      definition({ ...binding.definition, sources: [{ ...source, query }] })
    expect(() => build(['tenant'])).toThrow('invalidURL')
    expect(() => build(['token'])).toThrow('invalidURL')
    const grant = sourceGrant(source)
    if (grant.kind !== 'http') throw Error('expected an HTTP source')
    expect(() => httpRequest(grant, { other: 1 })).toThrow('arguments')
    expect(() => httpRequest(grant, { order: { id: 1 } })).toThrow('arguments')
    const result = httpRequest(grant, { order: 'A&B?#' })
    expect(result).toEqual({
      id: 'desk',
      kind: 'http',
      url: url + '&order=A%26B%3F%23',
    })
    expect(httpRequest(grant, {})).toEqual({ id: 'desk', kind: 'http', url })
    expect(source.url).toBe(url)
  })
  it('permits a table route without accepting credentials from a fragment', () => {
    const page = (path: string) =>
      tableProgram('https://desk.example/' + path, 100, { key: 'id', title: 'name' }, [], false)
    expect(page('#/incidents?status=open').sources?.[0]).toMatchObject({
      table: 100,
    })
    expect(() => page('#/incidents?access%5ftoken=invalid')).toThrow('invalidURL')
    expect(() => page('#access_token=invalid')).toThrow('invalidURL')
    expect(() => page('?password=invalid#/incidents')).toThrow('invalidURL')
  })
  it('shows an off-page upgrade without adding a second copy to the device pages', async () => {
    const first = { definition: { id: 'first', name: 'First' }, revision: 1 }
    const second = { definition: { id: 'second', name: 'Second' }, revision: 2 }
    const device = {
      list: async (_signal, query) =>
        query?.cursor ? { items: [second] } : { items: [first], cursor: 'next' },
    } as Target['device']
    const programs = deviceList(async () => device)
    await programs.refresh()
    programs.saved(device, second)
    expect(programs.snapshot().bindings).toEqual([second])
    expect(programs.snapshot().more).toBe(false)
    await programs.readPage()
    expect(programs.snapshot().bindings).toEqual([first])
    await programs.readPage(1)
    expect(programs.snapshot().bindings).toEqual([second])
    expect(programs.snapshot().more).toBe(false)
  })
  it('keeps a device change and retry available when a delayed removal completes', async () => {
    const item = { definition: { id: 'sync', name: 'Sync' }, revision: 2 }
    let offline = false
    const cloud = {
      list: async () => {
        if (offline) throw new IntegrationError('offline')
        return { items: [item] }
      },
    } as Target['device']
    const local = { ...cloud, connect: async () => cloud }
    const programs = deviceList(async () => local)
    await programs.refresh()
    const switching = programs.select('cloud')
    programs.removed(local, item)
    await switching
    expect(programs.snapshot().device).toBe(cloud)
    expect(programs.snapshot().switching).toBe(false)
    programs.removed(local, item)
    programs.removed(cloud, { ...item, revision: 1 })
    expect(programs.snapshot().bindings).toEqual([item])
    offline = true
    await programs.removed(cloud, item)
    expect(programs.snapshot()).toMatchObject({
      bindings: [],
      partial: true,
      issue: { code: 'offline' },
    })
    offline = false
    await programs.readPage()
    expect(programs.snapshot()).toMatchObject({ partial: false, issue: undefined })
  })
  it('does not resurrect a removed revision or keep reconciling an empty page', async () => {
    const item = { definition: { id: 'sync', name: 'Sync' }, revision: 1 }
    let revision = 1
    const device = {
      list: async (_signal, query) => ({
        items: query?.programIds?.length === 0 ? [] : [{ ...item, revision }],
      }),
    } as Target['device']
    const programs = deviceList(async () => device)
    await programs.refresh()
    const inFlight = programs.readPage()
    programs.removed(device, item)
    await inFlight
    expect(programs.snapshot().bindings).toEqual([])
    revision++
    await programs.reconcile()
    expect(programs.snapshot().bindings).toEqual([{ ...item, revision }])
  })
  it('lets another startup slot proceed and rechecks a queued watch before accessing the project', async () => {
    const signal = new AbortController().signal
    let release!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const order: number[] = []
    let accesses = 0
    const device = {
      scope: 'restore',
      account: signal,
      watching: async () => false,
      checkpoint: async () => ({ state: {} }),
      finish: async () => {},
      exclusive: async (_id: string, _signal: AbortSignal, run: () => Promise<void>) => run(),
    } as unknown as Target['device']
    const target = {
      device,
      project: { id: 'project', project_store: 'backend' as const },
      api: {
        projects: {
          async get() {
            accesses++
            throw new IntegrationError('offline')
          },
        },
      } as unknown as Target['api'],
      changed() {},
    }
    const controller = job(device, binding)
    const running = restorePool(
      [1, 2, 3],
      signal,
      async i => {
        order.push(i)
        if (i === 1) await blocked
        if (i === 3)
          await controller.start(target, binding, {
            interval: 15000,
            restored: true,
          })
      },
      error => {
        throw error
      }
    )
    await Promise.resolve()
    expect(order).toEqual([1, 2, 3])
    release()
    await running
    expect(accesses).toBe(0)
    expect(controller.snapshot().interval).toBeUndefined()
    let stops = 0
    device.watch = async (_, interval) => {
      if (!interval) stops++
    }
    device.watching = async () => {
      throw new DOMException('Busy device', 'TimeoutError')
    }
    await controller.start(target, binding, {
      interval: 15000,
      restored: true,
    })
    expect(controller.snapshot()).toMatchObject({
      interval: 15000,
      error: { code: 'offline' },
      retryAt: expect.any(Number),
    })
    expect(stops).toBe(0)
    await controller.stop()
    expect(stops).toBe(1)
    expect(accesses).toBe(0)
    device.watching = async () => true
    await controller.start(target, binding, {
      interval: 15000,
      restored: true,
    })
    expect(controller.snapshot()).toMatchObject({
      interval: 15000,
      error: { code: 'offline' },
      retryAt: expect.any(Number),
    })
    expect(accesses).toBe(1)
    await controller.stop()
  })
  it('keeps a loading watcher reachable after unmount and cancels it before synchronization', async () => {
    let complete!: (binding: Binding) => void
    let pending!: AbortSignal
    const source = new Promise<Binding>(resolve => {
      complete = resolve
    })
    const target = {
      device: {
        scope: 'test',
        account: new AbortController().signal,
        get: (_: unknown, signal: AbortSignal) => {
          pending = signal
          return source
        },
      },
    } as unknown as Target
    const installed = {
      definition: { id: binding.definition.id, name: binding.definition.name },
      revision: 1,
    }
    const controller = job(target.device, installed)
    const leave = controller.subscribe({ notify: () => {}, changed: () => {} })
    controller.start(target, installed, { interval: 15000 })
    expect(controller.snapshot().phase).toBe('checking')
    leave()
    await Promise.resolve()
    const current = job(target.device, installed)
    expect(current).toBe(controller)
    current.stop()
    expect(pending.aborted).toBe(true)
    complete(binding)
    await source
    expect(controller.snapshot().phase).toBeUndefined()
    expect(controller.snapshot().interval).toBeUndefined()
    expect(controller.snapshot().error).toBeUndefined()
  })
  it('never executes model output or column names as code', async () => {
    const key = 'id"];throw new Error("input"); //'
    const columns = [key, 'Name', 'Units']
    const select = (title: string) =>
      suggestFields(
        {
          id: 'm',
          label: 'M',
          generate: async () => JSON.stringify({ key, title }),
        },
        columns,
        false,
        new AbortController().signal
      )
    await expect(select('invented')).rejects.toThrow('invalidOutput')
    const program = tableProgram('https://example.org', 0, await select('Name'), ['Units'], false)
    const result = await evaluate(program.program as string, input, async () => [
      { [key]: '01', Name: 'Lens', Units: '5' },
    ])
    expect(result).toEqual({
      issues: [{ key: '01', title: 'Lens', description: 'Units · 5', status: 'open' }],
    })
  })
  it('treats host calls as untrusted and never accepts a URL from program arguments', async () => {
    const run = {
      report: newReport('sync'),
      target: {},
      signal: new AbortController().signal,
      grants: { sources: new Map() },
    } as unknown as Run
    await expect(
      request(run, 'sources.read', {
        id: 'undeclared',
        url: 'https://example.org',
      })
    ).rejects.toThrow('permission')
    await expect(request(run, 'data.put', { key: 'other' })).rejects.toThrow('permission')
  })
  it('keeps browser grants on the source even if a program forges step options', async () => {
    const site = {
      id: 'site',
      kind: 'browser',
      url: 'https://studio.example/desk',
    }
    const create = (access?: string) =>
      definition({
        ...binding.definition,
        program: 'async () => ({})',
        sources: [{ ...site, access }],
      })
    expect(() => create('fullControl')).toThrow('definition')
    const run = {
      report: newReport('sync'),
      target: {
        device: {
          openPage() {
            throw Error('Unexpected page access')
          },
        },
      },
      signal: new AbortController().signal,
      grants: permissions({ ...binding, definition: create() }),
    } as unknown as Run
    const forged = {
      id: 'site',
      access: 'interact',
      url: 'https://other.example',
      riskApproved: true,
    }
    for (const method of [
      'sources.read',
      'browser.get',
      'browser.goto',
      'browser.watch',
      'browser.evaluate',
      'browser.click',
    ])
      await expect(request(run, method, forged)).rejects.toThrow('permission')
    run.grants = permissions({ ...binding, definition: create('site') })
    await expect(request(run, 'browser.fill', forged)).rejects.toThrow('permission')
  })
})
