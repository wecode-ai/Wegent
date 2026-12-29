import { IntegrationError, recoverable } from './contract'
import { evaluate } from './isolate'
import { workerRequests } from './workerRequests'

self.onmessage = ({ data }) => {
  const channel = workerRequests(message => self.postMessage(message))
  self.onmessage = event => channel.receive(event.data)
  void evaluate(data.program, data.input, channel.request).then(
    result => self.postMessage({ result }),
    error =>
      self.postMessage(
        recoverable(error) || (error instanceof IntegrationError && error.code === 'program')
          ? { error: error.code, source: error.source }
          : { error: error?.message === 'limit' ? 'limit' : 'program' }
      )
  )
}
