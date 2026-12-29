// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pieceInfo } from '../catalog.mjs'
import { inspect, publish } from '../import.mjs'
import { createInstaller } from '../installer.mjs'
import { createRuntime } from '../server.mjs'
import { directoryPath, readSnapshot } from '../snapshot.mjs'

const headers = { 'x-wegent-runtime-key': randomUUID() }
const input = { method: 'POST', headers, body: '{"first_number":12,"second_number":30}' }

async function start(t, libraryDir, marketplaceDir) {
  const server = createRuntime({
    key: headers['x-wegent-runtime-key'],
    concurrency: 1,
    libraryDir,
    marketplaceDir,
  })
  return listen(t, server)
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { server, origin: 'http://127.0.0.1:' + server.address().port }
}

test('personal search and resolution expose only reviewed builds, independently of admin storage', async t => {
  const libraryDir = await mkdtemp(join(tmpdir(), 'personal-market-'))
  t.after(() => rm(libraryDir, { recursive: true }))
  const installer = await createInstaller({ key: headers['x-wegent-runtime-key'], libraryDir })
  const { origin } = await listen(t, installer)
  const base = origin + '/v1/marketplace/personal/'
  const post = (action, data) =>
    fetch(base + action, { method: 'POST', headers, body: JSON.stringify(data) })
  assert.equal((await fetch(base + 'search', { method: 'POST' })).status, 404)
  const search = (query, offset = 0) => post('search', { query, offset }).then(r => r.json())
  const first = await search('')
  assert.equal(first.total, (await readSnapshot(directoryPath)).length)
  assert.equal(first.items.length, 20)
  assert.deepEqual((await search('', 7)).items.slice(0, 13), first.items.slice(7))
  const [pins] = (await search('@activepieces/piece-pinterest')).items
  assert.deepEqual(pins.tools[0].change, { path: '/items', id: '/id' })
  assert.equal(pins.fields[0].secret, true)
  for (const item of first.items.filter(item => !item.available)) {
    assert.deepEqual(item.tools, [])
    assert.deepEqual(item.fields, [])
    assert.equal(item.available, false)
  }
  const {
    items: [slack],
    total,
  } = await search('@activepieces/piece-slack')
  assert.equal(total, 1)
  assert.deepEqual(Object.keys(slack).sort(), [
    'available',
    'description',
    'fields',
    'name',
    'piece',
    'revision',
    'tools',
    'version',
  ])
  assert.equal(slack.version, pieceInfo('slack').version)
  assert.deepEqual(slack.fields, [{ key: 'token', label: 'Slack bot token', secret: true }])
  assert.deepEqual(
    slack.tools.map(tool => tool.name),
    ['slack_get_channel_info']
  )
  const pin = { piece: 'slack', version: slack.version }
  assert.deepEqual(await post('resolve', pin).then(r => r.json()), slack)
  assert.equal((await post('resolve', { ...pin, version: '0.0.0' })).status, 409)
  assert.equal((await post('resolve', { ...pin, piece: 'unreviewed-piece-for-test' })).status, 422)
  assert.equal((await post('resolve', { ...pin, host: 'untrusted.test' })).status, 422)
  assert.equal((await post('search', { query: '', offset: 0, installed: true })).status, 422)
  assert.deepEqual(await readdir(libraryDir), ['.installed'])
  assert.deepEqual(await readdir(join(libraryDir, '.installed')), [])
})

test('private installs use only pinned metadata and isolate malformed or withdrawn offers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'private-market-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personalDir = join(root, 'offers')
  const library = join(root, 'library')
  const stage = join(root, 'staged')
  const server = await createInstaller({
    key: headers['x-wegent-runtime-key'],
    libraryDir: join(root, 'market'),
    personalDir,
  })
  const { origin } = await listen(t, server)
  const post = (operation, body) =>
    fetch(origin + '/v1/marketplace/personal/' + operation, {
      ...input,
      body: JSON.stringify(body),
    })
  const search = query => post('search', { query, offset: 0 }).then(r => r.json())
  const piece = 'private-text'
  const tool = 'convert_text_to_json'
  const pkg = 'node_modules/@activepieces/piece-json'
  assert.equal((await search(piece)).total, 0)
  await mkdir(stage)
  const metadata = JSON.parse(await readFile(join(pkg, 'package.json')))
  await writeFile(
    join(stage, 'package.json'),
    JSON.stringify({
      name: '@activepieces/piece-' + piece,
      version: metadata.version,
      main: 'index.cjs',
    })
  )
  await copyFile(join(pkg, metadata.main), join(stage, 'index.cjs'))
  const selection = { ...inspect(stage).review, tools: [tool], outputs: { [tool]: ['records'] } }
  const request = { piece, version: metadata.version }
  const install = () => post('resolve', request)
  const summary = publish(stage, selection, library, personalDir, {
    [tool]: { path: '/records', id: '/key' },
  })
  const descriptor = join(personalDir, piece + '.json')
  assert.deepEqual(await readdir(personalDir), [piece + '.json'])
  await writeFile(join(personalDir, 'broken.json'), '{')
  await symlink(descriptor, join(personalDir, 'linked.json'))
  const {
    items: [offer],
  } = await search(piece)
  const installed = await install().then(r => r.json())
  assert.deepEqual(installed, { ...offer, digest: summary.digest })
  const { revision, ...item } = offer
  assert.equal(
    revision,
    createHash('sha256')
      .update(JSON.stringify({ digest: summary.digest, item }))
      .digest('hex')
  )
  assert.equal(
    offer.tools[0].title,
    JSON.parse(await readFile(descriptor)).manifest.info.tools[0].displayName
  )
  assert.deepEqual(offer.tools[0].change, { path: '/records', id: '/key' })
  const before = await readFile(descriptor)
  await writeFile(descriptor, JSON.stringify({ ...JSON.parse(before), digest: '0'.repeat(64) }))
  assert.equal((await install()).status, 409)
  publish(stage, selection, library, personalDir)
  const changed = await install().then(r => r.json())
  assert.equal(changed.digest, summary.digest)
  assert.notEqual(changed.revision, revision)
  await rm(descriptor)
  assert.equal((await search(piece)).total, 0)
  assert.equal((await install()).status, 422)
  assert.equal((await search('slack')).items[0].available, true)
})

