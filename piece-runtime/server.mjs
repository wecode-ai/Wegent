// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { pieceInfo, toolFor, toolsFor } from './catalog.mjs'
import { releasePath } from './library.mjs'
import { identifier } from './release-policy.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const maxRequest = 64 * 1024
const maxResult = 540 * 1024
const failures = new Map([
  ['invalid_arguments', 422],
  ['invalid_request', 400],
  ['unauthorized', 401],
  ['forbidden', 403],
  ['upstream_error', 502],
  ['result_too_large', 502],
  ['timeout', 504],
  ['runtime_failure', 500],
  ['not_found', 404],
  ['library_unavailable', 503],
])

function authorized(header, key) {
  const supplied = Buffer.from(header ?? '')
  return supplied.length === key.length && timingSafeEqual(supplied, key)
}

function credentials(header, info) {
  if (!header) return info?.fields.length ? null : { auth: {} }
  if (info && !info.fields.length) return null
  const [scheme, payload, extra] = header.split(' ')
  if (!payload || extra !== undefined) return null
  if (scheme === 'Bearer' && (!info || info.oauth))
    return { auth: { token: payload }, bearer: true }
  if (scheme !== 'WegentFields') return null
  const auth = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  if (!auth || !Object.keys(auth).length) return null
  if (
    info &&
    (Object.keys(auth).length !== info.fields.length ||
      !info.fields.every(key => typeof auth[key] === 'string' && auth[key].length > 0))
  )
    return null
  return { auth }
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

function workerArgs(directory, { digest, listing }) {
  const path = releasePath(directory, digest)
  const scripts = ['worker', 'library', 'load', 'policies', 'release-policy', 'transport']
  const files = path || listing ? scripts.map(name => root + name + '.mjs') : [root]
  if (listing) files.push(directory)
  if (path) files.push(path + '.json', path + '.cjs')
  return [
    '--permission',
    ...files.map(file => '--allow-fs-read=' + file),
    '--max-old-space-size=128',
    'worker.mjs',
    ...(path || listing ? [directory] : []),
  ]
}

// A slot remains occupied until the OS reports that the child and its pipes closed.
// No project, session, vendor credential or mutable module state survives a call.
function run(input, directory, { signal, timeout }) {
  const payload = JSON.stringify(input)
  return new Promise(resolve => {
    const child = spawn(process.execPath, workerArgs(directory, input), {
      cwd: root,
      env: { NODE_ENV: 'production' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks = []
    let size = 0
    let failure
    function stop(error) {
      failure ??= error
      child.kill('SIGKILL')
    }
    const abort = () => stop('timeout')
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, timeout)
    child.on('error', () => {
      failure = 'runtime_failure'
    })
    child.stdin.on('error', () => stop('runtime_failure'))
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxResult) return stop('result_too_large')
      chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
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
    child.stdin.end(payload)
  })
}

function respond(res, status, body) {
  if (res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

function busy(res) {
  res.setHeader('Retry-After', '1')
  return respond(res, 429, { error: 'busy' })
}

// Discovery never borrows an invocation slot. Share one serialized response
// per in-flight read only, so the next request sees a publish or withdrawal.
function discoveryPool(directory, limit) {
  if (directory && (!isAbsolute(directory) || directory.includes('*')))
    throw new Error('Invalid PIECE_LIBRARY_DIR')
  const pending = new Map()
  return async (res, digest) => {
    if (!directory) return respond(res, 200, [])
    if (!pending.has(digest)) {
      if (pending.size >= limit) return busy(res)
      const input = digest ? { digest } : { listing: true }
      const read = run(input, directory, { timeout: 6000 })
        .then(answer =>
          answer.ok
            ? { status: 200, body: Buffer.from(JSON.stringify(answer.result)) }
            : { status: failures.get(answer.error), body: { error: answer.error } }
        )
        .catch(() => ({ status: 503, body: { error: 'library_unavailable' } }))
        .finally(() => pending.delete(digest))
      pending.set(digest, read)
    }
    const { status, body } = await pending.get(digest)
    return respond(res, status, body)
  }
}

function target(req, libraryDir) {
  const [, route, collection, id, version, name, extra] = req.url.split('/')
  if (route !== 'v1' || extra !== undefined) return
  const discovery = req.method === 'GET' && version === undefined
  if (!discovery && (req.method !== 'POST' || !version || !name)) return
  if (collection === 'pieces') {
    const info = pieceInfo(id)
    if (info && (discovery || (version === info.version && toolFor(id, name))))
      return { piece: id, name }
  }
  if (collection === 'releases' && releasePath(libraryDir, id)) {
    if (discovery || (version.length <= 32 && /^\d+\.\d+\.\d+$/.test(version) && identifier(name)))
      return { digest: id, version, name }
  }
}

async function dispatch(req, res, input, libraryDir) {
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  try {
    const parsed = credentials(req.headers.authorization, pieceInfo(input.piece))
    if (!parsed) return respond(res, 401, { error: 'unauthorized' })
    Object.assign(input, parsed)
    input.arguments = await readInput(req)
    if (!input.arguments) return respond(res, 400, { error: 'invalid_request' })
    if (controller.signal.aborted) return
    const answer = await run(input, libraryDir, { signal: controller.signal, timeout: 20000 })
    if (answer.ok) return respond(res, 200, answer.result)
    return respond(res, failures.get(answer.error), { error: answer.error })
  } catch (error) {
    const status = error instanceof SyntaxError ? 400 : 500
    respond(res, status, { error: status === 400 ? 'invalid_request' : 'runtime_failure' })
  }
}

export function createRuntime({ key, concurrency = 4, libraryDir }) {
  if (!/^[!-~]{32,256}$/.test(key ?? '')) throw new Error('Invalid PIECE_RUNTIME_KEY')
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 128) {
    throw new Error('Invalid PIECE_RUNTIME_CONCURRENCY')
  }
  const token = Buffer.from(key)
  const discover = discoveryPool(libraryDir, Math.min(4, concurrency))
  let active = 0
  const server = createServer(
    { maxHeaderSize: 32768, requestTimeout: 10000, headersTimeout: 5000 },
    async (req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') return respond(res, 200, { ok: true })
      if (!authorized(req.headers['x-wegent-runtime-key'], token)) {
        return respond(res, 404, { error: 'not_found' })
      }
      if (req.method === 'GET' && req.url === '/v1/releases') return discover(res)
      const input = target(req, libraryDir)
      if (!input) return respond(res, 404, { error: 'not_found' })
      if (req.method === 'GET') {
        if (input.digest) return discover(res, input.digest)
        return respond(res, 200, { ...pieceInfo(input.piece), tools: toolsFor(input.piece) })
      }
      if (active >= concurrency) return busy(res)
      active++
      try {
        await dispatch(req, res, input, libraryDir)
      } finally {
        active--
      }
    }
  )
  server.maxConnections = Math.max(64, concurrency * 4)
  server.setTimeout(26000, socket => socket.destroy())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createRuntime({
    key: process.env.PIECE_RUNTIME_KEY,
    concurrency: Number(process.env.PIECE_RUNTIME_CONCURRENCY ?? 4),
    libraryDir: process.env.PIECE_LIBRARY_DIR,
  })
  server.listen(Number(process.env.PORT ?? 8210), process.env.HOST ?? '127.0.0.1')
  process.once('SIGTERM', () => server.close())
}
