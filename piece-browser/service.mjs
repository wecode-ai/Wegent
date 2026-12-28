// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:https'
import { busy, respond } from '../piece-runtime/protocol.mjs'
import { localListener, openChannel } from './channel.mjs'

const login = Object.freeze({ state: 'login_required' })
const readTimeout = 15_000
export class LoginRequired extends Error {}
export class OwnerMismatch extends Error {}

// A worker belongs to one owner. A login window is never exposed to a reader.
// Closing or replacing the active profile invalidates an outstanding page too.
export function personalSession(onLoginRequired) {
  let current
  let running
  const replace = next => {
    const previous = current
    current = next
    running?.abort()
    previous?.close()
  }
  async function read(operation, signal) {
    signal.throwIfAborted()
    if (!current) return login
    if (running) throw new Error('Concurrent read')
    const selected = current
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    running = controller
    try {
      const result = await selected.query(operation, lifetime)
      lifetime.throwIfAborted()
      return result
    } catch (error) {
      // Closing a replaced view can reject its query before it observes the abort.
      controller.signal.throwIfAborted()
      if (
        current === selected &&
        (error instanceof LoginRequired || error instanceof OwnerMismatch)
      ) {
        replace(undefined)
        onLoginRequired?.()
        if (error instanceof LoginRequired) return login
      }
      throw error
    } finally {
      running = undefined
    }
  }
  return { replace, read, selected: () => current }
}

// The local worker receives { key, close(), closed }. Never serialize the key.
// Call close() to revoke, reconnect for a new key, or keep the same connection
// while replacing a manually renewed browser session after login_required.
export async function connectWorker({ socketPath, profile, session }) {
  const channel = await openChannel(socketPath)
  const ready = Promise.withResolvers()
  let key
  let active
  channel.closed.then(() => {
    key = undefined
    active?.abort()
    ready.reject(new Error('Browser registration failed'))
  })
  channel.receive(message => {
    if (!key) {
      if (typeof message.key !== 'string' || !/^[a-f0-9]{64}$/.test(message.key)) {
        return channel.close()
      }
      key = message.key
      ready.resolve()
      return
    }
    if (message.cancel === true) {
      active?.abort()
      return
    }
    if (active || typeof message.query !== 'string') return channel.close()
    const operation = profile.parse(new URLSearchParams(message.query))
    active = new AbortController()
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(readTimeout)])
    const selected = session.selected()
    session
      .read(operation, signal)
      .then(
        result => {
          if (signal.aborted || (selected !== session.selected() && result !== login)) {
            channel.send({ status: 409 })
          } else {
            channel.send({ status: 200, result })
          }
        },
        error => {
          if (error instanceof OwnerMismatch) return channel.send({ status: 403 })
          channel.send({ status: selected !== session.selected() ? 409 : 502 })
        }
      )
      .finally(() => {
        active = undefined
      })
  })
  channel.send({ profile: profile.path })
  await ready.promise
  const registration = {
    closed: channel.closed,
    close() {
      key = undefined
      active?.abort()
      channel.close()
      return channel.closed
    },
  }
  return Object.defineProperty(registration, 'key', { get: () => key })
}

const fingerprint = key => createHash('sha256').update(key).digest('hex')

function keyFor(req) {
  if (req.headersDistinct.authorization?.length !== 1) return
  const match = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')
  return match && fingerprint(match[1])
}

function register(channel, profile, grants) {
  let digest
  let pending
  const worker = {
    query(query, res) {
      if (pending) return busy(res)
      const cancel = () => {
        if (pending?.res !== res || pending.deadline) return
        clearTimeout(pending.timer)
        pending.deadline = setTimeout(channel.close, 2000)
        channel.send({ cancel: true })
        respond(res, 504, { error: 'interrupted' })
      }
      const timer = setTimeout(cancel, readTimeout)
      pending = { res, timer, cancel }
      res.once('close', cancel)
      channel.send({ query })
    },
  }
  function finish(status, result) {
    const { res, timer, cancel, deadline } = pending
    pending = undefined
    clearTimeout(timer)
    clearTimeout(deadline)
    res.off('close', cancel)
    if (res.destroyed || res.writableEnded) return
    if (status === 200 && result) return respond(res, 200, result)
    if (status === 403) return respond(res, 403, { error: 'owner_mismatch' })
    if (status === 409) return respond(res, 409, { error: 'session_changed' })
    respond(res, 502, { error: 'page_unavailable' })
  }
  channel.closed.then(() => {
    if (digest) grants.delete(digest)
    if (pending) finish(409)
  })
  channel.receive(message => {
    if (!digest) {
      if (message.profile !== profile.path) return channel.close()
      const key = randomBytes(32).toString('hex')
      digest = fingerprint(key)
      grants.set(digest, worker)
      channel.send({ key })
      return
    }
    if (!pending) return channel.close()
    finish(message.status, message.result)
  })
}

// Start both listeners and return { address(), close() }. With port 0 the
// assigned loopback port is available via broker.address().port.
export async function createBroker({ tls, profile, socketPath, host = '127.0.0.1', port = 8443 }) {
  const grants = new Map()
  const server = createServer(
    {
      ...tls,
      minVersion: 'TLSv1.2',
      maxHeaderSize: 4096,
      requestTimeout: 5000,
      headersTimeout: 5000,
      keepAliveTimeout: 2000,
    },
    (req, res) => {
      if (
        req.method !== 'GET' ||
        req.url.split('?')[0] !== profile.path ||
        req.headers['transfer-encoding'] ||
        Number(req.headers['content-length'] ?? 0) !== 0
      )
        return respond(res, 404, { error: 'not_found' })
      const worker = grants.get(keyFor(req))
      if (!worker) return respond(res, 401, { error: 'unauthorized' })
      const query = new URL(req.url, 'https://internal.invalid').search
      try {
        profile.parse(new URLSearchParams(query))
      } catch {
        return respond(res, 400, { error: 'invalid_query' })
      }
      worker.query(query, res)
    }
  )
  server.maxConnections = 128
  server.setTimeout(readTimeout + 3000)
  const local = await localListener(socketPath, channel => register(channel, profile, grants))
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve))
  } catch (error) {
    await local.close()
    throw error
  }
  return {
    address: () => server.address(),
    async close() {
      const done = new Promise(resolve => server.close(resolve))
      server.closeAllConnections()
      await local.close()
      await done
    },
  }
}
