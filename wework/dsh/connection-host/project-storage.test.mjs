import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectStorage, enabledPrograms, hasOpenProgramPages } from './project-storage.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const scope = hash('project')
const url = 'https://warehouse.example/ship'
const id = 'orders'
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'project-program-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = projectStorage(dir, scope)
  const definition = {
    version: 1,
    id,
    name: 'Orders',
    program: 'async()=>({})',
    actions: [{ id: 'ship', url }],
  }
  const binding = await store.mutate({
    id,
    revision: 0,
    op: 'save',
    definition,
    automatic: ['ship'],
  })
  return { dir, store, binding }
}
test('browser POST rechecks grants, binds form fields, and never repeats an uncertain write', async t => {
  const { dir, store, binding } = await setup(t)
  const post = {
    kind: 'browserPost',
    id: 'label',
    sourceId: 'catalog',
    path: '/labels',
    encoding: 'form',
    account: { selector: '#current', fromBinding: 'account' },
    fields: {
      tags: { type: 'string', required: true, array: 'brackets' },
      desk: { fromBinding: 'deskId' },
    },
    resultFields: ['code', 'data.length'],
  }
  const definition = {
    ...binding.definition,
    sources: [
      { kind: 'browser', id: 'catalog', access: 'site', url: 'https://catalog.example/list' },
    ],
    actions: [post],
  }
  const save = {
    op: 'save',
    id,
    revision: binding.revision,
    definition,
    postValues: { account: 'operator', deskId: 'A' },
    automatic: ['label'],
  }
  for (const change of [
    { path: '//other.example/post' },
    { path: '/x/../write' },
    { review: 'required' },
    { sourceId: 'missing' },
    { resultFields: ['token.length'] },
    { resultFields: ['data.id'] },
  ]) {
    await assert.rejects(
      store.mutate({ ...save, definition: { ...definition, actions: [{ ...post, ...change }] } }),
      /permission/
    )
  }
  const { revision } = await store.mutate(save)
  const proposal = (key, body = { tags: ['A&B', 'C +'], desk: 'A' }) => ({
    id,
    revision,
    payload: {
      id: 'label',
      integration: id,
      key,
      body,
      eventId: hash([scope, id, 'browserPost', 'label', key]),
    },
  })
  let sent = 0
  const send = async request => {
    sent++
    assert.equal(request.payload, 'tags%5B%5D=A%26B&tags%5B%5D=C+%2B&desk=A')
    assert.equal(request.account.expected, 'operator')
    assert.deepEqual(request.resultFields, ['code', 'data.length'])
    return { result: { httpStatus: 200, fields: { code: 0 } } }
  }
  const ordinary = () => assert.fail('Browser grants must not use ordinary URL delivery')
  for (const body of [
    { tags: ['x'], desk: 'B' },
    { tags: ['x'], desk: 'A', extra: true },
    { tags: [1], desk: 'A' },
  ]) {
    await assert.rejects(store.deliver(proposal('x', body), ordinary, send), /permission/)
  }
  await store.checkpoint({ id, revision, begin: { mode: 'sync', at: 1, outcome: 'started' } })
  const first = proposal('one')
  await assert.rejects(store.deliver(first, ordinary), /deviceCapability/)
  await assert.rejects(
    store.deliver(first, ordinary, async () => ({ notSent: true, error: 'browserAccount' })),
    /browserAccount/
  )
  assert.equal(await store.receiptStatus(first), 'none')
  await Promise.all([store.deliver(first, ordinary, send), store.deliver(first, ordinary, send)])
  assert.equal(sent, 1)
  assert.deepEqual(await store.postResult(first), {
    status: 'sent',
    httpStatus: 200,
    fields: { code: 0 },
  })
  await assert.rejects(
    store.deliver(proposal('one', { tags: ['B'], desk: 'A' }), ordinary, send),
    /conflict/
  )
  const lost = proposal('two')
  await assert.rejects(
    store.deliver(lost, ordinary, async () => {
      throw new Error('lost')
    }),
    /lost/
  )
  const reopened = projectStorage(dir, scope)
  assert.deepEqual(await reopened.postResult(lost), { status: 'pending' })
  await assert.rejects(reopened.deliver(lost, ordinary, send), /unconfirmed/)
  await assert.rejects(
    reopened.deliver({ ...lost, reviewed: 'pending' }, ordinary, send),
    /unconfirmed/
  )
  assert.equal(sent, 1)
  const manual = await store.mutate({
    ...save,
    revision,
    automatic: [],
    definition: { ...definition, actions: [{ ...post, encoding: 'json', review: 'required' }] },
  })
  const previous = { ...first, revision: manual.revision }
  await assert.rejects(store.postResult(previous), /conflict/)
  await assert.rejects(
    store.receipts({
      ...previous,
      events: [{ eventId: first.payload.eventId, digest: hash(first.payload.body) }],
    }),
    /conflict/
  )
  const third = { ...proposal('three'), revision: manual.revision }
  await assert.rejects(store.deliver(third, ordinary, send), /permission/)
  await assert.rejects(store.deliver({ ...third, reviewed: 'ready' }, ordinary, send), /permission/)
  await store.checkpoint({
    id,
    revision: manual.revision,
    begin: { mode: 'confirm', at: 2, outcome: 'started' },
  })
  await store.deliver({ ...third, reviewed: 'ready' }, ordinary, async request => {
    assert.deepEqual(JSON.parse(request.payload), third.payload.body)
    return { result: { httpStatus: 200, fields: { code: 1 } } }
  })
  await assert.rejects(store.deliver(first, ordinary, send), /changed/)
})

