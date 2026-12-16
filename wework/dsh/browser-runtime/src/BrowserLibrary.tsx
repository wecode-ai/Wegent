import { BrowserExtensions } from '@/features/browser-tabs/BrowserExtensions'
import { BrowserImport } from './BrowserImport'
import { useState, useSyncExternalStore } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { BrowserChoice } from '@/features/browser-tabs/BrowserChoice'
import { BrowserBookmarkEditor } from '@/features/browser-tabs/BrowserBookmarkEditor'
import { BrowserSiteManager, RetryBrowserResource } from '@/features/browser-tabs/BrowserSiteRules'
import {
  browserDisplay,
  createBrowserListResource,
  profileCommand,
  removeBookmark,
  searchDownloads,
  updateBrowserDisplay,
  type BrowserBookmark,
  type BrowserDisplayOptions,
  type DownloadCursor,
} from '@/features/browser-tabs/browserProfile'
import { useTranslation } from '@/hooks/useTranslation'
import {
  removeEmbeddedBrowserDownloadRecord,
  revealEmbeddedBrowserDownload,
} from '@/lib/embedded-browser'
import { openEntryInBrowser } from './browserHistoryResource'

function BrowserDisplaySettings() {
  const { t } = useTranslation('common')
  const { data, status } = useSyncExternalStore(
    browserDisplay.subscribe,
    browserDisplay.getSnapshot
  )
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const save = (patch: Partial<BrowserDisplayOptions>) => {
    setPending(true)
    setFailed(false)
    void updateBrowserDisplay(patch)
      .catch(() => setFailed(true))
      .finally(() => setPending(false))
  }
  if (!data)
    return status === 'error' ? (
      <RetryBrowserResource retry={browserDisplay.reload} />
    ) : (
      <span role="status">{t('common.loading')}</span>
    )
  return (
    <SettingsGroup>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {t('workbench.browser_profile_action_error')}
        </p>
      )}
      {(['fullUrl', 'deviceToolbar'] as const).map(key => {
        const label = t(
          key === 'fullUrl' ? 'workbench.browser_full_url' : 'workbench.browser_default_device'
        )
        return (
          <SettingsRow
            key={key}
            label={label}
            children={
              <SettingsSwitch
                data-testid={'browser-display-' + key}
                disabled={pending}
                checked={data[key]}
                aria-label={label}
                onCheckedChange={checked => save({ [key]: checked })}
              />
            }
          />
        )
      })}
      <SettingsRow
        label={t('workbench.browser_record_history')}
        description={t('workbench.browser_record_history_help')}
      >
        <SettingsSwitch
          data-testid="browser-record-history"
          disabled={pending}
          checked={data.recordHistory}
          aria-label={t('workbench.browser_record_history')}
          onCheckedChange={recordHistory => save({ recordHistory })}
        />
      </SettingsRow>
      <SettingsRow
        label={t('workbench.browser_memory_limit')}
        description={t('workbench.browser_memory_limit_help')}
      >
        <BrowserChoice
          testId="browser-memory-limit"
          label={t('workbench.browser_memory_limit')}
          value={String(data.memoryLimit)}
          disabled={pending}
          options={['0', '3', '6', '12'].map(value => ({
            value,
            label:
              value === '0'
                ? t('workbench.browser_memory_off')
                : t('workbench.browser_memory_count', { count: Number(value) }),
          }))}
          onChange={value => save({ memoryLimit: Number(value) })}
        />
      </SettingsRow>
      <SettingsRow
        label={t('workbench.browser_bookmark_bar')}
        children={
          <BrowserChoice
            testId="browser-bookmarks-visibility"
            value={data.bookmarks}
            disabled={pending}
            options={(['never', 'newTab', 'always'] as const).map(value => ({
              value,
              label: t(`workbench.browser_bookmark_${value}`),
            }))}
            label={t('workbench.browser_bookmark_bar')}
            onChange={bookmarks => save({ bookmarks })}
          />
        }
      />
    </SettingsGroup>
  )
}

