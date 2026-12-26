// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { test } from 'node:test'
import { createRuntime } from '../server.mjs'

const headers = { 'x-wegent-runtime-key': randomUUID() }
const input = { method: 'POST', headers, body: '{"first_number":12,"second_number":30}' }

async function start(t) {
  const server = createRuntime({ key: headers['x-wegent-runtime-key'], concurrency: 1 })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { server, origin: 'http://127.0.0.1:' + server.address().port }
}

test('a manifest from one replica is callable on another without a handshake', async t => {
  const first = await start(t)
  const second = await start(t)
  const base = '/v1/pieces/math-helper'
  const manifest = await fetch(first.origin + base, { headers }).then(res => res.json())
  const path = base + '/' + manifest.version + '/addition_math'
  const result = await fetch(second.origin + path, input)
  assert.equal(result.status, 200)
  assert.equal(await result.json(), 42)
  assert.equal((await fetch(second.origin + path.replace(manifest.version, '0.0.0'), input)).status, 404)
  assert.equal((await fetch(second.origin + path.replace('addition_math', 'unknown'), input)).status, 404)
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
  const { origin, server } = await start(t)
  const base = origin + '/v1/pieces/math-helper'
  const { version } = await fetch(base, { headers }).then(res => res.json())
  const url = base + '/' + version + '/addition_math'
  // Hold the only slot with a partial body. No race against a fast worker.
  const admitted = once(server, 'request', { signal: AbortSignal.timeout(3000) })
  const pending = request(url, { method: 'POST', headers })
  const response = once(pending, 'response', { signal: AbortSignal.timeout(5000) })
  pending.flushHeaders()
  await admitted
  const busy = await fetch(url, input)
  assert.equal(busy.status, 429)
  assert.deepEqual(await busy.json(), { error: 'busy' })
  assert.equal((await fetch(origin + '/healthz')).status, 200)
  pending.end(input.body)
  const [done] = await response
  done.resume()
  assert.equal(done.statusCode, 200)
  assert.equal(await fetch(url, input).then(res => res.json()), 42)
})
