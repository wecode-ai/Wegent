// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { identity, indexDirectory } from './directory.mjs'
import { compileReview, createCatalog, publishRelease } from './import.mjs'
import { readBounded, readRelease, readVerified } from './library.mjs'
import { MAX_BUNDLE_BYTES } from './load.mjs'
import { personalDirectory } from './personal.mjs'
import { bundledDirectory, directoryPath } from './snapshot.mjs'
import { checkIdentity, names } from './release-policy.mjs'
import { downloadPiece, validIdentity, validListing } from './registry.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const maxCatalog = 768 * 1024

export class MarketplaceError extends Error {
  constructor(status) {
    super('Marketplace request rejected')
    this.status = status
  }
}

export function statusOf(error) {
  if (error instanceof MarketplaceError) return error.status
  if (
    error.code === 'ENOSPC' ||
    error.code === 'EDQUOT' ||
    error.message === 'Release library full'
  )
    return 507
  return 502
}

function requireValid(condition, status = 422) {
  if (!condition) throw new MarketplaceError(status)
}

// Only persist the small public listing. The verified bundle and the
// selected snapshot's inspection result are bound to the same npm digest.
function listing({ package: name, version, name: label, description }) {
  return { package: name, version, name: label, description }
}

function prepare(entry) {
  const { version, name, description, auth, actions } = entry
  const piece = entry.package.slice('@activepieces/piece-'.length)
  if (!entry.package.startsWith('@activepieces/piece-')) return { problem: 'unsupported_bundle' }
  checkIdentity(piece, version)
  const review = { piece, version, tools: [] }
  const catalog = createCatalog(review, { name, description, auth, actions })
  catalog.auth = catalog.auth.filter(choice => !choice.unsupported)
  if (!catalog.actions.length) return { problem: 'no_actions' }
  if (!catalog.auth.length) {
    catalog.actions = catalog.actions.filter(action => !action.requireAuth)
    if (!catalog.actions.length) return { problem: 'unsupported_auth' }
  }
  return { catalog }
}

function detail({ entry, catalog, problem }) {
  const base = { package: entry.package, version: entry.version, name: entry.name }
  if (problem) return { ...base, problem, sha256: '', actions: [], auth: [] }
  return {
    ...base,
    sha256: catalog.review.bundleSha256,
    auth: catalog.auth.map(({ type, displayName }) => ({ type, display_name: displayName })),
    actions: catalog.actions.map(action => ({
      name: action.name,
      display_name: action.displayName,
      description: action.description ?? '',
      require_auth: action.requireAuth,
      outputs: action.outputs ?? [],
    })),
  }
}

function selection(catalog, request) {
  const { auth, tools, host, method, outputs } = request
  requireValid(catalog.review.bundleSha256 === request.sha256, 409)
  requireValid(names(tools) && tools.length && outputs && typeof outputs === 'object')
  const actions = new Map(catalog.actions.map(action => [action.name, action]))
  for (const name of tools) {
    const action = actions.get(name)
    requireValid(action && action.requireAuth === !!auth)
    if (!host && !Object.hasOwn(outputs, name)) continue
    requireValid(names(outputs[name]) && outputs[name].length)
    if (action.outputs?.length) {
      const allowed = new Set(action.outputs)
      requireValid(outputs[name].every(key => allowed.has(key)))
    }
  }
  requireValid(host || (!auth && !method))
  try {
    return compileReview(catalog, {
      ...catalog.review,
      tools,
      auth: auth && { type: auth.type, displayName: auth.display_name },
      host,
      method,
      outputs,
    })
  } catch {
    throw new MarketplaceError(422)
  }
}

