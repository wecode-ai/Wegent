import type { WebContents } from 'electron'
import { acquireDebuggerSession } from './debugger-session.js'

// A one-shot subscription on this collection window only. Chromium buffers
// the body. Keep just one matching request ID until the script consumes it.
export async function observeJson(contents: WebContents, url: URL) {
  const lease = acquireDebuggerSession(contents)
  const protocol = contents.debugger
  const max = 1024 * 1024
  let id: string | undefined
  let status = 0
  let type = ''
  let complete!: (loaded: boolean) => void
  const finished = new Promise<boolean>(resolve => {
    complete = resolve
  })
  function event(_event: Electron.Event, method: string, params: Record<string, unknown>) {
    if (!id && method === 'Network.responseReceived') {
      if (params.type !== 'Fetch' && params.type !== 'XHR') return
      const response = params.response as { mimeType: string; url: string; status: number }
      if (!/^(?:application\/json|application\/[\w.+-]+\+json)$/i.test(response.mimeType)) return
      if (!URL.canParse(response.url)) return
      const received = new URL(response.url)
      if (
        received.origin !== url.origin ||
        received.protocol !== url.protocol ||
        received.pathname !== url.pathname ||
        (url.search && received.search !== url.search)
      )
        return
      id = String(params.requestId)
      status = response.status
      type = response.mimeType
    } else if (id && params.requestId === id) {
      if (method === 'Network.loadingFinished') complete(true)
      if (method === 'Network.loadingFailed') complete(false)
    }
  }
  function close() {
    complete(false)
    protocol.off('message', event)
    lease.release()
  }
  protocol.on('message', event)
  try {
    await protocol.sendCommand('Network.enable', {
      maxTotalBufferSize: max * 2,
      maxResourceBufferSize: max,
      maxPostDataSize: 0,
    })
  } catch (error) {
    close()
    throw error
  }
  return {
    close,
    async read() {
      if (!(await finished) || !lease.isActive()) return { error: 'browser' }
      const response = await protocol.sendCommand('Network.getResponseBody', { requestId: id })
      const body = response.base64Encoded
        ? Buffer.from(response.body, 'base64').toString('utf8')
        : String(response.body)
      if (Buffer.byteLength(body) > max) return { error: 'limit' }
      return { value: { status, type, body } }
    },
  }
}
