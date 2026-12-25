import { randomUUID } from 'node:crypto'
import { nativeImage, type WebContents } from 'electron'
import { withDebuggerSession } from './debugger-session.js'
import { tabDocumentId, type BrowserTab } from './browser-tab-directory.js'
import { evaluateIsolated } from './browser-script-evaluator.js'
import { withTimeout } from './browser-operation-timeout.js'

type Request = { id: string; documentId: string; url: string; expires: number }
const pending = new WeakMap<WebContents, Request>()
const limit = 12 * 1024 * 1024

/** Only the native image context menu can issue this one-use request. */
export function prepareDraftImage(tab: BrowserTab, url: string, notify: (id: string) => void) {
  const documentId = tabDocumentId(tab)
  return () => {
    if (
      tab.contents.isDestroyed() ||
      !tab.visible ||
      tabDocumentId(tab) !== documentId ||
      url.length > limit * 1.4
    )
      return
    const id = randomUUID()
    pending.set(tab.contents, { id, url, documentId, expires: Date.now() + 15000 })
    notify(id)
  }
}

export async function takeDraftImage(tab: BrowserTab, id: string) {
  const page = tab.contents
  const request = pending.get(page)
  if (!request || request.id !== id) throw new Error('No matching image request')
  pending.delete(page)
  const valid = () =>
    tab.visible &&
    !page.isDestroyed() &&
    tabDocumentId(tab) === request.documentId &&
    Date.now() < request.expires
  if (!valid()) throw new Error('Image request expired')
  const bytes = await withTimeout(imageBytes(page, request.url, valid), 10000, 'Image read timeout')
  if (!valid() || !bytes.length || bytes.length > limit)
    throw new Error('Invalid image or expired request')
  const image = nativeImage.createFromBuffer(bytes)
  const { width, height } = image.getSize()
  if (!width || !height || width * height > 24_000_000)
    throw new Error('Unsupported image dimensions')
  const png = image.toPNG()
  if (!png.length || png.length > limit) throw new Error('Unsupported image size')
  return {
    name: 'web-image-' + id.slice(0, 8) + '.png',
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  }
}

async function imageBytes(page: WebContents, url: string, valid: () => boolean): Promise<Buffer> {
  if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(url))
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  if (/^blob:/.test(url)) {
    const encoded = await evaluateIsolated<string>(
      page,
      `(()=>{
      const img=Array.from(document.images).find(item=>item.currentSrc===${JSON.stringify(url)})
      if(!img?.complete||!img.naturalWidth||img.naturalWidth*img.naturalHeight>24000000)return null
      const canvas=document.createElement('canvas')
      canvas.width=img.naturalWidth
      canvas.height=img.naturalHeight
      canvas.getContext('2d').drawImage(img,0,0)
      return canvas.toDataURL('image/png')
    })()`,
      valid
    )
    if (typeof encoded !== 'string' || !encoded.startsWith('data:image/png;base64,'))
      throw new Error('No rendered image')
    return Buffer.from(encoded.slice(encoded.indexOf(',') + 1), 'base64')
  }
  if (!/^https?:\/\//i.test(url)) throw new Error('Unsupported image source')
  // Read the already displayed resource. A cross-origin image must not cause a second network request.
  return withDebuggerSession(page, async session => {
    const { frameTree } = await session.sendCommand('Page.getResourceTree')
    const frames = [frameTree]
    while (frames.length) {
      const frame = frames.pop()
      if (frame.childFrames) frames.push(...frame.childFrames)
      if (
        !frame.resources.some(
          (item: { url: string; type: string; contentSize?: number }) =>
            item.type === 'Image' && item.url === url && (item.contentSize ?? 0) <= limit
        )
      )
        continue
      const response = await session.sendCommand('Page.getResourceContent', {
        frameId: frame.frame.id,
        url,
      })
      if (!response.base64Encoded || response.content.length > limit * 1.4) break
      return Buffer.from(response.content, 'base64')
    }
    throw new Error('The selected image is not available in this page')
  })
}
