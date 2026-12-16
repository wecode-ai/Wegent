// The project bundle contains this module, never a credential or a backend URL.
const groups = {
  data: ['get', 'put', 'delete', 'list'],
  issues: ['get', 'list', 'create', 'update', 'transition'],
  comments: ['list', 'create'],
  project: ['members', 'statuses'],
  files: ['pick', 'preview'],
  resources: ['link', 'unlink', 'listByIssue', 'listIssues'],
  agents: ['invoke'],
  actions: ['run', 'status'],
  connectors: ['invoke'],
  ui: ['openIssue', 'openAssistant', 'selectMember', 'setDirty'],
  navigation: ['setLocation'],
  events: ['subscribe', 'unsubscribe'],
}

function rpcError(message, code) {
  return Object.assign(new Error(message), { code })
}

function createSession(port, context) {
  const pending = new Map()
  const listeners = new Map()
  let closed = false
  let sequence = 0

  function finish(id, result, error) {
    const task = pending.get(id)
    if (!task) return
    pending.delete(id)
    clearTimeout(task.timeout)
    if (error) task.reject(rpcError(error.message, error.data?.code ?? error.code))
    else task.resolve(result)
  }

  function close() {
    if (closed) return
    closed = true
    port.close()
    listeners.clear()
    for (const id of pending.keys()) finish(id, null, rpcError('Session ended', 'CLOSED'))
    window.removeEventListener('pagehide', close)
  }

  port.onmessage = ({ data }) => {
    if (data?.jsonrpc !== '2.0') return
    if (data.id !== undefined) return finish(data.id, data.result, data.error)
    if (data.method === 'context.changed') Object.assign(context, data.params)
    for (const handler of listeners.get(data.method) ?? []) handler(data.params)
    if (data.method === 'session.closed') close()
  }
  port.onmessageerror = close
  window.addEventListener('pagehide', close, { once: true })

  function call(method, params = {}) {
    if (closed) return Promise.reject(rpcError('Session ended', 'CLOSED'))
    if (pending.size >= 32) return Promise.reject(rpcError('Too many requests', 'BUSY'))
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => finish(id, null, rpcError('Operation timed out: ' + method, 'TIMEOUT')),
        method === 'agents.invoke' || method === 'connectors.invoke' ? 120000 : 30000,
      )
      pending.set(id, { resolve, reject, timeout })
      try {
        port.postMessage({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        finish(id, null, error)
      }
    })
  }

  function on(method, handler) {
    if (closed) throw rpcError('Session ended', 'CLOSED')
    const handlers = listeners.get(method) ?? new Set()
    handlers.add(handler)
    listeners.set(method, handlers)
    return () => {
      handlers.delete(handler)
      if (!handlers.size) listeners.delete(method)
    }
  }

  const api = { context, call, on, close }
  for (const [group, methods] of Object.entries(groups)) {
    api[group] = Object.fromEntries(
      methods.map(name => [name, params => call(group + '.' + name, params)]),
    )
  }
  return api
}

function connect() {
  return new Promise((resolve, reject) => {
    const nonce = new URLSearchParams(window.location.hash.slice(1)).get('wegentNonce')
    if (!nonce || window.parent === window) {
      reject(rpcError('Open this app in a project workbench', 'NO_HOST'))
      return
    }
    const timeout = setTimeout(() => {
      window.removeEventListener('message', receive)
      reject(rpcError('Workbench handshake timed out', 'TIMEOUT'))
    }, 10000)
    function receive(event) {
      const data = event.data
      if (
        event.source !== window.parent ||
        data?.type !== 'wegent.workbench.connect' ||
        data.protocolMajor !== 1 ||
        data.nonce !== nonce ||
        !event.ports[0] ||
        !data.context
      )
        return
      window.removeEventListener('message', receive)
      clearTimeout(timeout)
      resolve(createSession(event.ports[0], data.context))
    }
    window.addEventListener('message', receive)
    window.parent.postMessage({ type: 'wegent.workbench.ready', protocolMajor: 1, nonce }, '*')
  })
}

let handshake
export const wegent = { ready: () => (handshake ??= connect()) }
