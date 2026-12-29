let bridgeHandler = null

export function setGitBridgeHandler(handler) {
  bridgeHandler = handler
}

export class ExecutorRuntimeClient {
  static fromEnvironment() {
    if (!bridgeHandler) {
      const error = new Error('Executor runtime bridge is not configured')
      error.code = 'runtime_not_configured'
      throw error
    }
    return new ExecutorRuntimeClient()
  }

  async start() {}

  async stop() {}

  request(method, params, _timeoutMs, requestId, options) {
    if (!bridgeHandler) {
      const error = new Error('Executor runtime bridge is not configured')
      error.code = 'runtime_not_configured'
      throw error
    }
    return bridgeHandler(method, params, {
      requestId,
      signal: options?.signal,
    })
  }
}
