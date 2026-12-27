// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { packTar } from 'modern-tar'
import { listReleases } from '../library.mjs'
import { createMarketplace } from '../marketplace.mjs'
import { downloadPiece, fetchDirectory } from '../registry.mjs'

const piece = {
  name: '@activepieces/piece-example',
  displayName: 'Example',
  version: '1.2.3',
  pieceType: 'OFFICIAL',
  packageType: 'REGISTRY',
  actions: {},
}
const entry = { package: piece.name, version: piece.version, name: 'Example', description: '' }

test('directory keeps distinct official releases, including names without the piece- prefix', async t => {
  const rows = [
    piece,
    piece,
    { ...piece, version: '1.2.2' },
    { ...piece, name: '@activepieces/example' },
    { ...piece, name: '@unknown/piece-example' },
    { ...piece, name: '@activepieces/../example' },
    { ...piece, version: 'latest' },
    { ...piece, packageType: 'ARCHIVE' },
    { ...piece, pieceType: 'CUSTOM' },
    { ...piece, deprecated: true },
    { ...piece, displayName: ' ' },
    { ...piece, description: 'x'.repeat(513) },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json(rows))
  assert.deepEqual(await fetchDirectory(), [
    entry,
    { ...entry, version: '1.2.2' },
    { ...entry, package: '@activepieces/example' },
  ])
  rows.splice(0, 4)
  await assert.rejects(fetchDirectory(), /Missing Activepieces directory entries/)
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
  await assert.rejects(fetchDirectory(), /Registry response too large/)
})

const manifest = { name: piece.name, version: piece.version, main: './src/index.js' }
const source = 'throw new Error("Downloaded code must never run in the installer")'
const file = (name, body) => ({ header: { name, size: Buffer.byteLength(body) }, body })
const main = file('package/src/index.js', source)
const tarball = 'https://registry.npmjs.org/@activepieces/piece-example/-/piece-example-1.2.3.tgz'

async function mockRegistry(t) {
  const responses = { metadata: piece, pkg: manifest }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url === 'https://cloud.activepieces.com/api/v1/pieces?audience=all')
      return Response.json([piece])
    if (url === tarball) return new Response(responses.archive)
    if (url === 'https://registry.npmjs.org/@activepieces%2fpiece-example/1.2.3') {
      return Response.json({ ...responses.pkg, dist: responses.dist })
    }
    const detail = new URL(url)
    assert.equal(
      detail.origin + detail.pathname,
      'https://cloud.activepieces.com/api/v1/pieces/' + piece.name
    )
    assert.equal(detail.searchParams.get('version'), '1.2.3')
    assert.equal(detail.searchParams.get('audience'), 'all')
    assert.equal(detail.searchParams.get('locale'), 'en')
    return Response.json(responses.metadata)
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
    audience: 'both',
    classification: 'READ',
    aiMetadata: { idempotent: true },
    outputSchema: { fields: [{ key: 'title' }] },
  }
  responses.metadata = {
    ...piece,
    actions: { lookup: read, update: { ...read, name: 'update', classification: 'WRITE' } },
  }
  const market = await createMarketplace(directory)
  const query = { query: 'XaMp', offset: 0, installed: false }
  const request = { package: piece.name, version: piece.version }
  assert.deepEqual(await market('search', query), {
    total: 1,
    items: [{ ...entry, installed: false }],
  })
  const installedQuery = { ...query, installed: true }
  assert.deepEqual(await market('search', installedQuery), { total: 0, items: [] })
  await assert.rejects(market('install', { ...request, version: '1.2.2' }), { status: 409 })
  const [first, other] = await Promise.all([market('install', request), market('install', request)])
  assert.deepEqual(other, first)
  const installedResult = { total: 1, items: [{ ...entry, installed: true }] }
  assert.deepEqual(await market('search', installedQuery), installedResult)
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
  const reopened = await createMarketplace(directory)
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

test('download binds both origins and the compressed archive to the requested release', async t => {
  const responses = await mockRegistry(t)
  await assert.rejects(
    downloadPiece({ ...entry, package: '@activepieces/../a' }),
    /Invalid package identity/
  )
  const result = await downloadPiece(entry)
  assert.deepEqual(result, { bytes: Buffer.from(source), metadata: piece })
  responses.dist.tarball = 'https://example.org/other.tgz'
  await assert.rejects(downloadPiece(entry), /Unexpected tarball URL/)
  responses.dist.tarball = tarball
  responses.archive[0] ^= 1
  await assert.rejects(downloadPiece(entry), /Invalid npm package integrity/)
  responses.metadata = { ...piece, version: '1.2.4' }
  await assert.rejects(downloadPiece(entry), /Unexpected Activepieces metadata/)
  responses.metadata = { ...piece, deprecated: true }
  await assert.rejects(downloadPiece(entry), /Unexpected Activepieces metadata/)
})

test('verified archives still require unambiguous files and a matching standalone manifest', async t => {
  const responses = await mockRegistry(t)
  await responses.pack(manifest, main)
  await assert.rejects(downloadPiece(entry), /duplicate package file/)
  await responses.pack({ ...manifest, name: '@activepieces/piece-other' })
  await assert.rejects(downloadPiece(entry), /Unexpected npm package/)
  await responses.pack({ ...manifest, dependencies: { dependency: '1.0.0' } })
  await assert.rejects(downloadPiece(entry), { code: 'unsupported_bundle' })
})
