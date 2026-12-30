import { createRequire, registerHooks } from 'node:module'
import { loadMobileLocalPayloadBuilders } from './mobile-local-payload-builders.mjs'

export async function connectExecutionSnapshotSocket(backendUrl, authToken, timeoutMs) {
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const socket = io(`${backendUrl}/wework-runtime`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: authToken },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout: timeoutMs,
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
      socket.connect()
    })
    return socket
  } catch (error) {
    socket.disconnect()
    throw error
  }
}

export async function loadSnapshotProjector() {
  // Isolated shards have the shared transcript bundle but no workspace dependencies.
  if (process.env.WEWORK_E2E_SOCKET_IO_CLIENT) {
    const { runtimeExecutionSnapshot } = await loadMobileLocalPayloadBuilders()
    return runtimeExecutionSnapshot
  }
  const source = new URL('../../../../packages/chat-core/src/', import.meta.url)
  // Node 24 strips TypeScript; only the package's extensionless imports need resolving.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const packageImport = context.parentURL?.startsWith(source.href)
      const relativeImport = specifier.startsWith('./') || specifier.startsWith('../')
      return nextResolve(
        packageImport && relativeImport && !specifier.endsWith('.ts')
          ? `${specifier}.ts`
          : specifier,
        context
      )
    },
  })
  try {
    return (await import(new URL('runtime-execution-snapshot.ts', source))).runtimeExecutionSnapshot
  } finally {
    hook.deregister()
  }
}