test('a bad local mount does not interrupt online releases or mask a failed lookup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'piece-mounts-'))
  t.after(() => rm(root, { recursive: true }))
  const online = join(root, 'online')
  const offline = join(root, 'not-a-directory')
  await appendFile(offline, 'not a library')
  const { origin } = await start(t, offline, online)
  const list = origin + '/v1/releases'
  const pkg = 'node_modules/@activepieces/piece-json'
  const action = 'convert_text_to_json'
  const release = publish(pkg, { ...inspect(pkg).review, tools: [action] }, online)
  assert.deepEqual(await fetch(list, { headers }).then(r => r.json()), [release])
  const url = [list, release.digest, release.version, action].join('/')
  assert.deepEqual(await fetch(url, { ...input, body: '{"text":"42"}' }).then(r => r.json()), 42)
  assert.equal((await fetch(list + '/' + '0'.repeat(64), { headers })).status, 503)
  await rename(online, join(root, 'staged'))
  await mkdir(online)
  await rename(join(root, 'staged'), join(online, '.personal'))
  assert.equal((await fetch(list, { headers })).status, 503)
  assert.deepEqual(await fetch(url, { ...input, body: '{"text":"42"}' }).then(r => r.json()), 42)
})

test('library calls pin the reviewed actions, outputs and bytes on every replica', async t => {
  const root = await mkdtemp(join(tmpdir(), 'piece-library-'))
  t.after(() => rm(root, { recursive: true }))
  const dir = join(root, 'library')
  const first = await start(t, dir)
  const second = await start(t, dir)
  const catalog = first.origin + '/v1/releases'
  assert.equal((await fetch(catalog)).status, 404)
  assert.equal((await fetch(catalog, { headers })).status, 503)
  await mkdir(dir)
  assert.deepEqual(await fetch(catalog, { headers }).then(res => res.json()), [])

  const tool = 'convert_text_to_json'
  const pkg = 'node_modules/@activepieces/piece-json'
  const review = { ...inspect(pkg).review, tools: [tool] }
  const scalar = publish(pkg, review, dir)
  const object = publish(pkg, { ...review, outputs: { [tool]: ['allowed'] } }, dir)
  assert.notEqual(scalar.digest, object.digest)
  const detail = release => second.origin + '/v1/releases/' + release.digest
  const post = (release, text, action = tool) =>
    fetch(detail(release) + '/' + release.version + '/' + action, {
      ...input,
      body: JSON.stringify({ text }),
    })
  assert.equal((await fetch(detail(scalar))).status, 404)
  assert.equal((await post(scalar, '1', 'convert_json_to_text')).status, 404)
  assert.equal((await post({ ...scalar, version: '9.0.0' }, '1')).status, 404)
  assert.equal(await post(scalar, '"reviewed"').then(res => res.json()), 'reviewed')
  assert.equal(await post(scalar, 'false').then(res => res.json()), false)
  const data = '{"allowed":1,"private":2}'
  assert.equal((await post(scalar, data)).status, 502)
  assert.deepEqual(await post(object, data).then(res => res.json()), { allowed: 1 })

  // Even an unchanged bundle reached through a symlink must not be trusted.
  const file = join(dir, scalar.digest + '.cjs')
  await rename(file, file + '.original')
  await symlink(file + '.original', file)
  assert.equal((await post(scalar, '1')).status, 404)
  assert.deepEqual(await fetch(catalog, { headers }).then(res => res.json()), [object])
  await appendFile(join(dir, object.digest + '.cjs'), '\n')
  assert.equal((await fetch(detail(object), { headers })).status, 404)
  assert.equal((await post(object, data)).status, 404)
  await appendFile(join(dir, object.digest + '.json'), '\n')
  assert.deepEqual(await fetch(catalog, { headers }).then(res => res.json()), [])
})

