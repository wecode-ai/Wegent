import { openConnectionPackage } from './package-worker.js'

// The supervisor grants only this package's dependency capabilities over IPC.
// No Executor or account token enters the provider process.
const pending = new Map()
let nextId = 0
function dependency(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    process.send({ type: 'dependency', id, method, params })
  })
}

const active = new Map()
let receiver

process.on('disconnect', () => {
  receiver?.dispose()
  process.exit(0)
})
process.on('message', async message => {
  if (message?.type === 'dependencyResult') {
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error('Provider dependency request failed'))
    else waiter.resolve(message.result)
    return
  }
  if (message?.type === 'cancel') {
    active.get(message.id)?.abort()
    return
  }
  if (message?.type !== 'call' || !receiver || active.has(message.id)) return
  const { id, method, providerId, input } = message
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const result = await receiver.call(method, providerId, input, controller.signal)
    if (process.connected) process.send({ type: 'result', id, result })
  } catch (error) {
    if (process.connected)
      process.send({
        type: 'result',
        id,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'connection_failed',
          message: error instanceof Error ? error.message : 'Connection provider failed',
        },
      })
  } finally {
    active.delete(id)
  }
})

try {
  receiver = await openConnectionPackage(process.argv[2], {
    inventory: () => dependency('runtime.connections.dependencies.inventory'),
    request: dependency,
  })
  process.send({ type: 'ready' })
} catch {
  // Provider startup can throw text containing private data.
  process.send({ type: 'startupError', code: 'connection_package_failed' }, () => process.exit(1))
}
