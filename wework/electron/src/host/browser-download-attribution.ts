import { randomUUID } from 'node:crypto'
import type { DownloadItem, WebRequest } from 'electron'
import { siteAccessOrigin } from '../shared/browser-profile.js'

const marker = '; x-dl=' + randomUUID() + '-'
type RequestOwner = { origin: string | null; watchId?: string }

export function agentDownload(item: DownloadItem) {
  const disposition = item.getContentDisposition()
  const offset = disposition.lastIndexOf(marker)
  if (offset === -1) return undefined
  const tag = disposition.slice(offset + marker.length)
  return { blocked: tag[0] !== 'a', watchId: tag.slice(1) }
}

// DownloadItem has no WebRequest id, and even onCompleted can precede will-download.
// Carry only a restriction on Chromium's local response, never change the request,
// URL or filename. A server-supplied disposition cannot grant any permission.
export function observeAgentDownloads(
  requests: WebRequest,
  agentPage: (contentsId: number) => { url: string; watchId?: string } | undefined,
  canDownloadWithoutApproval: (origin: string) => boolean
) {
  // A user request that redirects during a later click must keep its original owner.
  const pending = new Map<number, RequestOwner | null>()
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
      if (page === undefined) pending.set(id, null)
      else {
        const { url, watchId } = page
        const empty = !url || url === 'about:blank' || /^data:/i.test(url)
        pending.set(id, { origin: empty ? '' : siteAccessOrigin(url), watchId })
      }
    }
    respond({})
  })
  requests.onErrorOccurred(finish)
  requests.onCompleted(finish)
  requests.onHeadersReceived(({ id, responseHeaders, resourceType, webContents }, respond) => {
    const owner = pending.get(id)
    if (!owner) return respond({})
    const { origin, watchId } = owner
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
    let blocked: boolean
    try {
      blocked =
        origin === null ||
        (origin !== '' &&
          origin !== siteAccessOrigin(webContents?.getURL() ?? '') &&
          !canDownloadWithoutApproval(origin))
    } catch {
      blocked = true
    }
    const suffix = marker + (blocked ? 'b' : 'a') + (watchId ?? '')
    respond({
      responseHeaders: { ...headers, [name]: values.map(value => value + suffix) },
    })
  })
}
