import { mkdir, opendir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

import { postGrant, preparePost } from './project-post.js'

const queues = new Map()
// Only immutable per-revision grants are cached. Recheck the small active header for every request.
const grants = new Map()

function grantIndex({ definition, automatic = [], postValues }) {
  check(Array.isArray(automatic), 'permission')
  const enabled = new Set(automatic)
  const index = new Map()
  let sources
  for (const action of definition.actions ?? []) {
    const { id, url, review, kind } = action
    check(!index.has(slug(id)))
    check(review === undefined || review === 'required')
    check(!review || !enabled.has(id), 'permission')
    if (kind === 'browserPost') {
      sources ??= new Map(definition.sources?.map(source => [source.id, source]))
      check(typeof definition.program === 'string' && sources.size === definition.sources?.length)
      const post = postGrant(action, sources, postValues)
      index.set(id, {
        url: kind,
        post,
        grant: hash([post.target, action.fields]),
        automatic: enabled.has(id),
      })
    } else {
      check(kind === undefined && typeof url === 'string' && url)
      index.set(id, { url, automatic: enabled.has(id) })
    }
  }
  for (const id of enabled) check(index.has(id), 'permission')
  return index
}

function remember(path, index) {
  if (!index.size) return
  if (grants.size >= 8) grants.delete(grants.keys().next().value)
  grants.set(path, index)
}
export function check(condition, code = 'definition') {
  if (!condition) throw Object.assign(new Error(code), { integrationCode: code })
}
export function hashKey(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
function slug(value) {
  check(typeof value === 'string' && /^[a-zA-Z][\w-]{0,63}$/.test(value))
  return value
}
async function read(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}
async function write(path, value, limit) {
  const json = JSON.stringify(value)
  if (limit !== undefined) check(json.length <= limit)
  const tmp = path + '.' + randomUUID()
  try {
    await writeFile(tmp, json, { flag: 'wx', mode: 0o600 })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}
async function serial(dir, action) {
  const prev = queues.get(dir)
  const current = Promise.resolve(prev)
    .catch(() => {})
    .then(action)
  queues.set(dir, current)
  try {
    return await current
  } finally {
    if (queues.get(dir) === current) queues.delete(dir)
  }
}
async function batch(signal, values, operation) {
  const result = {}
  for (let offset = 0; offset < values.length; offset += 8) {
    signal?.throwIfAborted()
    await Promise.all(
      values.slice(offset, offset + 8).map(async key => {
        check(hashKey(key))
        const value = await operation(key)
        if (value) result[key] = value
      })
    )
  }
  return result
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function watchFolder(root, owner) {
  check(hashKey(owner), 'permission')
  return join(root, 'project-watches', owner)
}

// This small index enumerates enabled programs only. Scripts and cursors stay in the version store.
async function watchKeys(dir) {
  try {
    return (await readdir(dir)).filter(hashKey)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export async function enabledPrograms(root, owner, signal, selection) {
  const dir = watchFolder(root, owner)
  const keys = selection
    ? selection.entries.map(({ id, revision }) => hash([selection.scope, slug(id), revision]))
    : await watchKeys(dir)
  const restored = await batch(signal, keys, async key => {
    try {
      const record = await read(join(dir, key), null)
      if (!record || key !== hash([record.scope, record.id, record.revision])) return
      const store = projectStorage(root, record.scope, signal)
      await store.active(record)
      return record
    } catch {
      signal.throwIfAborted()
      // Isolate damaged or replaced installations during account startup.
    }
  })
  return Object.values(restored)
}

export async function clearProgramWatch(root, body) {
  if (!body.owner) return
  const dir = watchFolder(root, body.owner)
  await rm(join(dir, hash([body.scope, slug(body.id), body.revision])), { force: true })
}

const pageSize = 24
const readers = new Map()

export function hasOpenProgramPages() {
  return readers.size > 0
}

// Only a partially listed directory needs a handle. Never retain contents, programs or grants.
function closeReader(cursor) {
  const reader = readers.get(cursor)
  if (!reader) return
  readers.delete(cursor)
  clearTimeout(reader.expiry)
  void reader.dir.close().catch(() => {})
}

async function headerKeys(path, cursor, signal) {
  let dir
  const keys = []
  if (cursor) {
    const reader = readers.get(cursor)
    check(reader && reader.dir.path === path, 'changed')
    clearTimeout(reader.expiry)
    readers.delete(cursor)
    dir = reader.dir
    keys.push(reader.first)
  } else {
    try {
      dir = await opendir(path)
    } catch (error) {
      if (error.code === 'ENOENT') return { keys }
      throw error
    }
  }
  try {
    for (;;) {
      signal?.throwIfAborted()
      const entry = await dir.read()
      if (!entry) return { keys }
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue
      const key = entry.name.slice(0, -5)
      if (keys.length < pageSize) {
        keys.push(key)
        continue
      }
      const next = randomUUID()
      if (readers.size >= 32) closeReader(readers.keys().next().value)
      const expiry = setTimeout(closeReader, 5 * 60_000, next)
      expiry.unref()
      readers.set(next, { dir, first: key, expiry })
      dir = undefined
      return { keys, cursor: next }
    }
  } finally {
    await dir?.close()
  }
}

/** Bindings and cursors are device local. Project contents use the normal collaboration APIs. */
export function projectStorage(root, scope, signal) {
  check(hashKey(scope))
  const dir = join(root, 'project-sources', scope)
  const records = id => join(dir, 'records', hash(slug(id)))
  const file = id => join(dir, hash(slug(id)) + '.json')
  const stateFile = (id, alternate) =>
    join(records(id), alternate ? 'state-alt.json' : 'state.json')
  function summary({ definition, revision, lastRun }) {
    return lastRun ? { definition, revision, lastRun } : { definition, revision }
  }
  async function list({ programIds, cursor, replaceCursor } = {}) {
    if (programIds !== undefined) {
      check(Array.isArray(programIds) && programIds.length <= pageSize && !cursor)
    }
    const page = programIds
      ? { keys: programIds.map(id => hash(slug(id))) }
      : await headerKeys(dir, cursor, signal)
    try {
      const rows = await batch(signal, page.keys, async key => {
        const row = await read(join(dir, key + '.json'), null)
        if (!row) return
        check(hash(slug(row.definition.id)) === key, 'changed')
        return summary(row)
      })
      signal?.throwIfAborted()
      if (replaceCursor && readers.get(replaceCursor)?.dir.path === dir) closeReader(replaceCursor)
      return { items: page.keys.map(key => rows[key]).filter(Boolean), cursor: page.cursor }
    } catch (error) {
      closeReader(page.cursor)
      throw error
    }
  }
  async function active(body) {
    const item = await read(file(body.id), null)
    signal?.throwIfAborted()
    check(item && item.revision === body.revision && item.definition.id === body.id, 'changed')
    return item
  }
  async function watching({ owner, id, revision, interval, projectId, projectStore }) {
    const path = join(watchFolder(root, owner), hash([scope, slug(id), revision]))
    return serial(records(id), async () => {
      const item = await read(path, null)
      return (
        !!item &&
        item.scope === scope &&
        item.id === id &&
        item.revision === revision &&
        item.interval === interval &&
        item.projectId === projectId &&
        item.projectStore === projectStore
      )
    })
  }
  async function watch(body) {
    const { id, revision, interval, owner, projectId, projectStore } = body
    const folder = watchFolder(root, owner)
    return serial(records(id), async () => {
      if (interval == null) return clearProgramWatch(root, body)
      await active(body)
      check(Number.isSafeInteger(interval) && interval >= 1000 && interval <= 2147483647)
      check(typeof projectId === 'string' && projectId.length > 0 && projectId.length <= 256)
      check(projectStore === 'local' || projectStore === 'backend')
      await mkdir(folder, { recursive: true, mode: 0o700 })
      signal?.throwIfAborted()
      await write(join(folder, hash([scope, id, revision])), {
        scope,
        id,
        revision,
        interval,
        projectId,
        projectStore,
      })
    })
  }
  function content(id, revision) {
    check(Number.isSafeInteger(revision))
    return join(records(id), revision + '.program.json')
  }
  async function forget(id, revision) {
    const path = content(id, revision)
    grants.delete(path)
    await rm(path, { force: true })
  }
  async function get(body) {
    const checkPublication = body.op === 'get' && body.checkPublication
    const item = checkPublication ? await read(file(body.id), null) : await active(body)
    check(item?.definition?.id === body.id, 'changed')
    const value = await read(content(body.id, item.revision), null)
    check(value?.revision === item.revision, 'changed')
    if (checkPublication) check(value.publication === checkPublication, 'changed')
    return value
  }
  async function mutate(body, commit = publish => publish()) {
    const id = slug(body.id)
    return serial(records(id), async () => {
      signal?.throwIfAborted()
      const previous = await read(file(id), null)
      check((previous?.revision ?? 0) === body.revision, 'changed')
      if (body.op === 'remove') {
        check(previous, 'changed')
        await rm(file(id))
        await forget(id, previous.revision)
        // Preserve idempotency receipts across reinstalls. A new program never inherits a cursor.
        await Promise.all([false, true].map(slot => rm(stateFile(id, slot), { force: true })))
        await rm(join(records(id), 'run.json'), { force: true })
        return null
      }
      const def = body.definition
      check(def?.id === id && def.version === 1 && typeof def.name === 'string' && def.program)
      check(
        typeof body.model === 'undefined' ||
          (typeof body.model === 'string' && body.model.length <= 512)
      )
      check(
        body.modelLabel === undefined ||
          (typeof body.modelLabel === 'string' && body.modelLabel.length <= 128)
      )
      check(JSON.stringify(def).length <= 512 * 1024)
      const index = grantIndex(body)
      const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1)
      check(
        body.publication === undefined ||
          (typeof body.publication === 'string' && /^[a-f0-9-]{36}$/.test(body.publication))
      )
      const item = {
        definition: def,
        revision,
        ...(body.publication ? { publication: body.publication } : {}),
        mcp: body.mcp,
        model: body.model,
        modelLabel: body.modelLabel,
        automatic: body.automatic,
        postValues: body.postValues,
        installation: body.installation,
      }
      await mkdir(records(id), { recursive: true, mode: 0o700 })
      await commit(async () => {
        const target = content(id, revision)
        signal?.throwIfAborted()
        await write(target, item)
        try {
          signal?.throwIfAborted()
          await write(file(id), {
            revision,
            definition: { id, name: def.name },
            alternate: previous?.alternate,
          })
        } catch (error) {
          await rm(target, { force: true })
          throw error
        }
      })
      remember(content(id, revision), index)
      if (previous) await forget(id, previous.revision)
      return item
    })
  }
  // Keep the list index small. A missing completion entry is observable after a crash.
  function header({ at, mode, outcome, error, pending = 0 }) {
    check(Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000)
    check(['sync', 'review', 'confirm', 'retry', 'decline'].includes(mode))
    check(
      ['started', 'complete', 'waiting', 'sent', 'declined', 'failed', 'stopped'].includes(outcome)
    )
    check(error === undefined || (typeof error === 'string' && error.length <= 32))
    check(Number.isSafeInteger(pending) && pending >= 0)
    return { at, mode, outcome, error, ...(pending && { pending }) }
  }
  function publish(id, { revision, definition, alternate }, lastRun) {
    return write(file(id), { revision, definition, alternate, lastRun })
  }
  async function checkpoint(body) {
    return serial(records(body.id), async () => {
      const item = await active(body)
      const dir = records(body.id)
      if (body.begin) {
        const lastRun = header(body.begin)
        check(lastRun.outcome === 'started')
        await publish(body.id, item, lastRun)
        return { state: await read(stateFile(body.id, item.alternate), {}) }
      }
      const [state, report] = await Promise.all([
        read(stateFile(body.id, item.alternate), {}),
        item.lastRun && read(join(dir, 'run.json'), null),
      ])
      const current =
        report &&
        report.at === item.lastRun?.at &&
        report.mode === item.lastRun?.mode &&
        report.outcome === item.lastRun?.outcome
      return { state, report: current ? report : undefined }
    })
  }
  async function finish(body) {
    return serial(records(body.id), async () => {
      const item = await active(body)
      const { state, report } = body
      const lastRun = header(report)
      check(
        item.lastRun?.outcome === 'started' &&
          item.lastRun.at === lastRun.at &&
          item.lastRun.mode === lastRun.mode,
        'changed'
      )
      check(
        lastRun.outcome !== 'started' && Array.isArray(report.steps) && report.steps.length <= 128
      )
      if (state !== undefined) {
        check(
          (lastRun.mode === 'sync' || lastRun.mode === 'review') &&
            lastRun.outcome === 'complete' &&
            state &&
            typeof state === 'object' &&
            !Array.isArray(state)
        )
        // Publish the cursor and outcome together via a single atomic index rename.
        // Until then, even after a crash, the active slot still holds the prior cursor.
        item.alternate = !item.alternate
        await write(stateFile(body.id, item.alternate), state, 512 * 1024)
      }
      await write(join(records(body.id), 'run.json'), report, 32768)
      signal?.throwIfAborted()
      await publish(body.id, item, lastRun)
      return null
    })
  }
  async function links(body) {
    await active(body)
    check(Array.isArray(body.keys))
    return batch(signal, body.keys, async key => {
      const link = await read(join(records(body.id), key + '.json'), null)
      return link && { id: link.id, digest: link.digest }
    })
  }
  async function commit(body) {
    return serial(records(body.id), async () => {
      await active(body)
      await batch(signal, Object.keys(body.updates), async key => {
        const path = join(records(body.id), key + '.json')
        const link = body.updates[key]
        check(link && hashKey(link.digest) && typeof link.id === 'string' && link.id.length <= 128)
        const prior = await read(path, null)
        check(!prior || prior.id === link.id, 'conflict')
        await write(path, { id: link.id, digest: link.digest })
      })
      return null
    })
  }
  function receipt(id, key) {
    check(hashKey(key))
    return join(records(id), 'event-' + key + '.json')
  }
  async function receipts(body) {
    const installed = await active(body)
    let destinations
    check(Array.isArray(body.events))
    const index = new Map(body.events.map(event => [event.eventId, event.digest]))
    return batch(signal, [...index.keys()], async key => {
      const prior = await read(receipt(body.id, key), null)
      check(!prior || prior.digest === index.get(key), 'conflict')
      if (prior?.grant) {
        // A changed account or destination cannot inherit a successful send, even after reinstall.
        destinations ??= installedGrants(body.id, installed.revision)
        check((await destinations).get(prior.action)?.grant === prior.grant, 'conflict')
      }
      return prior?.status
    })
  }
  async function installedGrants(id, revision) {
    const path = content(id, revision)
    let index = grants.get(path)
    if (!index) {
      const item = await read(path, null)
      check(item?.revision === revision && item.definition?.id === id, 'changed')
      index = grantIndex(item)
      remember(path, index)
    }
    return index
  }
  async function destinationFor(body) {
    const { definition, revision, lastRun } = await active(body)
    const event = body.payload
    const index = await installedGrants(body.id, revision)
    const destination = index.get(event.id)
    check(
      destination && typeof event.key === 'string' && event.key.trim() && event.key.length <= 256,
      'permission'
    )
    const eventId = hash([scope, definition.id, destination.url, event.id, event.key])
    return { destination, eventId, lastRun }
  }
  async function receiptStatus(body) {
    const { eventId, destination } = await destinationFor(body)
    const entry = await read(receipt(body.id, eventId), null)
    check(!entry || entry.grant === destination.grant, 'conflict')
    return entry?.status ?? 'none'
  }
  async function postResult(body) {
    const { destination, eventId } = await destinationFor(body)
    check(destination.post, 'permission')
    const entry = await read(receipt(body.id, eventId), null)
    check(!entry || entry.grant === destination.grant, 'conflict')
    return { status: entry?.status ?? 'none', ...entry?.result }
  }
  async function deliver(body, send, browserPost) {
    return serial(records(body.id), async () => {
      const event = body.payload
      const { destination, eventId, lastRun } = await destinationFor(body)
      check(event.integration === body.id && event.eventId === eventId, 'permission')
      const reviewed = body.reviewed
      check(
        reviewed === 'ready' ||
          reviewed === 'pending' ||
          reviewed === 'decline' ||
          (reviewed === undefined && destination.automatic),
        'permission'
      )
      const path = receipt(body.id, event.eventId)
      const prior = await read(path, null)
      const digest = hash(event.body)
      const { post, grant } = destination
      const signature = post ? { digest, grant, action: event.id } : { digest }
      check(!prior || (prior.digest === digest && prior.grant === grant), 'conflict')
      if (reviewed === 'decline') {
        check(!prior, 'changed')
        await write(path, { ...signature, status: 'declined' })
        return null
      }
      check(prior?.status !== 'declined', 'changed')
      if (prior?.status === 'sent') return null
      // A normal confirmation cannot double as permission to retry a lost response.
      if (prior) check(reviewed === 'pending', 'unconfirmed')
      else check(reviewed !== 'pending', 'changed')
      if (post) {
        // A connection loss after dispatch can never authorize a second POST.
        check(!prior, 'unconfirmed')
        check(browserPost, 'deviceCapability')
        check(
          lastRun?.outcome === 'started' &&
            (reviewed === 'ready'
              ? lastRun.mode === 'confirm'
              : ['sync', 'review'].includes(lastRun.mode)),
          'permission'
        )
        const request = preparePost(post, event.body)
        request.batch = hash([scope, body.id, body.revision, lastRun.at, event.id, grant])
        request.keepPage = body.keepPage === true && reviewed === undefined
        signal?.throwIfAborted()
        await write(path, { ...signature, status: 'pending' })
        if (signal?.aborted) {
          await rm(path)
          signal.throwIfAborted()
        }
        const response = await browserPost(request, signal)
        if (response?.notSent === true) {
          await rm(path)
          check(false, response.error === 'browserAccount' ? 'browserAccount' : 'browserBlocked')
        }
        check(response?.result, 'unconfirmed')
        await write(path, { ...signature, status: 'sent', result: response.result })
      } else {
        await write(path, { digest, status: 'pending' })
        await send(destination.url, event)
        await write(path, { digest, status: 'sent' })
      }
      return null
    })
  }
  return {
    list,
    watch,
    watching,
    get,
    active,
    mutate,
    withProgram: (id, operation) => serial(records(id), operation),
    links,
    commit,
    checkpoint,
    finish,
    deliver,
    receiptStatus,
    postResult,
    receipts,
  }
}
