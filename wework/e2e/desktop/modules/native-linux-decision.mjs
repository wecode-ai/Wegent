import { once } from 'node:events'
import { parentPort, workerData } from 'node:worker_threads'
import { clickNativeDecision } from './native-plugin-approval.mjs'

const { pid, allow, directory, titles, sequence } = workerData
const abort = new AbortController()
try {
  const command = once(parentPort, 'message')
  parentPort.postMessage('ready')
  // Start the consent deadline together with the operation in the parent.
  const [message] = await command
  if (message === 'start') {
    parentPort.once('message', () => abort.abort())
    await clickNativeDecision(pid, allow, abort.signal, directory, { titles, sequence })
  }
} finally {
  parentPort.close()
}
