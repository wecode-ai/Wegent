import { randomUUID } from 'node:crypto'
import type { DownloadItem, WebRequest } from 'electron'
import { siteAccessOrigin } from '../shared/browser-profile.js'

const marker = '; x-dl=' + randomUUID() + '-'
type RequestOwner = 'user' | { origin: string | null; watchId?: string }

export function downloadAttribution(item: DownloadItem) {
  const disposition = item.getContentDisposition()
  const offset = disposition.lastIndexOf(marker)
  if (offset === -1) return undefined
  const value = disposition.slice(offset + marker.length)
  const separator = value.indexOf('-')
  const guestId = Number(value.slice(0, separator))
  if (separator < 1 || !Number.isSafeInteger(guestId) || guestId <= 0)
    return { agent: true, blocked: true }
  const tag = value.slice(separator + 1)
  if (tag === 'u') return { guestId, agent: false }
  return { guestId, agent: true, blocked: tag[0] !== 'a', watchId: tag.slice(1) }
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
  const pending = new Map<number, { guestId: number; owner?: RequestOwner }>()
  const finish = ({ id }: { id: number }) => pending.delete(id)
  requests.onBeforeRequest(({ id, webContentsId, resourceType }, respond) => {
    // Chromium uses 'other' for explicit downloads and frame requests for navigation
    // responses that become downloads. Redirects retain the original request id.
    if (
      (resourceType === 'other' || resourceType === 'mainFrame' || resourceType === 'subFrame') &&
      webContentsId !== undefined &&
      !pending.has(id)
    ) {
      pending.set(id, { guestId: webContentsId, owner: ownerFor(webContentsId) })
    }
    respond({})
  })
  requests.onErrorOccurred(finish)
  requests.onCompleted(finish)
  requests.onHeadersReceived(({ id, responseHeaders, resourceType, webContents }, respond) => {
    const source = pending.get(id)
    if (!source?.owner) return respond({})
    const { guestId, owner } = source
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
    let tag = 'u'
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
      tag = (blocked ? 'b' : 'a') + (watchId ?? '')
    }
    const suffix = marker + guestId + '-' + tag
    respond({
      responseHeaders: { ...headers, [name]: values.map(value => value + suffix) },
    })
  })
}