function BrowserCollection({ downloads }: { downloads: boolean }) {
  const { t } = useTranslation('common')
  const [input, setInput] = useState('')
  const [text, setText] = useState('')
  const [cursors, setCursors] = useState<(DownloadCursor | undefined)[]>([undefined])
  const page = cursors.length - 1
  const search = t(
    downloads ? 'workbench.browser_download_history_search' : 'workbench.browser_bookmark_search'
  )
  return (
    <div className="space-y-3 text-sm">
      <form
        className="flex items-center gap-2"
        onSubmit={event => {
          event.preventDefault()
          setCursors([undefined])
          setText(input.trim())
        }}
      >
        <TextField
          className="min-w-0 flex-1"
          data-testid="browser-collection-query"
          aria-label={search}
          placeholder={search}
          type="search"
          value={input}
          onChange={event => setInput(event.target.value)}
        />
        <Button type="submit" variant="outline" size="sm" data-testid="browser-collection-search">
          {t('workbench.browser_profile_search')}
        </Button>
      </form>
      {downloads && (
        <p className="text-xs text-text-secondary">{t('workbench.browser_download_only_record')}</p>
      )}
      <CollectionRows
        key={JSON.stringify([downloads, text, page])}
        downloads={downloads}
        text={text}
        page={page}
        cursor={cursors[page]}
        previous={() => setCursors(list => list.slice(0, -1))}
        next={next => setCursors(list => [...list, next])}
      />
    </div>
  )
}

function CollectionRows({
  downloads,
  text,
  page,
  cursor,
  previous,
  next,
}: {
  downloads: boolean
  text: string
  page: number
  cursor?: DownloadCursor
  previous: () => void
  next: (cursor?: DownloadCursor) => void
}) {
  const { t } = useTranslation('common')
  const [resource] = useState(() =>
    createBrowserListResource(
      downloads ? 'downloads' : 'bookmarks',
      'browser-library/' + page,
      async () => {
        if (downloads)
          return { kind: 'downloads' as const, ...(await searchDownloads(text, cursor)) }
        const entries = await profileCommand<
          (BrowserBookmark & { updated: number; rowid?: number })[]
        >('bookmarks', {
          text,
          limit: 51,
          before: cursor,
        })
        const last = entries[49]
        return {
          kind: 'bookmarks' as const,
          entries: entries.slice(0, 50),
          next: entries.length > 50 ? { time: last.updated, id: last.id, rowid: last.rowid } : null,
        }
      }
    )
  )
  const { data, status } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const [editing, setEditing] = useState<BrowserBookmark | null>(null)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const run = (action: Promise<unknown>) => {
    setPending(true)
    setFailed(false)
    void action
      .then(
        () => resource.reload(),
        () => setFailed(true)
      )
      .finally(() => setPending(false))
  }
  if (!data)
    return status === 'error' ? (
      <RetryBrowserResource retry={resource.reload} />
    ) : (
      <span role="status">{t('common.loading')}</span>
    )
  if (editing)
    return (
      <BrowserBookmarkEditor
        bookmark={editing}
        onDone={() => {
          setEditing(null)
          void resource.reload()
        }}
        onCancel={() => setEditing(null)}
      />
    )
  return (
    <>
      {failed && (
        <p role="alert" className="text-destructive">
          {t('workbench.browser_profile_action_error')}
        </p>
      )}
      {status === 'error' && <RetryBrowserResource retry={resource.reload} />}
      {!data.entries.length && (
        <div className="py-4 text-text-secondary">{t('workbench.browser_profile_no_items')}</div>
      )}
      <div className="divide-y divide-border">
        {data.kind === 'downloads'
          ? data.entries.map(item => (
              <div
                key={item.id}
                className="flex flex-wrap items-center gap-2 py-2"
                data-testid={'browser-download-record-' + item.id}
              >
                <div className="min-w-32 flex-1">
                  <p className="truncate" title={item.path ?? item.fileName}>
                    {item.fileName}
                  </p>
                  <p className="truncate text-xs text-text-secondary">
                    {new Date(item.startedAtMs).toLocaleString()} ·{' '}
                    {item.status !== 'finished'
                      ? t('workbench.browser_download_failed')
                      : item.fileExists
                        ? item.path
                        : t('workbench.browser_download_missing')}
                  </p>
                </div>
                <Button
                  data-testid={'browser-download-show-' + item.id}
                  variant="ghost"
                  size="sm"
                  disabled={!item.fileExists || pending}
                  onClick={() => run(revealEmbeddedBrowserDownload(item.id))}
                >
                  {t('workbench.browser_download_reveal')}
                </Button>
                <Button
                  data-testid={'browser-download-forget-' + item.id}
                  variant="destructive-ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => run(removeEmbeddedBrowserDownloadRecord(item.id))}
                >
                  {t('workbench.browser_download_remove_only')}
                </Button>
              </div>
            ))
          : data.entries.map(item => (
              <div key={item.id} className="flex flex-wrap items-center gap-2 py-2">
                <Button
                  data-testid={'browser-bookmark-open-' + item.id}
                  variant="unstyled"
                  className="min-w-24 flex-1 truncate text-start hover:underline"
                  title={item.url}
                  onClick={() => openEntryInBrowser(item.url)}
                >
                  {item.folder && <span className="text-text-secondary">{item.folder} / </span>}
                  {item.title}
                </Button>
                <Button
                  data-testid={'browser-bookmark-edit-' + item.id}
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => setEditing(item)}
                >
                  {t('workbench.browser_bookmark_edit')}
                </Button>
                <Button
                  data-testid={'browser-bookmark-remove-' + item.id}
                  variant="destructive-ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => run(removeBookmark(item.id))}
                >
                  {t('workbench.browser_bookmark_remove')}
                </Button>
              </div>
            ))}
      </div>
      {(page > 0 || data.next) && (
        <div className="flex justify-end gap-2">
          <Button
            data-testid="browser-collection-previous"
            disabled={!page}
            size="sm"
            variant="outline"
            onClick={previous}
          >
            {t('workbench.browser_profile_previous')}
          </Button>
          <Button
            data-testid="browser-collection-next"
            disabled={!data.next}
            size="sm"
            variant="outline"
            onClick={() => next(data.next ?? undefined)}
          >
            {t('workbench.browser_profile_more')}
          </Button>
        </div>
      )}
    </>
  )
}