test('program pages stay scoped and only selected headers are read on return', async t => {
  const { dir, store, binding } = await setup(t)
  const ids = Array.from({ length: 24 }, (_, index) => 'orders' + index)
  for (const program of ids) {
    await store.mutate({
      op: 'save',
      id: program,
      revision: 0,
      definition: { ...binding.definition, id: program },
    })
  }
  const replaced = await store.list()
  const first = await store.list({ replaceCursor: replaced.cursor })
  await assert.rejects(store.list({ cursor: replaced.cursor }), /changed/)
  assert.equal(first.items.length, 24)
  assert.ok(first.cursor)
  assert.equal(hasOpenProgramPages(), true)
  const cancelled = projectStorage(dir, scope, AbortSignal.abort())
  await assert.rejects(cancelled.list({ replaceCursor: first.cursor }), { name: 'AbortError' })
  const other = projectStorage(dir, hash('another project'))
  await other.list({ replaceCursor: first.cursor })
  await assert.rejects(other.list({ cursor: first.cursor }), /changed/)
  const last = await store.list({ cursor: first.cursor })
  assert.equal(last.cursor, undefined)
  assert.equal(hasOpenProgramPages(), false)
  assert.equal(last.items.length, 1)
  const rows = [...first.items, ...last.items]
  assert.deepEqual(new Set(rows.map(row => row.definition.id)), new Set([id, ...ids]))
  await assert.rejects(store.list({ cursor: first.cursor }), /changed/)
  const selected = [rows[24], rows[0]]
  const page = await store.list({ programIds: selected.map(row => row.definition.id) })
  assert.deepEqual(page.items, selected)
})

