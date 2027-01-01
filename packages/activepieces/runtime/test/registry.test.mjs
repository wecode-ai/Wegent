// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { packTar } from 'modern-tar'
import { listReleases, readRelease } from '../library.mjs'
import { createMarketplace } from '../marketplace.mjs'
import { describe } from '../metadata.mjs'
import { downloadPiece, npmPackages, npmRelease } from '../registry.mjs'
import { validateRows } from '../snapshot.mjs'

const piece = { name: '@activepieces/piece-example', displayName: 'Example', version: '1.2.3' }
const entry = { package: piece.name, version: piece.version, name: 'Example', description: '' }

test('the local directory rejects ambiguous, unpinned or out-of-scope entries', () => {
  const row = {
    ...entry,
    integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
    auth: [],
    actions: [],
  }
  const other = { ...row, package: '@activepieces/example' }
  assert.deepEqual(validateRows([row, other]), [row, other])
  for (const invalid of [
    { ...row, version: '1.2.2' },
    { ...other, package: '@unknown/piece-example' },
    { ...other, package: '@activepieces/../example' },
    { ...other, version: 'latest' },
    { ...other, integrity: '' },
    { ...other, name: ' ' },
    { ...other, description: 'x'.repeat(513) },
    { ...other, actions: null },
  ])
    assert.throws(() => validateRows([row, invalid]))
  assert.throws(() => validateRows([]))
})

test('directory caps decoded response bytes even without a content length', async t => {
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(256 * 1024)
      for (let i = 0; i < 17; i++) controller.enqueue(chunk)
      controller.close()
    },
  })
  t.mock.method(globalThis, 'fetch', async () => new Response(stream))
  await assert.rejects(npmPackages(), /Registry response too large/)
})

const manifest = { name: piece.name, version: piece.version, main: './src/index.js' }
const source = 'throw new Error("Downloaded code must never run in the installer")'
const file = (name, body) => ({ header: { name, size: Buffer.byteLength(body) }, body })
const main = file('package/src/index.js', source)
const tarball = 'https://registry.npmjs.org/@activepieces/piece-example/-/piece-example-1.2.3.tgz'

async function mockRegistry(t) {
  const responses = { pkg: manifest }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    if (url === tarball) return new Response(responses.archive)
    assert.equal(url, 'https://registry.npmjs.org/@activepieces%2fpiece-example/latest')
    return Response.json({ ...responses.pkg, dist: responses.dist })
  })
  responses.pack = async (pkg, ...files) => {
    const json = file('package/package.json', JSON.stringify(pkg))
    responses.archive = gzipSync(await packTar([main, json, ...files]))
    const integrity = 'sha512-' + createHash('sha512').update(responses.archive).digest('base64')
    responses.dist = { tarball, integrity }
  }
  await responses.pack(manifest)
  return responses
}

test('concurrent installs persist offline without executing code or granting any access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'piece-marketplace-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const responses = await mockRegistry(t)
  const read = {
    name: 'lookup',
    displayName: 'Lookup',
    description: 'Get a record',
    props: {},
    run() {},
    audience: 'both',
    classification: 'READ',
    aiMetadata: { idempotent: true },
    outputSchema: { fields: [{ key: 'title' }] },
  }
  const actions = { lookup: read, update: { ...read, name: 'update', classification: 'WRITE' } }
  const metadata = describe({ ...piece, actions }, { getAction: key => actions[key] })
  const file = join(directory, 'activepieces.jsonl')
  const row = { ...entry, ...metadata, integrity: responses.dist.integrity }
  await writeFile(file, JSON.stringify(row))
  const market = await createMarketplace(directory, file)
  const query = { query: 'XaMp', offset: 0, installed: false }
  const request = { package: piece.name, version: piece.version }
  const personal = () => market('personal/search', { query: query.query, offset: 0 })
  const before = await personal()
  assert.equal(before.items[0].available, false)
  assert.deepEqual(before.items[0].tools, [])
  assert.deepEqual(await market('search', query), {
    total: 1,
    items: [{ ...entry, installed: false }],
  })
  const installedQuery = { ...query, installed: true }
  assert.deepEqual(await market('search', installedQuery), { total: 0, items: [] })
  await assert.rejects(market('install', { ...request, version: '1.2.2' }), { status: 409 })
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  const [first, other] = await Promise.all([market('install', request), market('install', request)])
  assert.deepEqual(other, first)
  assert.deepEqual(
    globalThis.fetch.mock.calls.map(call => call.arguments[0]),
    [tarball]
  )
  const installedResult = { total: 1, items: [{ ...entry, installed: true }] }
  assert.deepEqual(await market('search', installedQuery), installedResult)
  assert.deepEqual(await personal(), before)
  await assert.rejects(market('personal/resolve', { piece: 'example', version: entry.version }), {
    status: 422,
  })
  assert.deepEqual(
    first.actions.map(action => action.name),
    ['lookup']
  )
  assert.deepEqual(await listReleases(directory), [])
  const installed = join(directory, '.installed')
  const [id] = await readdir(installed)
  await rm(join(installed, id, 'bundle.cjs'))
  assert.deepEqual(await market('install', request), first)
  globalThis.fetch.mock.mockImplementation(() => {
    throw new Error('offline')
  })
  const reopened = await createMarketplace(directory, file)
  assert.deepEqual(await reopened('search', query), installedResult)
  const next = { ...row, version: '1.2.4', actions: [] }
  await writeFile(file + '.next', JSON.stringify(next))
  await rename(file + '.next', file)
  assert.deepEqual(await reopened('search', query), {
    total: 1,
    items: [{ ...entry, version: next.version, installed: false }],
  })
  assert.equal((await reopened('install', next)).problem, 'no_actions')
  assert.deepEqual(await reopened('search', installedQuery), installedResult)
  assert.deepEqual(await reopened('install', request), first)
  const publish = changes =>
    reopened('publish', {
      ...request,
      sha256: first.sha256,
      tools: ['lookup'],
      host: 'api.example.org',
      outputs: { lookup: ['title'] },
      ...changes,
    })
  await assert.rejects(publish({ sha256: '0'.repeat(64) }), { status: 409 })
  await assert.rejects(publish({ tools: ['update'] }), { status: 422 })
  await assert.rejects(publish({ outputs: { lookup: ['hidden'] } }), { status: 422 })
  await assert.rejects(publish({ host: 'http://127.0.0.1' }), { status: 422 })
  const release = await publish()
  assert.deepEqual(await listReleases(directory), [release])
  await appendFile(join(installed, id, 'bundle.cjs'), '!')
  await assert.rejects(publish(), { status: 502 })
  assert.deepEqual(await listReleases(directory), [release])
})

