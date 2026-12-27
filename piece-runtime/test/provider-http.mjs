// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

// Only the external HTTP boundary is simulated. The worker and all published
// vendor SDKs use their normal action code, with no real accounts or sockets.
import assert from 'node:assert/strict'
import https from 'node:https'
import { Readable, Writable } from 'node:stream'

const { url, method, status, response, authorization, responseSize } = JSON.parse(
  process.env.PROVIDER_EXCHANGE
)
const headers = { 'content-type': 'application/json' }

function respond(actualUrl, actualMethod, actualHeaders) {
  assert.equal(new URL(actualUrl).origin + new URL(actualUrl).pathname, url)
  assert.equal(actualMethod, method)
  assert.equal(new Headers(actualHeaders).get('authorization'), authorization)
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '1')
  return JSON.stringify(responseSize ? { body: 'x'.repeat(responseSize) } : response)
}

globalThis.fetch = async (input, init) => {
  assert.equal(init.redirect, 'error')
  const body = respond(input.url ?? input, init.method ?? 'GET', init.headers)
  return new Response(body, { status, headers })
}

https.request = (options, callback) => {
  assert.equal(options.rejectUnauthorized, true)
  const request = new Writable({
    write(_chunk, _encoding, done) {
      done()
    },
  })
  request.setTimeout = request.setNoDelay = request.setSocketKeepAlive = () => request
  request.getHeader = name => new Headers(options.headers).get(name)
  request.abort = () => request.destroy()
  if (callback) request.once('response', callback)
  request.on('finish', () => {
    const url = 'https://' + options.hostname + options.path
    const result = respond(url, options.method ?? 'GET', options.headers)
    const stream = Readable.from([Buffer.from(result)])
    Object.assign(stream, {
      statusCode: status,
      rawHeaders: ['Content-Type', 'application/json'],
      statusMessage: 'OK',
      headers,
      req: request,
      complete: true,
    })
    request.emit('response', stream)
  })
  return request
}