test('a manifest from one replica is callable on another without a handshake', async t => {
  const first = await start(t)
  const second = await start(t)
  const base = '/v1/pieces/math-helper'
  const manifest = await fetch(first.origin + base, { headers }).then(res => res.json())
  const path = base + '/' + manifest.version + '/addition_math'
  const result = await fetch(second.origin + path, input)
  assert.equal(result.status, 200)
  assert.equal(await result.json(), 42)
  assert.equal(
    (await fetch(second.origin + path.replace(manifest.version, '0.0.0'), input)).status,
    404
  )
  assert.equal(
    (await fetch(second.origin + path.replace('addition_math', 'unknown'), input)).status,
    404
  )
  const invalid = await fetch(second.origin + path, { ...input, body: '{"auth":"private"}' })
  assert.equal(invalid.status, 422)
  assert.deepEqual(await invalid.json(), { error: 'invalid_arguments' })
})

test('the runtime and the selected piece require independent credentials', async t => {
  const { origin } = await start(t)
  const url = origin + '/v1/pieces/github'
  assert.equal((await fetch(url)).status, 404)
  const { version } = await fetch(url, { headers }).then(res => res.json())
  const denied = await fetch(url + '/' + version + '/get_issue_ai', input)
  assert.equal(denied.status, 401)
  assert.deepEqual(await denied.json(), { error: 'unauthorized' })

  const token = randomUUID()
  const fields = Buffer.from(JSON.stringify({ token })).toString('base64url')
  for (const authorization of ['Bearer ' + token, 'WegentFields ' + fields]) {
    // Cross the credential boundary, then fail schema validation before any vendor request.
    const response = await fetch(url + '/' + version + '/get_issue_ai', {
      ...input,
      headers: { ...headers, authorization },
    })
    assert.equal(response.status, 422)
    assert.deepEqual(await response.json(), { error: 'invalid_arguments' })
  }
})

test('at capacity the service refuses dispatch, remains healthy and returns its slot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'piece-discovery-'))
  t.after(() => rm(dir, { recursive: true }))
  const { origin, server } = await start(t, dir)
  const pkg = 'node_modules/@activepieces/piece-math-helper'
  const release = publish(pkg, { ...inspect(pkg).review, tools: ['addition_math'] }, dir)
  const base = origin + '/v1/pieces/math-helper'
  const { version } = await fetch(base, { headers }).then(res => res.json())
  const url = base + '/' + version + '/addition_math'
  // Hold the only slot with a partial body. No race against a fast worker.
  const admitted = once(server, 'request', { signal: AbortSignal.timeout(3000) })
  const pending = request(url, { method: 'POST', headers })
  const response = once(pending, 'response', { signal: AbortSignal.timeout(5000) })
  pending.flushHeaders()
  await admitted
  // Admin discovery has a separate bounded pool. Identical GETs share one read
  // even when every invocation slot is occupied.
  const detail = origin + '/v1/releases/' + release.digest
  const lookups = Array.from({ length: 6 }, () =>
    fetch(detail, { headers }).then(res => res.json())
  )
  const details = await Promise.all(lookups)
  const busy = await fetch(url, input)
  assert.equal(busy.status, 429)
  assert.deepEqual(await busy.json(), { error: 'busy' })
  assert.equal((await fetch(origin + '/healthz')).status, 200)
  pending.end(input.body)
  const [done] = await response
  done.resume()
  assert.equal(done.statusCode, 200)
  assert.deepEqual(
    details.map(result => result.digest),
    Array(6).fill(release.digest)
  )
  assert.equal(await fetch(url, input).then(res => res.json()), 42)
})

test('background observation leaves room for a foreground call', async t => {
  const server = createRuntime({ key: headers['x-wegent-runtime-key'], concurrency: 2 })
  const { origin } = await listen(t, server)
  const base = origin + '/v1/pieces/math-helper'
  const { version } = await fetch(base, { headers }).then(r => r.json())
  const url = base + '/' + version + '/addition_math'
  const observation = { ...headers, 'x-wegent-observation': '1' }
  const admitted = once(server, 'request', { signal: AbortSignal.timeout(3000) })
  const pending = request(url, { method: 'POST', headers: observation })
  const response = once(pending, 'response', { signal: AbortSignal.timeout(5000) })
  pending.flushHeaders()
  await admitted
  assert.equal((await fetch(url, { ...input, headers: observation })).status, 429)
  assert.equal(await fetch(url, input).then(r => r.json()), 42)
  pending.end(input.body)
  const [done] = await response
  done.resume()
  assert.equal(done.statusCode, 200)
})