test('only active revisions resume and a stopped watch cannot be recovered', async t => {
  const { dir, store, binding } = await setup(t)
  const owner = hash('user')
  const signal = new AbortController().signal
  const watch = {
    owner,
    scope,
    id,
    revision: binding.revision,
    interval: 15000,
    projectId: '23',
    projectStore: 'backend',
  }
  await store.watch(watch)
  assert.equal(await store.watching(watch), true)
  assert.equal(await store.watching({ ...watch, interval: 30000 }), false)
  const { owner: ignored, ...record } = watch
  assert.deepEqual(await enabledPrograms(dir, owner, signal), [record])
  const visible = { scope, entries: [watch] }
  assert.deepEqual(await enabledPrograms(dir, owner, signal, visible), [record])
  assert.deepEqual(
    await enabledPrograms(dir, owner, signal, { ...visible, scope: hash('other') }),
    []
  )
  assert.deepEqual(await enabledPrograms(dir, hash('other'), signal), [])
  await store.watch({ ...watch, interval: undefined })
  assert.equal(await store.watching(watch), false)
  assert.deepEqual(await enabledPrograms(dir, owner, signal), [])
  await store.watch(watch)
  const publication = '11111111-1111-4111-8111-111111111111'
  const saved = await store.mutate({ ...binding, id, op: 'save', publication })
  const verify = { id, op: 'get', revision: binding.revision, checkPublication: publication }
  assert.equal((await store.get(verify)).revision, saved.revision)
  await assert.rejects(store.get({ ...verify, checkPublication: 'different' }), /changed/)
  assert.deepEqual(await enabledPrograms(dir, owner, signal), [])
  await assert.rejects(store.watch(watch), /changed/)
})

test('a lost POST response stops automatic redelivery across restarts until reviewed', async t => {
  const { dir, store, binding } = await setup(t)
  const eventId = hash([scope, id, url, 'ship', '42'])
  const payload = { eventId, integration: id, id: 'ship', key: '42', body: { units: 2 } }
  const request = { id, revision: binding.revision, payload }
  await assert.rejects(
    store.deliver(request, async () => {
      throw new Error('connection lost')
    }),
    /connection lost/
  )
  const restarted = projectStorage(dir, scope)
  const unexpected = () => assert.fail('must not send a second request')
  await assert.rejects(restarted.deliver(request, unexpected), /unconfirmed/)
  await assert.rejects(
    restarted.deliver({ ...request, reviewed: 'ready' }, unexpected),
    /unconfirmed/
  )
  await assert.rejects(
    restarted.deliver(
      { ...request, reviewed: 'pending', payload: { ...payload, body: { units: 3 } } },
      unexpected
    ),
    /conflict/
  )
  await restarted.deliver({ ...request, reviewed: 'pending' }, async (_, event) =>
    assert.equal(event.eventId, eventId)
  )
  await restarted.deliver(request, unexpected)
  assert.equal(
    (await restarted.receipts({ ...request, events: [{ eventId, digest: hash(payload.body) }] }))[
      eventId
    ],
    'sent'
  )
})
test('required review survives a restart and refusal cannot become a send or a retry', async t => {
  const { dir, store, binding } = await setup(t)
  const definition = { ...binding.definition, actions: [{ id: 'ship', url, review: 'required' }] }
  const update = { id, op: 'save', revision: binding.revision, definition }
  await assert.rejects(store.mutate({ ...update, automatic: ['ship'] }), /permission/)
  const { revision } = await store.mutate(update)
  const eventId = hash([scope, id, url, 'ship', '43'])
  const payload = { eventId, integration: id, id: 'ship', key: '43', body: { units: 3 } }
  const request = { id, revision, payload }
  const unexpected = () => assert.fail('must not send a declined or unapproved event')
  await assert.rejects(store.deliver(request, unexpected), /permission/)
  await store.deliver({ ...request, reviewed: 'decline' }, unexpected)
  const cold = await import('./project-storage.js?restarted')
  const next = cold.projectStorage(dir, scope)
  await assert.rejects(next.deliver(request, unexpected), /permission/)
  assert.equal(await next.receiptStatus(request), 'declined')
  for (const reviewed of ['ready', 'pending'])
    await assert.rejects(next.deliver({ ...request, reviewed }, unexpected), /changed/)
  const changed = { ...payload, body: { units: 4 } }
  await assert.rejects(
    next.deliver({ ...request, payload: changed, reviewed: 'ready' }, unexpected),
    /conflict/
  )
})
test('permissions change atomically and invalidate a stale writer without removing valid receipts', async t => {
  const { store, binding } = await setup(t)
  const key = hash('record')
  const link = { id: 'issue', digest: hash('signature') }
  const request = { id, revision: binding.revision }
  await store.commit({ ...request, updates: { [key]: link } })
  const replacement = await store.mutate({
    ...request,
    op: 'save',
    definition: { ...binding.definition, program: 'a'.repeat(256 * 1024) },
  })
  await assert.rejects(store.commit({ ...request, updates: { [key]: link } }), /changed/)
  const [summary] = (await store.list()).items
  assert.deepEqual(summary, { definition: { id, name: 'Orders' }, revision: replacement.revision })
  assert.deepEqual((await store.list({ programIds: [id] })).items, [summary])
  assert.deepEqual((await store.list({ programIds: ['missingProgram'] })).items, [])
  assert.equal(
    (await store.get({ id, revision: summary.revision })).definition.program.length,
    256 * 1024
  )
  assert.equal(
    (await store.links({ id, revision: summary.revision, keys: [key] }))[key].id,
    link.id
  )
})