const sections = [
  'profile_settings',
  'site_title',
  'bookmark_title',
  'download_history_title',
  'profile_import',
  'profile_extensions',
] as const

export function BrowserLibrary() {
  const { t } = useTranslation('common')
  const [selected, setSelected] = useState<(typeof sections)[number] | null>(null)
  return (
    <section className="mt-7">
      <h2 className="mb-2 text-sm font-semibold">{t('workbench.browser_profile_title')}</h2>
      <SettingsGroup>
        {sections.map(key => (
          <div key={key}>
            <SettingsRow
              label={t(`workbench.browser_${key}`)}
              children={
                <Button
                  data-testid={'browser-manage-' + key}
                  variant="outline"
                  size="sm"
                  aria-expanded={selected === key}
                  onClick={() => setSelected(selected === key ? null : key)}
                >
                  {t(
                    selected === key
                      ? 'workbench.browser_profile_close'
                      : 'workbench.browser_profile_manage'
                  )}
                </Button>
              }
            />
            {selected === key && (
              <div className="px-3 pb-3">
                {key === 'profile_extensions' ? (
                  <BrowserExtensions />
                ) : key === 'profile_import' ? (
                  <BrowserImport />
                ) : key === 'profile_settings' ? (
                  <BrowserDisplaySettings />
                ) : key === 'site_title' ? (
                  <BrowserSiteManager />
                ) : (
                  <BrowserCollection downloads={key === 'download_history_title'} />
                )}
              </div>
            )}
          </div>
        ))}
      </SettingsGroup>
    </section>
  )
}
