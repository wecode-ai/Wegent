// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import http from 'node:http'
import https from 'node:https'
import { urlToHttpOptions } from 'node:url'

const maxBytes = 1_048_576
const deny = () => {
  throw new Error('Request outside action policy')
}

function installFetch(policy) {
  const fetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input)
    policy.admit({ ...urlToHttpOptions(url), method: init.method ?? input.method })
    const response = await fetch(input, { ...init, redirect: 'error' })
    policy.status = response.status
    if (!response.body) return response
    const body = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          if (!policy.consume(chunk.byteLength)) throw new Error('Response too large')
          controller.enqueue(chunk)
        },
      })
    )
    return new Response(body, response)
  }
}

function installHttps(policy) {
  const request = https.request
  http.get = http.request = https.get = deny
  https.request = (input, options, callback) => {
    const target =
      typeof input === 'string' || input instanceof URL ? urlToHttpOptions(new URL(input)) : input
    const params = { ...target, ...(typeof options === 'object' ? options : {}) }
    policy.admit(params)
    const req = request(
      { ...params, rejectUnauthorized: true },
      typeof options === 'function' ? options : callback
    )
    req.prependOnceListener('response', response => {
      policy.status = response.statusCode
      response.on('data', chunk => {
        if (!policy.consume(chunk.length)) response.destroy(new Error('Response too large'))
      })
    })
    return req
  }
}

// Install only inside the one-call subprocess before importing a pinned piece.
// Bound both network APIs the reviewed bundles use. This supplements container
// egress controls and must not be treated as a sandbox for arbitrary npm code.
export function guardTransport(host, method = 'GET') {
  let dispatched = false
  let remaining = maxBytes
  const policy = {
    status: 0,
    get oversized() {
      return remaining < 0
    },
    consume(bytes) {
      remaining -= bytes
      return remaining >= 0
    },
    admit(options) {
      if (
        !host ||
        dispatched ||
        options.hostname !== host ||
        (options.method ?? 'GET').toUpperCase() !== method ||
        (options.port && Number(options.port) !== 443) ||
        options.protocol !== 'https:' ||
        options.socketPath ||
        options.auth
      )
        deny()
      dispatched = true
    },
  }
  // Some bundled HTTP clients assign a process-wide TLS opt-out. The child
  // keeps verification on even when those clients change their environment.
  process.env = Object.defineProperty({ ...process.env }, 'NODE_TLS_REJECT_UNAUTHORIZED', {
    get: () => '1',
    set() {},
  })
  installFetch(policy)
  installHttps(policy)
  return policy
}
