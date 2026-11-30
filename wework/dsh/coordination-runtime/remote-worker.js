import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { CoordinationRuntime } from './runtime.js'

const startupCodes = {
  delivery: 'runtime_delivery_unavailable',
  owner_lock: 'owner_lock_unavailable',
  executor_negotiation: 'executor_negotiation_failed',
}
let startupStage = 'delivery'
try {
  const [clientPath, lifecyclePath, lockPath] = process.argv.slice(2)
  const { acquireRemoteConnectionLock, watchRemoteConnectionParent } = await import(
    pathToFileURL(lifecyclePath)
  )
  watchRemoteConnectionParent()
  startupStage = 'owner_lock'
  await acquireRemoteConnectionLock(process.env.WEWORK_CONNECTION_LOCK_EXECUTABLE, lockPath)
  startupStage = 'delivery'
  const { ExecutorRuntimeClient } = await import(pathToFileURL(clientPath))
  const { decodeResponse } = await import(
    pathToFileURL(join(dirname(clientPath), 'local-endpoint-transport.js'))
  )
  const transport = new EventEmitter()
  transport.start = async () => {
    transport.lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    transport.lines.on('line', line => {
      try {
        transport.emit('message', decodeResponse(JSON.parse(line)))
      } catch {
        transport.emit('transportError', new Error('Invalid coordination response'))
      }
    })
    transport.lines.once('close', () => transport.emit('close'))
  }
  transport.send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
  transport.stop = async () => transport.lines?.close()
  const executor = new ExecutorRuntimeClient({ transport })
  startupStage = 'executor_negotiation'
  await executor.start()
  const runtime = new CoordinationRuntime(executor, {
    onError(error) {
      console.error('[wework-coordination] processing failed', {
        code: error.code ?? 'coordination_unavailable',
      })
    },
  })
  await runtime.start({ personalOnly: true })
  console.error('[wework-coordination] remote worker ready')
} catch {
  console.error('[wework-coordination] remote worker failed to start', {
    stage: startupStage,
    code: startupCodes[startupStage],
  })
  process.exit(1)
}
