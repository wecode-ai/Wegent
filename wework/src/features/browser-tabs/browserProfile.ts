import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type {
  BrowserBookmark,
  BrowserDisplayOptions,
  BrowserRule,
} from '../../../electron/src/shared/browser-profile'
import type { BrowserDownloadRecord } from '../../../electron/src/shared/browser-download'
export * from '../../../electron/src/shared/browser-profile'

export function profileCommand<T>(operation: string, params: Record<string, unknown> = {}) {
  return invokeDesktopHost<T>('browser.profile', { operation, ...params })
}

export const browserDisplay = createAsyncResource(
  'browser/display',
  () => profileCommand<BrowserDisplayOptions>('display'),
  { refreshOnSubscribe: true }
)
export const bookmarkBar = createAsyncResource(
  'browser/bookmark-bar',
  () => profileCommand<BrowserBookmark[]>('bookmarks', { limit: 16 }),
  { refreshOnSubscribe: true }
)

export async function updateBrowserDisplay(patch: Partial<BrowserDisplayOptions>) {
  const next = await profileCommand<BrowserDisplayOptions>('setDisplay', { patch })
  browserDisplay.update(() => next)
  return next
}

export async function saveBookmark(bookmark: Partial<BrowserBookmark>) {
  const saved = await profileCommand<BrowserBookmark>('saveBookmark', { bookmark })
  if (bookmarkBar.hasSubscribers()) void bookmarkBar.reload()
  return saved
}
export async function removeBookmark(id: string) {
  await profileCommand('removeBookmark', { id })
  if (bookmarkBar.hasSubscribers()) void bookmarkBar.reload()
}

// Only mounted lists need to refresh after a clear in this or another browser window.
// Keep progress notifications off the download history query path.
export function createBrowserListResource<T>(
  kind: 'permissions' | 'downloads' | 'bookmarks',
  key: string,
  load: () => Promise<T>
) {
  const resource = createAsyncResource(key, load, { refreshOnSubscribe: kind !== 'bookmarks' })
  if (kind === 'bookmarks') return resource
  return {
    ...resource,
    subscribe(listener: () => void) {
      const stop = subscribeDesktopHostEvents(event => {
        if (event.type !== 'browser.event') return
        if (kind === 'downloads') {
          if (event.payload.type !== 'download') return
          const change = event.payload.payload as { cleared?: boolean } | undefined
          if (!change?.cleared) return
        } else if (event.payload.type !== 'site-rules-cleared') return
        resource.update(() => undefined)
        void resource.reload()
      })
      const unsubscribe = resource.subscribe(listener)
      return () => {
        unsubscribe()
        stop()
      }
    },
  }
}

export const setSiteRule = (rule: BrowserRule) => profileCommand<BrowserRule[]>('setRule', { rule })
export interface DownloadCursor {
  time: number
  id: string
}
export function searchDownloads(text: string, before?: DownloadCursor) {
  return invokeDesktopHost<{ entries: BrowserDownloadRecord[]; next: DownloadCursor | null }>(
    'browser.searchDownloads',
    { text, before }
  )
}
