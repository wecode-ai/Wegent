import { randomUUID } from 'node:crypto'
import type { DownloadItem, WebRequest } from 'electron'
import { siteAccessOrigin } from '../shared/browser-profile.js'

// DownloadItem has no WebRequest id, and even onCompleted can precede will-download.
// Carry only a restriction on Chromium's local response, never change the request,
// URL or filename. A server-supplied disposition cannot grant any permission.
export function observeAgentDownloads(
  requests: WebRequest,
  agentPage: (contentsId: number) => string | undefined,
  canDownloadWithoutApproval: (origin: string) => boolean
) {
  const suffix = '; x-dl=' + randomUUID()
  const blocked = suffix + '-blocked'
  const pending = new Map<number, string | null>()
  const finish = ({ id }: { id: number }) => pending.delete(id)
  requests.onBeforeRequest(({ id, webContentsId, resourceType }, respond) => {
    // Chromium uses 'other' for explicit downloads and frame requests for navigation
    // responses that become downloads. Redirects retain the original request id.
    if (
      (resourceType === 'other' || resourceType === 'mainFrame' || resourceType === 'subFrame') &&
      webContentsId !== undefined &&
      !pending.has(id)
    ) {
      const page = agentPage(webContentsId)
      if (page !== undefined) {
        const empty = !page || page === 'about:blank' || /^data:/i.test(page)
        pending.set(id, empty ? '' : siteAccessOrigin(page))
      }
    }
    respond({})
  })
  requests.onErrorOccurred(finish)
  requests.onCompleted(finish)
  requests.onHeadersReceived(({ id, responseHeaders, resourceType, webContents }, respond) => {
    const origin = pending.get(id)
    if (origin === undefined) return respond({})
    const headers = responseHeaders ?? {}
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-disposition')
    if (!key && resourceType !== 'other') {
      const contentType = Object.keys(headers).find(name => name.toLowerCase() === 'content-type')
      if (contentType && /^text\/html(?:\s*;|$)/i.test(headers[contentType][0])) return respond({})
    }
    const name = key ?? 'Content-Disposition'
    const values = headers[name] ?? ['inline']
    // An explicit download can outlive its initiating page. Never transfer a new
    // page's approval to the old one, or expose the old origin in the response.
    let marker = suffix
    try {
      if (
        origin === null ||
        (origin &&
          origin !== siteAccessOrigin(webContents?.getURL() ?? '') &&
          !canDownloadWithoutApproval(origin))
      )
        marker = blocked
    } catch {
      marker = blocked
    }
    respond({
      responseHeaders: { ...headers, [name]: values.map(value => value + marker) },
    })
  })
  return (item: DownloadItem) => {
    const disposition = item.getContentDisposition()
    if (disposition.endsWith(blocked)) return 'blocked'
    return disposition.endsWith(suffix) ? 'agent' : undefined
  }
}