test('a failed completion cannot publish a cursor before its run report', async t => {
  const { dir, store, binding } = await setup(t)
  const request = { id, revision: binding.revision }
  const begin = { at: 1, mode: 'sync', outcome: 'started' }
  const report = { ...begin, outcome: 'complete', pending: 1, steps: ['http.orders'] }
  await store.checkpoint({ ...request, begin })
  await store.finish({ ...request, report, state: { page: 1 } })
  const restarted = projectStorage(dir, scope)
  assert.deepEqual(await restarted.checkpoint(request), { report, state: { page: 1 } })
  assert.equal((await restarted.list()).items[0].lastRun.pending, 1)
  await restarted.checkpoint({ ...request, begin: { ...begin, at: 2 } })
  await assert.rejects(restarted.finish({ ...request, report, state: { page: 2 } }), /changed/)
  const path = join(dir, 'project-sources', scope, 'records', hash(id), 'run.json')
  // Force the atomic rename of the report to fail after the new state is staged.
  await rm(path)
  await mkdir(path)
  await assert.rejects(
    restarted.finish({ ...request, report: { ...report, at: 2 }, state: { page: 2 } }),
    error => ['EISDIR', 'EPERM', 'EACCES', 'ENOTDIR'].includes(error.code)
  )
  await rm(path, { recursive: true })
  assert.deepEqual((await restarted.list()).items[0].lastRun, { ...begin, at: 2 })
  assert.deepEqual((await restarted.checkpoint(request)).state, { page: 1 })
  await restarted.finish({ ...request, report: { ...report, at: 2, outcome: 'failed' } })
  const replacement = await restarted.mutate({
    ...request,
    op: 'save',
    definition: binding.definition,
  })
  assert.deepEqual((await restarted.checkpoint({ id, revision: replacement.revision })).state, {
    page: 1,
  })
})

test('an incomplete run or a single decision cannot advance shared progress', async t => {
  const { store, binding } = await setup(t)
  const request = { id, revision: binding.revision }
  let at = 0
  for (const [mode, outcome] of [
    ['sync', 'waiting'],
    ['sync', 'failed'],
    ['review', 'stopped'],
    ['confirm', 'complete'],
    ['decline', 'declined'],
    ['retry', 'sent'],
  ]) {
    const begin = { at: ++at, mode, outcome: 'started' }
    await store.checkpoint({ ...request, begin })
    const report = { ...begin, outcome, steps: [] }
    await assert.rejects(store.finish({ ...request, report, state: { page: 2 } }), /definition/)
    assert.deepEqual((await store.checkpoint(request)).state, {})
  }
})