// A complete installation is one immutable directory. Renaming a staged
// directory cannot overwrite a nonempty winner, even across replicas.
async function persist(root, path, entry, catalog, bytes) {
  const data = Buffer.from(JSON.stringify(catalog))
  requireValid(data.length <= maxCatalog, 502)
  const staged = await mkdtemp(join(root, '.stage-'))
  try {
    await writeFile(join(staged, 'bundle.cjs'), bytes, { flush: true })
    await writeFile(join(staged, 'catalog.json'), data, { flush: true })
    await writeFile(
      join(staged, 'entry.json'),
      JSON.stringify({ entry, hash: sha256(data), installedAt: Date.now() }),
      {
        flush: true,
      }
    )
    await rename(staged, path)
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error
    // Never change a version's pin. A second publisher may repair missing
    // files only if the complete catalog (including the code hash) matches.
    requireValid((await lstat(path)).isDirectory(), 502)
    const existing = await readEntry(path, sha256(identity(entry)))
    requireValid(existing.hash === sha256(data), 409)
    for (const file of ['catalog.json', 'bundle.cjs']) {
      try {
        await link(join(staged, file), join(path, file))
      } catch (failure) {
        if (failure.code !== 'EEXIST') throw failure
      }
    }
  } finally {
    await rm(staged, { recursive: true, force: true })
  }
}

async function readEntry(path, id) {
  const bytes = await readBounded(join(path, 'entry.json'), 4096)
  const { entry, hash, installedAt } = JSON.parse(bytes)
  requireValid(validIdentity(entry.package, entry.version) && sha256(identity(entry)) === id, 502)
  requireValid(validListing(entry.name, entry.description), 502)
  requireValid(/^[a-f0-9]{64}$/.test(hash), 502)
  requireValid(Number.isSafeInteger(installedAt), 502)
  return { entry, hash, installedAt }
}

async function load(path, id) {
  const { entry, hash, installedAt } = await readEntry(path, id)
  const catalog = JSON.parse(await readVerified(join(path, 'catalog.json'), hash, maxCatalog))
  const { piece, version, bundleSha256 } = catalog.review
  requireValid('@activepieces/piece-' + piece === entry.package && version === entry.version, 502)
  requireValid(/^[a-f0-9]{64}$/.test(bundleSha256), 502)
  const bytes = await readVerified(join(path, 'bundle.cjs'), bundleSha256, MAX_BUNDLE_BYTES)
  return { entry, catalog, bytes, installedAt }
}

// Only publish jobs run the CLI's blocking fsync and hard-link transaction.
// The installer caps these jobs independently of downloads and search.
function publishInWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./publish-worker.mjs', import.meta.url), {
      workerData,
      env: {},
      execArgv: [],
    })
    worker.once('message', ({ release, status }) =>
      release ? resolve(release) : reject(new MarketplaceError(status))
    )
    worker.once('error', reject)
    worker.once('exit', () => reject(new MarketplaceError(502)))
  })
}

export async function publishInstalled({ library, path, id, request }) {
  const { catalog, bytes } = await load(path, id)
  return publishRelease(bytes, selection(catalog, request), library)
}

// Installed versions are immutable. Refresh only the delta after another
// installer publishes to this volume, and never read a bundle to search.
function localDirectory(root) {
  let lastChange
  let entries = new Map()
  let index
  let refresh = Promise.resolve()

  // Keep installation order stable across restarts and multiple writers.
  const order = (a, b) =>
    a.installedAt - b.installedAt || identity(a.entry).localeCompare(identity(b.entry))

  async function reconcile() {
    const { mtimeNs } = await stat(root, { bigint: true })
    if (mtimeNs === lastChange) return index
    const ids = (await readdir(root)).filter(id => /^[0-9a-f]{64}$/.test(id))
    const next = new Map()
    const missing = []
    for (const id of ids) {
      if (entries.has(id)) next.set(id, entries.get(id))
      else missing.push(id)
    }
    for (let i = 0; i < missing.length; i += 8) {
      const batch = missing.slice(i, i + 8)
      const reads = await Promise.allSettled(batch.map(id => readEntry(join(root, id), id)))
      for (const [offset, item] of reads.entries()) {
        if (item.status === 'fulfilled') next.set(batch[offset], item.value)
      }
    }
    entries = new Map([...next].sort((a, b) => order(a[1], b[1])))
    const sorted = Array.from(entries.values())
    newest = sorted.at(-1)
    index = indexDirectory(
      sorted.map(value => value.entry),
      true
    )
    lastChange = mtimeNs
    return index
  }

  let newest
  return {
    get() {
      refresh = refresh.then(reconcile, reconcile)
      return refresh
    },
    async added(id, { entry, installedAt }) {
      if (!index || entries.has(id)) return
      const { mtimeNs, nlink } = await stat(root, { bigint: true })
      const item = { entry, installedAt }
      // One directory per installed version plus "." and "..". A concurrent
      // writer or a filesystem without directory link counts needs a rescan.
      if (nlink !== BigInt(entries.size + 3) || (newest && order(newest, item) >= 0)) return
      entries.set(id, item)
      index.add(entry)
      newest = item
      lastChange = mtimeNs
    },
  }
}

