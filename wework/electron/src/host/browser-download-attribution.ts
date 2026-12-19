import { randomUUID } from 'node:crypto'
import type { DownloadItem, WebRequest } from 'electron'
import { siteAccessOrigin } from '../shared/browser-profile.js'

const agentMarker = '; x-dl=' + randomUUID() + '-'
const userMarker = '; x-dl=' + randomUUID()
type RequestOwner = 'user' | { origin: string | null; watchId?: string }

export function downloadAttribution(item: DownloadItem) {
  const disposition = item.getContentDisposition()
  if (disposition.endsWith(userMarker)) return { agent: false }
  const offset = disposition.lastIndexOf(agentMarker)
  if (offset === -1) return undefined
  const tag = disposition.slice(offset + agentMarker.length)
  return { agent: true, blocked: tag[0] !== 'a', watchId: tag.slice(1) }
}

// DownloadItem has no WebRequest id, and even onCompleted can precede will-download.
// Stamp the initiating actor on Chromium's local response. The private markers
// never go out in the request, URL or filename. Unidentified guests get no marker.
export function observeDownloadRequests(
  requests: WebRequest,
  ownerFor: (contentsId: number) => RequestOwner | undefined,
  canDownloadWithoutApproval: (origin: string) => boolean
) {
  // A user request that redirects during a later click must keep its original owner.
  const pending = new Map<number, RequestOwner | undefined>()
  const finish = ({ id }: { id: number }) => pending.delete(id)
  requests.onBeforeRequest(({ id, webContentsId, resourceType }, respond) => {
    // Chromium uses 'other' for explicit downloads and frame requests for navigation
    // responses that become downloads. Redirects retain the original request id.
    if (
      (resourceType === 'other' || resourceType === 'mainFrame' || resourceType === 'subFrame') &&
      webContentsId !== undefined &&
      !pending.has(id)
    ) {
      pending.set(id, ownerFor(webContentsId))
    }
    respond({})
  })
  requests.onErrorOccurred(finish)
  requests.onCompleted(finish)
  requests.onHeadersReceived(({ id, responseHeaders, resourceType, webContents }, respond) => {
    const owner = pending.get(id)
    if (!owner) return respond({})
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
    let suffix = userMarker
    if (owner !== 'user') {
      const { origin, watchId } = owner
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
      suffix = agentMarker + (blocked ? 'b' : 'a') + (watchId ?? '')
    }
    respond({
      responseHeaders: { ...headers, [name]: values.map(value => value + suffix) },
    })
  })
}
