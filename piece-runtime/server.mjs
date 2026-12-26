// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { pieceInfo, toolFor, toolsFor } from './catalog.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const maxRequest = 64 * 1024
const maxResult = 540 * 1024
const failures = new Map([
  ['invalid_arguments', 422], ['invalid_request', 400], ['unauthorized', 401],
  ['forbidden', 403], ['upstream_error', 502], ['result_too_large', 502],
  ['timeout', 504], ['runtime_failure', 500],
])

function authorized(header, key) {
  const supplied = Buffer.from(header ?? '')
  return supplied.length === key.length && timingSafeEqual(supplied, key)
}

function credentials(header, info) {
  if (!info.fields.length) return header ? null : {}
  const [scheme, payload, extra] = (header ?? '').split(' ')
  if (!payload || extra !== undefined) return null
  if (scheme === 'Bearer' && info.oauth) return { token: payload }
  if (scheme !== 'WegentFields') return null
  const auth = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  if (!auth || Object.keys(auth).length !== info.fields.length) return null
  return info.fields.every(key => typeof auth[key] === 'string' && auth[key].length > 0)
    ? auth : null
}

async function readInput(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxRequest) return null
    chunks.push(chunk)
  }
  const value = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

// A slot remains occupied until the OS reports that the child and its pipes closed.
// No project, session, vendor credential or mutable module state survives a call.
function run(input, signal) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + root, '--max-old-space-size=128', 'worker.mjs',
    ], {
      cwd: root, env: { NODE_ENV: 'production' }, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks = []
    let size = 0
    let failure
    function stop(error) {
      failure ??= error
      child.kill('SIGKILL')
    }
    const abort = () => stop('timeout')
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, 20000)
    child.on('error', () => { failure = 'runtime_failure' })
    child.stdin.on('error', () => stop('runtime_failure'))
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxResult) return stop('result_too_large')
      chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (!failure && code === 0) {
        try {
          const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (answer.ok === true && Object.hasOwn(answer, 'result')) return resolve(answer)
          if (failures.has(answer.error)) failure = answer.error
        } catch {
          failure = 'runtime_failure'
        }
      }
      resolve({ ok: false, error: failure ?? 'runtime_failure' })
    })
    child.stdin.end(JSON.stringify(input))
  })
}

function respond(res, status, body) {
  if (res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

export function createRuntime({ key, concurrency = 4 }) {
  if (!/^[!-~]{32,256}$/.test(key ?? '')) throw new Error('Invalid PIECE_RUNTIME_KEY')
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 128) {
    throw new Error('Invalid PIECE_RUNTIME_CONCURRENCY')
  }
  const token = Buffer.from(key)
  let active = 0
  const server = createServer({ maxHeaderSize: 32768, requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return respond(res, 200, { ok: true })
    if (!authorized(req.headers['x-wegent-runtime-key'], token)) {
      return respond(res, 404, { error: 'not_found' })
    }
    const [, route, pieces, piece, version, name, extra] = req.url.split('/')
    const info = pieceInfo(piece)
    if (route !== 'v1' || pieces !== 'pieces' || !info || extra !== undefined) {
      return respond(res, 404, { error: 'not_found' })
    }
    if (req.method === 'GET' && version === undefined) {
      return respond(res, 200, { ...info, tools: toolsFor(piece) })
    }
    if (req.method !== 'POST' || version !== info.version || !toolFor(piece, name)) {
      return respond(res, 404, { error: 'not_found' })
    }
    if (active >= concurrency) {
      res.setHeader('Retry-After', '1')
      return respond(res, 429, { error: 'busy' })
    }
    active++
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const auth = credentials(req.headers.authorization, info)
      if (!auth) return respond(res, 401, { error: 'unauthorized' })
      const args = await readInput(req)
      if (!args) return respond(res, 400, { error: 'invalid_request' })
      if (controller.signal.aborted) return
      const answer = await run({ piece, name, auth, arguments: args }, controller.signal)
      if (answer.ok) return respond(res, 200, answer.result)
      return respond(res, failures.get(answer.error), { error: answer.error })
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : 500
      respond(res, status, { error: status === 400 ? 'invalid_request' : 'runtime_failure' })
    } finally {
      active--
    }
  })
  server.maxConnections = Math.max(64, concurrency * 4)
  server.setTimeout(26000, socket => socket.destroy())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createRuntime({
    key: process.env.PIECE_RUNTIME_KEY,
    concurrency: Number(process.env.PIECE_RUNTIME_CONCURRENCY ?? 4),
  })
  server.listen(Number(process.env.PORT ?? 8210), process.env.HOST ?? '127.0.0.1')
  process.once('SIGTERM', () => server.close())
}
