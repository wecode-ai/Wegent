// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { urlToHttpOptions } from 'node:url'

const maxBytes = 1_048_576

function installFetch(policy) {
  const fetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    // Reconstruct the request without a package-provided network dispatcher.
    const { url, method, headers, body: requestBody, signal, duplex } = new Request(input, init)
    policy.admit({ ...urlToHttpOptions(new URL(url)), method, headers })
    const response = await fetch(url, {
      method,
      headers,
      body: requestBody,
      signal,
      duplex,
      redirect: 'error',
    })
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
  http.get = http.request = https.get = http2.connect = policy.deny
  https.request = (input, options, callback) => {
    const target =
      typeof input === 'string' || input instanceof URL ? urlToHttpOptions(new URL(input)) : input
    const params = { ...target, ...(typeof options === 'object' ? options : {}) }
    policy.admit(params)
    // The reviewed destination must not be replaced by a package-provided
    // agent, DNS resolver, proxy, socket or TLS identity override.
    const { hostname, method, path, headers, signal, timeout } = params
    const req = request(
      { hostname, method, path, headers, signal, timeout, agent: false, rejectUnauthorized: true },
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
  const blocked = Promise.withResolvers()
  const policy = {
    status: 0,
    blocked: blocked.promise,
    denied: false,
    deny() {
      policy.denied = true
      blocked.resolve()
      throw new Error('Request outside action policy')
    },
    get oversized() {
      return remaining < 0
    },
    consume(bytes) {
      remaining -= bytes
      if (remaining < 0) blocked.resolve()
      return remaining >= 0
    },
    admit(options) {
      const authority = new Headers(options.headers).get('host')
      if (
        !host ||
        dispatched ||
        (authority && authority !== host && authority !== host + ':443') ||
        options.hostname !== host ||
        (options.method ?? 'GET').toUpperCase() !== method ||
        (options.port && Number(options.port) !== 443) ||
        options.protocol !== 'https:' ||
        options.socketPath ||
        options.auth
      )
        policy.deny()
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
