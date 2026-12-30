import { parentPort, workerData } from 'node:worker_threads'
import { evaluate } from '../../packages/collaboration/src/project-integrations/isolate.ts'
import { IntegrationError } from '../../packages/collaboration/src/project-integrations/contract.ts'
import { workerRequests } from '../../packages/collaboration/src/project-integrations/workerRequests.ts'

const { request: call, receive } = workerRequests(message => parentPort.postMessage(message))
parentPort.on('message', receive)
try {
  const result = await evaluate(workerData.program, workerData.input, call)
  parentPort.postMessage({ result })
} catch (error) {
  const code =
    error instanceof IntegrationError
      ? error.code
      : error?.message === 'limit'
        ? 'limit'
        : 'program'
  parentPort.postMessage({
    error: code,
    source: error instanceof IntegrationError ? error.source : undefined,
  })
} finally {
  parentPort.off('message', receive)
}