async function search(index, root, { query, offset, installed }) {
  const page = index.search(query, offset)
  const items = await Promise.all(
    page.items.map(async entry => {
      if (installed) return { ...entry, installed: true }
      try {
        const info = await lstat(join(root, sha256(identity(entry))))
        return { ...listing(entry), installed: info.isDirectory() }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return { ...listing(entry), installed: false }
      }
    })
  )
  return { total: page.total, items }
}

export async function createMarketplace(
  library,
  snapshotPath = directoryPath,
  reviewPath,
  personalDir
) {
  const root = join(library, '.installed')
  await mkdir(root, { recursive: true })
  const directory = bundledDirectory(snapshotPath)
  const personal = personalDirectory(directory, reviewPath, personalDir)
  const privateLibrary = join(library, '.personal')
  const local = localDirectory(root)
  const pending = new Map()

  // All members share one immutable publication per policy. Never add
  // personal downloads to either administrative installation index.
  async function ensureRelease({ entry, digest, release }) {
    if (!(await readRelease(privateLibrary, digest))) {
      const bytes = await downloadPiece(entry)
      requireValid(sha256(bytes) === release.bundleSha256, 409)
      const saved = await publishInWorker({ library: privateLibrary, release, bytes })
      requireValid(saved.digest === digest, 502)
    }
  }

  function share(key, operation) {
    if (!pending.has(key))
      pending.set(
        key,
        operation().finally(() => pending.delete(key))
      )
    return pending.get(key)
  }

  async function install(request, path, id) {
    try {
      return detail(await load(path, id))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const entry = (await directory()).byId.get(identity(request))
    requireValid(entry, 409)
    if (entry.problem) return detail({ entry, problem: entry.problem })
    const { catalog, problem } = prepare(entry)
    if (problem) return detail({ entry, problem })
    let bytes
    try {
      bytes = await downloadPiece(entry)
    } catch (error) {
      if (error.code === 'unsupported_bundle') return detail({ entry, problem: error.code })
      throw error
    }
    catalog.review.bundleSha256 = sha256(bytes)
    await persist(root, path, listing(entry), catalog, bytes)
    const saved = await load(path, id)
    await local.added(id, saved)
    return detail(saved)
  }

  return async (operation, request) => {
    if (operation === 'personal/resolve') {
      const { piece, version } = request
      requireValid(Object.keys(request).length === 2 && typeof version === 'string')
      const offer = (await personal()).offers.get(piece)
      requireValid(offer)
      requireValid(version === offer.item.version, 409)
      if (!offer.digest) return offer.item
      if (offer.current) requireValid(await offer.current().catch(() => false), 409)
      else await share('personal/' + offer.digest, () => ensureRelease(offer))
      return { ...offer.item, digest: offer.digest }
    }
    if (operation === 'search' || operation === 'personal/search') {
      const { offset, query } = request
      requireValid(typeof query === 'string' && query.length <= 100)
      requireValid(Number.isSafeInteger(offset) && offset >= 0)
      if (operation === 'personal/search') {
        requireValid(Object.keys(request).length === 2)
        const { total, items } = (await personal()).search(query, offset)
        return { total, items: items.map(entry => entry.item) }
      }
      requireValid(typeof request.installed === 'boolean')
      return search(request.installed ? await local.get() : await directory(), root, request)
    }
    requireValid(validIdentity(request.package, request.version))
    const id = sha256(identity(request))
    const path = join(root, id)
    if (operation === 'install') return share(id, () => install(request, path, id))
    requireValid(operation === 'publish', 404)
    return publishInWorker({ library, path, id, request })
  }
}
