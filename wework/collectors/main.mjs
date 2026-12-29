import { createInterface } from 'node:readline'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createFileSecureStorage } from '../dsh/connection-runtime/email-storage.js'
import { acquireRemoteConnectionLock } from '../dsh/connection-host/remote-lifecycle.js'
import { IntegrationError } from '../../packages/collaboration/src/project-integrations/contract.ts'
import { hasStagedGrants } from '../dsh/connection-host/project-mcp.js'
import { transfers } from './frames.mjs'
import { createCollectorService } from './service.mjs'

const [root, accountKey, userId, executor] = process.argv.slice(2)
if (!root || !/^[a-f0-9]{64}$/.test(accountKey) || !/^[1-9]\d*$/.test(userId))
  throw new Error('Invalid device identity')
const lifetime = new AbortController()
const pending = new Map()

function send(value) {
  const payload = JSON.stringify(value)
  if (Buffer.byteLength(payload) > 3 * 1024 * 1024) throw new IntegrationError('limit')
  process.stdout.write(payload + '\n')
}
function effect(operation, signal) {
  signal.throwIfAborted()
  if (pending.size >= 32) throw new IntegrationError('busy')
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    function abort() {
      if (!pending.delete(id)) return
      send({ cancel: id })
      reject(signal.reason)
    }
    pending.set(id, message => {
      signal.removeEventListener('abort', abort)
      pending.delete(id)
      if (message.error) reject(new IntegrationError(message.error))
      else resolve(message.result)
    })
    signal.addEventListener('abort', abort, { once: true })
    try {
      send({ effect: id, operation })
    } catch (error) {
      signal.removeEventListener('abort', abort)
      pending.delete(id)
      reject(error)
    }
  })
}
await mkdir(root, { recursive: true, mode: 0o700 })
await acquireRemoteConnectionLock(executor, join(root, '.collector.lock'))
const context = {
  root,
  accountKey,
  userId,
  account: lifetime.signal,
  locks: new Set(),
  effect,
  notify: wake => send({ wake }),
  vault: createFileSecureStorage(join(root, 'protected')).scope('project-mcp'),
}
const service = createCollectorService(context)
const frames = transfers()
let running = 0
let recovering = true
let idle
function scheduleIdle() {
  clearTimeout(idle)
  if (running || recovering) return
  idle = setTimeout(() => {
    if (
      pending.size ||
      context.locks.size ||
      frames.active() ||
      hasStagedGrants() ||
      service.active()
    ) {
      scheduleIdle()
      return
    }
    // Rust owns the mailbox. It will keep us alive if another command was already sent.
    send({ idle: true })
  }, 45_000)
  idle.unref()
}
const input = createInterface({ input: process.stdin, terminal: false })
input.once('close', () => {
  lifetime.abort()
  service.close()
  process.exit(0)
})
async function dispatch(message) {
  const { id, projectId, op, body } = message
  running++
  clearTimeout(idle)
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(55000)])
  try {
    if (op === 'upload') {
      frames.upload(projectId, body)
      send({ id, result: null })
    } else if (op === 'chunk') {
      send({ id, result: frames.chunk(projectId, body) })
    } else {
      const request = frames.consume(projectId, op, body)
      const result = await service.dispatch(projectId, op, request, signal)
      process.stdout.write(frames.response(projectId, id, result) + '\n')
    }
  } catch (error) {
    const code =
      error instanceof IntegrationError
        ? error.code
        : (error?.integrationCode ?? 'deviceUnavailable')
    send({ id, error: code })
  } finally {
    running--
    scheduleIdle()
  }
}

input.on('line', line => {
  const message = JSON.parse(line)
  if (message.effect) pending.get(message.effect)?.(message)
  else void dispatch(message)
})
// Recovery is independent of the desktop and of the current settings view.
void service
  .restore()
  .catch(() => process.stderr.write('Collector recovery unavailable\n'))
  .finally(() => {
    recovering = false
    scheduleIdle()
  })
