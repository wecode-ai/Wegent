import { openConnectionPackage } from './package-worker.js'

const active = new Map()
let receiver

process.on('disconnect', () => {
  receiver?.dispose()
  process.exit(0)
})
process.on('message', async message => {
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
  receiver = await openConnectionPackage(process.argv[2])
  process.send({ type: 'ready' })
} catch {
  // Provider startup can throw text containing private data.
  process.send({ type: 'startupError', code: 'connection_package_failed' }, () => process.exit(1))
}