test('adding a trusted capability enables a non-bundled piece without an admin publish', async t => {
  const root = await mkdtemp(join(tmpdir(), 'piece-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { dist } = await mockRegistry(t)
  const catalog = join(root, 'activepieces.jsonl')
  const policy = join(root, 'personal.json')
  const action = {
    name: 'lookup',
    displayName: 'Lookup',
    description: 'Read',
    requireAuth: false,
    props: {},
  }
  const row = { ...entry, integrity: dist.integrity, auth: [], actions: [action] }
  const pin = { piece: 'example', version: row.version }
  const review = {
    ...pin,
    integrity: row.integrity,
    tools: [action.name],
    bundleSha256: createHash('sha256').update(source).digest('hex'),
  }
  await writeFile(catalog, JSON.stringify(row))
  await writeFile(policy, '[]')
  const market = await createMarketplace(root, catalog, policy)
  const item = async () =>
    (await market('personal/search', { query: 'example', offset: 0 })).items[0]
  const resolve = () => market('personal/resolve', pin)
  assert.equal((await item()).available, false)
  await assert.rejects(resolve(), { status: 422 })
  await writeFile(policy + '.next', JSON.stringify([review]))
  await rename(policy + '.next', policy)
  assert.equal((await item()).available, true)
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  const [first, second] = await Promise.all([resolve(), resolve()])
  assert.deepEqual(first, second)
  const saved = await readRelease(join(root, '.personal'), first.digest)
  assert.deepEqual(saved.bytes, Buffer.from(source))
  assert.deepEqual(await listReleases(root), [])
  assert.deepEqual(await readdir(join(root, '.installed')), [])
  const reopened = await createMarketplace(root, catalog, policy)
  assert.deepEqual(await reopened('personal/resolve', pin), first)
  await writeFile(
    catalog + '.next',
    JSON.stringify({ ...row, integrity: 'sha512-' + Buffer.alloc(64).toString('base64') })
  )
  await rename(catalog + '.next', catalog)
  assert.equal((await item()).available, false)
  await assert.rejects(resolve(), { status: 422 })
  assert.equal(globalThis.fetch.mock.callCount(), 1)
})

test('the pinned npm archive must match the local integrity and the public origin', async t => {
  const responses = await mockRegistry(t)
  await assert.rejects(
    downloadPiece({ ...entry, package: '@activepieces/../a' }),
    /Invalid package identity/
  )
  const pin = await npmRelease(entry.package)
  assert.deepEqual(await downloadPiece(pin), Buffer.from(source))
  responses.dist.tarball = 'https://example.org/other.tgz'
  await assert.rejects(npmRelease(entry.package), /Unexpected tarball URL/)
  responses.dist.tarball = tarball
  responses.archive[0] ^= 1
  await assert.rejects(downloadPiece(pin), /Invalid npm package integrity/)
  responses.pkg = { ...manifest, name: '@activepieces/piece-other' }
  await assert.rejects(npmRelease(entry.package), /Unexpected npm package/)
  responses.pkg = { ...manifest, deprecated: 'deprecated' }
  assert.equal(await npmRelease(entry.package), null)
})

test('verified archives still require unambiguous files and a matching standalone manifest', async t => {
  const responses = await mockRegistry(t)
  await responses.pack(manifest, main)
  await assert.rejects(
    downloadPiece({ ...entry, integrity: responses.dist.integrity }),
    /duplicate package file/
  )
  await responses.pack({ ...manifest, name: '@activepieces/piece-other' })
  await assert.rejects(
    downloadPiece({ ...entry, integrity: responses.dist.integrity }),
    /Unexpected npm package/
  )
  await responses.pack({ ...manifest, dependencies: { dependency: '1.0.0' } })
  await assert.rejects(downloadPiece({ ...entry, integrity: responses.dist.integrity }), {
    code: 'unsupported_bundle',
  })
})
