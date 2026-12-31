import { useState, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Bookmark, Camera, Printer, SlidersHorizontal } from 'lucide-react'
import { TransientNotice } from '@/components/common/TransientNotice'
import type { ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { browserDisplay, DEFAULT_BROWSER_DISPLAY, siteOrigin } from './browserProfile'
import { BrowserDialog } from './BrowserDialog'
import { BookmarkBar, BookmarkPage } from './BrowserBookmarkEditor'
import { BrowserSiteRules } from './BrowserSiteRules'
import { tracePermissionDialog } from './browserPermissionDiagnostics'

interface ToolOptions {
  active: boolean
  documentId?: string
  url?: string | null
  label: string
  title?: string | null
  bookmarkRequest?: { id: number; url: string; documentId?: string } | null
  open: (url: string) => void
}
export function useBrowserPageTools({
  active,
  documentId,
  url,
  label,
  title,
  bookmarkRequest = null,
  open,
}: ToolOptions) {
  const { t } = useTranslation('common')
  const [dialog, setDialog] = useState<{
    kind: 'bookmark' | 'site'
    url: string
    documentId?: string
  } | null>(null)
  const [dismissedBookmarkRequest, setDismissedBookmarkRequest] = useState(0)
  const [notice, setNotice] = useState<'copied' | 'failed' | null>(null)
  if (dialog && (dialog.url !== url || dialog.documentId !== documentId)) {
    if (import.meta.env.VITE_WEWORK_E2E === 'true' && dialog.kind === 'site') {
      // Concurrent renders can be abandoned. Only a detach confirms removal.
      tracePermissionDialog('invalidate-attempt', {
        active,
        urlChanged: dialog.url !== url,
        documentChanged: dialog.documentId !== documentId,
      })
    }
    setDialog(null)
  }
  const { data } = useSyncExternalStore(
    active ? browserDisplay.subscribe : subscribeIdleResource,
    active ? browserDisplay.getSnapshot : getIdleResourceSnapshot
  )
  const display = data ?? DEFAULT_BROWSER_DISPLAY
  const origin = url ? siteOrigin(url) : null
  const validDialog =
    dialog && dialog.url === url && dialog.documentId === documentId ? dialog : null
  const activeDialog =
    validDialog ??
    (bookmarkRequest &&
    bookmarkRequest.id > dismissedBookmarkRequest &&
    bookmarkRequest.url === url &&
    bookmarkRequest.documentId === documentId &&
    url &&
    origin
      ? { kind: 'bookmark' as const, url }
      : null)
  const close = () => {
    if (import.meta.env.VITE_WEWORK_E2E === 'true' && dialog?.kind === 'site')
      tracePermissionDialog('close-request', { active })
    setDialog(null)
    if (bookmarkRequest && bookmarkRequest.id > dismissedBookmarkRequest) {
      setDismissedBookmarkRequest(bookmarkRequest.id)
    }
  }
  const run = (command: 'print' | 'copyScreenshot') => {
    void invokeDesktopHost('browser.' + command, { label }).then(
      () => {
        if (command === 'copyScreenshot') setNotice('copied')
      },
      error => {
        console.error('[Wework] Browser page tool failed:', command, error)
        setNotice('failed')
      }
    )
  }
  const items: ActionMenuItem[] = [
    {
      label: t('workbench.browser_bookmark_add'),
      icon: Bookmark,
      testId: 'workspace-browser-bookmark-item',
      disabled: !origin,
      onSelect: () => {
        if (url) setDialog({ url, documentId, kind: 'bookmark' })
      },
    },
    {
      label: t('workbench.browser_site_title'),
      icon: SlidersHorizontal,
      testId: 'workspace-browser-site-item',
      disabled: !origin,
      onSelect: () => {
        if (url) setDialog({ url, documentId, kind: 'site' })
      },
    },
    {
      label: t('workbench.browser_profile_print'),
      icon: Printer,
      testId: 'workspace-browser-print-item',
      disabled: !url,
      onSelect: () => run('print'),
    },
    {
      label: t('workbench.browser_profile_copy_image'),
      icon: Camera,
      testId: 'workspace-browser-copy-image-item',
      disabled: !url,
      onSelect: () => run('copyScreenshot'),
    },
  ]
  return {
    items,
    fullUrl: display.fullUrl,
    content: active && (
      <>
        {(display.bookmarks === 'always' ||
          (display.bookmarks === 'newTab' && (!url || url === 'about:blank'))) && (
          <BookmarkBar open={open} />
        )}
        {origin && activeDialog?.url === url && activeDialog?.kind === 'site' && (
          <BrowserDialog
            id="browser-permissions-dialog"
            title={t('workbench.browser_site_title')}
            onClose={close}
          >
            <p className="mb-3 break-all text-sm text-text-secondary">{origin}</p>
            <BrowserSiteRules key={origin} origin={origin} />
          </BrowserDialog>
        )}
        {url && activeDialog?.url === url && activeDialog.kind === 'bookmark' && (
          <BookmarkPage key={url} url={url} title={title} close={close} />
        )}
        {notice && (
          <TransientNotice
            message={
              notice === 'copied'
                ? t('workbench.browser_profile_copied')
                : t('workbench.browser_profile_action_error')
            }
            tone={notice === 'copied' ? 'success' : 'error'}
            onClear={() => setNotice(null)}
          />
        )}
      </>
    ),
  }
}
