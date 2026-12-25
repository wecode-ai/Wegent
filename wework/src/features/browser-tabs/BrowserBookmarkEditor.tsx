import { useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Bookmark } from 'lucide-react'
import { BrowserDialog } from './BrowserDialog'
import { RetryBrowserResource } from './BrowserSiteRules'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  bookmarkBar,
  profileCommand,
  removeBookmark,
  saveBookmark,
  type BrowserBookmark,
} from './browserProfile'

export function BookmarkBar({ open }: { open: (url: string) => void }) {
  const { t } = useTranslation('common')
  const { data, status } = useSyncExternalStore(bookmarkBar.subscribe, bookmarkBar.getSnapshot)
  if (status === 'error') return <RetryBrowserResource retry={bookmarkBar.reload} />
  if (!data?.length) return null
  return (
    <nav
      aria-label={t('workbench.browser_bookmark_bar')}
      data-testid="browser-bookmark-bar"
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1 scrollbar-none"
    >
      {data.map(item => (
        <Button
          key={item.id}
          variant="ghost"
          size="sm"
          className="max-w-44 shrink-0"
          title={item.folder ? `${item.folder} · ${item.url}` : item.url}
          data-testid={'browser-bookmark-open-' + item.id}
          onClick={() => open(item.url)}
        >
          <Bookmark className="size-3.5 shrink-0" />
          <span className="truncate">{item.title}</span>
        </Button>
      ))}
    </nav>
  )
}
export function BookmarkPage({
  url,
  title,
  close,
}: {
  url: string
  title?: string | null
  close: () => void
}) {
  const { t } = useTranslation('common')
  const [resource] = useState(() =>
    createAsyncResource('browser/bookmark', () =>
      profileCommand<BrowserBookmark | null>('bookmark', { url })
    )
  )
  const { data, status } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  return (
    <BrowserDialog
      id="browser-bookmark-dialog"
      title={data ? t('workbench.browser_bookmark_edit') : t('workbench.browser_bookmark_add')}
      onClose={close}
    >
      {status === 'error' ? (
        <RetryBrowserResource retry={resource.reload} />
      ) : status === 'ready' ? (
        <BrowserBookmarkEditor
          bookmark={data ?? { url, title: title ?? new URL(url).hostname }}
          onDone={close}
          onCancel={close}
        />
      ) : (
        <span role="status">{t('common.loading')}</span>
      )}
    </BrowserDialog>
  )
}
export function BrowserBookmarkEditor({
  bookmark,
  onDone,
  onCancel,
}: {
  bookmark: Partial<BrowserBookmark>
  onDone: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation('common')
  const [draft, setDraft] = useState(bookmark)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const { data: recentBookmarks } = useSyncExternalStore(
    bookmarkBar.subscribe,
    bookmarkBar.getSnapshot
  )
  const existingFolders = Array.from(
    new Set((recentBookmarks ?? []).map(item => item.folder.trim()).filter(Boolean))
  )
  const currentFolder = (draft.folder ?? '').trim()
  const fields = [
    {
      key: 'title' as const,
      label: t('workbench.browser_bookmark_name'),
      type: 'text' as const,
      required: false,
      placeholder: undefined,
    },
    {
      key: 'url' as const,
      label: t('workbench.browser_bookmark_url'),
      type: 'url' as const,
      required: true,
      placeholder: 'https://example.com',
    },
    {
      key: 'folder' as const,
      label: t('workbench.browser_bookmark_folder'),
      type: 'text' as const,
      required: false,
      placeholder: t('workbench.browser_bookmark_folder_placeholder'),
    },
  ]
  const handleRemove = () => {
    const id = bookmark.id
    if (!id || saving) return
    setError(false)
    setSaving(true)
    void removeBookmark(id).then(onDone, () => {
      setSaving(false)
      setError(true)
    })
  }
  return (
    <form
      className="space-y-3.5"
      onSubmit={event => {
        event.preventDefault()
        if (saving) return
        setError(false)
        setSaving(true)
        void saveBookmark(draft).then(onDone, () => {
          setSaving(false)
          setError(true)
        })
      }}
    >
      {fields.map(field => (
        <div className="space-y-1.5" key={field.key}>
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-xs font-medium text-text-secondary">{field.label}</span>
            <TextField
              className="w-full"
              data-testid={'browser-bookmark-' + field.key}
              type={field.type}
              required={field.required}
              disabled={saving}
              placeholder={field.placeholder}
              value={draft[field.key] ?? ''}
              onChange={event => setDraft({ ...draft, [field.key]: event.target.value })}
            />
          </label>
          {field.key === 'folder' && existingFolders.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <Button
                type="button"
                size="sm"
                variant={currentFolder === '' ? 'secondary' : 'ghost'}
                disabled={saving}
                data-testid="browser-bookmark-folder-default"
                onClick={() => setDraft({ ...draft, folder: '' })}
              >
                {t('workbench.browser_bookmark_bar')}
              </Button>
              {existingFolders.map(folder => (
                <Button
                  key={folder}
                  type="button"
                  size="sm"
                  variant={currentFolder === folder ? 'secondary' : 'ghost'}
                  disabled={saving}
                  data-testid={'browser-bookmark-folder-option-' + folder}
                  onClick={() => setDraft({ ...draft, folder })}
                >
                  {folder}
                </Button>
              ))}
            </div>
          )}
        </div>
      ))}
      {error && (
        <div role="alert" className="text-sm text-destructive">
          {t('workbench.browser_profile_action_error')}
        </div>
      )}
      <div className="flex items-center justify-between gap-2 pt-1">
        <div>
          {bookmark.id ? (
            <Button
              type="button"
              data-testid="browser-bookmark-remove"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={handleRemove}
            >
              {t('workbench.browser_bookmark_remove')}
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            data-testid="browser-bookmark-cancel"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            data-testid="browser-bookmark-save"
            size="sm"
            variant="primary"
            disabled={saving}
          >
            {t('workbench.browser_bookmark_save')}
          </Button>
        </div>
      </div>
    </form>
  )
}
