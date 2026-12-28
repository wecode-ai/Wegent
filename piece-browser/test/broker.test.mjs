// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { join } from 'node:path'
import { test } from 'node:test'
import { approvals } from '../profiles/approvals.mjs'
import {
  connectWorker,
  createBroker,
  LoginRequired,
  OwnerMismatch,
  personalSession,
} from '../service.mjs'

async function certificate(root) {
  const certFile = join(root, 'test.pem')
  const keyFile = join(root, 'test.key')
  const config = join(root, 'config')
  await writeFile(
    config,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=ext',
      '[dn]',
      '[ext]',
      'subjectAltName=IP:127.0.0.1',
    ].join('\n')
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-nodes',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-config',
      config,
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' }
  )
  return { cert: await readFile(certFile), key: await readFile(keyFile) }
}

test(
  'one HTTPS endpoint isolates workers, credentials, cancellation and reauthentication',
  {
    timeout: 12_000,
  },
  async t => {
    const root = await mkdtemp('/tmp/wegent-broker-')
    let broker
    t.after(async () => {
      await broker?.close()
      await rm(root, { recursive: true, force: true })
    })
    const socketPath = join(root, 'broker.sock')
    const tls = await certificate(root)
    const profile = approvals
    const options = { tls, profile, socketPath, port: 0 }
    await chmod(root, 0o770)
    await assert.rejects(createBroker(options), /protected broker directory/)
    await chmod(root, 0o700)
    broker = await createBroker(options)
    const register = session => connectWorker({ profile, socketPath, session })
    const query = (key, extra = '') =>
      new Promise((resolve, reject) => {
        const path = profile.path + '?status=pending&page=1' + extra
        const opts = {
          host: '127.0.0.1',
          port: broker.address().port,
          ca: tls.cert,
          path,
          headers: { authorization: 'Bearer ' + key },
          signal: AbortSignal.timeout(2500),
        }
        get(opts, res => {
          let data = ''
          res.on('data', chunk => {
            data += chunk
          })
          res.on('end', () => resolve([res.statusCode, JSON.parse(data)]))
        }).on('error', reject)
      })
    const first = personalSession()
    const second = personalSession()
    const [a, b] = await Promise.all([register(first), register(second)])
    const key = a.key
    assert(key && b.key && key !== b.key)
    assert(!JSON.stringify(a).includes(key))
    assert.equal((await query(randomBytes(32).toString('hex')))[0], 401)
    assert.equal((await query(key, '&owner=other'))[0], 400)
    assert.equal((await query(key, '&url=https://other.invalid/'))[0], 400)
    const select = value => ({ query: async () => value, close() {} })
    const ready = value => ({ state: 'ready', rows: [[value]] })
    const login = [200, { state: 'login_required' }]
    assert.deepEqual(await query(key), login)
    second.replace(select(ready('second')))
    const started = Promise.withResolvers()
    const cancelled = Promise.withResolvers()
    first.replace({
      async query(_, signal) {
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
        started.resolve()
        await cancelled.promise
        return ready('late')
      },
      close() {},
    })
    const pending = query(key)
    await started.promise
    assert.equal((await query(key))[0], 429)
    assert.deepEqual(await query(b.key), [200, ready('second')])
    await a.close()
    await cancelled.promise
    assert.deepEqual(await pending, [409, { error: 'session_changed' }])
    const renewed = await register(first)
    assert(renewed.key && renewed.key !== key)
    assert.equal((await query(key))[0], 401)
    const reading = Promise.withResolvers()
    const page = Promise.withResolvers()
    first.replace({
      query() {
        reading.resolve()
        return page.promise
      },
      close() {
        page.reject(new Error('Page closed'))
      },
    })
    const interrupted = query(renewed.key)
    await reading.promise
    first.replace(select(ready('first')))
    assert.deepEqual(await interrupted, [409, { error: 'session_changed' }])
    assert.deepEqual(await query(renewed.key), [200, ready('first')])
    first.replace({
      async query() {
        throw new Error('Page unavailable')
      },
      close() {},
    })
    assert.deepEqual(await query(renewed.key), [502, { error: 'page_unavailable' }])
    first.replace({
      async query() {
        throw new LoginRequired()
      },
      close() {},
    })
    assert.deepEqual(await query(renewed.key), login)
    assert.equal(first.selected(), undefined)
    assert.deepEqual(await query(b.key), [200, ready('second')])
    first.replace(select(ready('confirmed')))
    assert.deepEqual(await query(renewed.key), [200, ready('confirmed')])
    first.replace({
      async query() {
        throw new OwnerMismatch()
      },
      close() {},
    })
    assert.equal((await query(renewed.key))[0], 403)
    assert.deepEqual(await query(renewed.key), login)
    await renewed.close()
    assert.deepEqual(await query(b.key), [200, ready('second')])
    await b.close()
  }
)
