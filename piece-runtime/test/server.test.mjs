// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspect, publish } from '../import.mjs'
import { createRuntime } from '../server.mjs'

const headers = { 'x-wegent-runtime-key': randomUUID() }
const input = { method: 'POST', headers, body: '{"first_number":12,"second_number":30}' }

async function start(t, libraryDir, marketplaceDir) {
  const server = createRuntime({
    key: headers['x-wegent-runtime-key'],
    concurrency: 1,
    libraryDir,
    marketplaceDir,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { server, origin: 'http://127.0.0.1:' + server.address().port }
}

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
