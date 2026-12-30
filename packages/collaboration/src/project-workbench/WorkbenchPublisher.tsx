import { useMemo, useState, useSyncExternalStore } from 'react'
import { RefreshCw, X } from 'lucide-react'
import { DialogSurface } from '../controls/DialogSurface'
import { useDialogRequests } from '../controls/useDialogRequests'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import type { Release, WorkbenchRequest, WorkbenchParams } from './client'
import { dialogLabels, messages } from './messages'
import { Upload, Catalog } from './PublisherSections'

export interface WorkbenchPublisherProps {
  request: WorkbenchRequest
  locale: string
  // Omit onClose for an inline Web tab.
  onClose?(): void
  inline?: boolean
}

const endpoint = '/api/v1/smart-apps/project-releases'
interface Identity {
  appId: string
  name: string
}
interface Cursor {
  value: string
  previous?: Cursor
}
interface PublisherPage {
  items: (Identity & { release: Release | null })[]
  nextCursor: string | null
}
interface Snapshot {
  cursor: Cursor
  page?: PublisherPage
  loading?: boolean
  failed?: boolean
}

function publisherSource(request: WorkbenchRequest) {
  let snapshot: Snapshot = { cursor: { value: '' } }
  const listeners = new Set<() => void>()
  let controller: AbortController | undefined
  function emit(next: Snapshot) {
    snapshot = next
    for (const listener of listeners) listener()
  }
  async function read(cursor = snapshot.cursor) {
    if (!listeners.size) return
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    emit({ ...snapshot, loading: true, failed: false })
    try {
      const query = cursor.value
        ? '?cursor=' + encodeURIComponent(cursor.value)
        : ''
      const page = await request<PublisherPage>(endpoint + query, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      })
      if (!signal.aborted) emit({ cursor, page })
    } catch {
      if (!signal.aborted) emit({ ...snapshot, loading: false, failed: true })
    }
  }
  return {
    read,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) void read()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) controller?.abort()
      }
    },
  }
}

export function WorkbenchPublisher({
  request,
  locale,
  onClose,
  inline,
}: WorkbenchPublisherProps) {
  const labels = messages(locale)
  const dialogs = useDialogRequests(dialogLabels(labels))
  const source = useMemo(() => publisherSource(request), [request])
  const { page, cursor, loading, failed } = useSyncExternalStore(
    source.subscribe,
    source.snapshot,
    source.snapshot,
  )
  const [identity, setIdentity] = useState<Identity>()
  const [writing, setWriting] = useState(false)
  const [error, setError] = useState(false)
  const pending = writing || loading
  const apps = new Map<string, Identity>()
  if (identity) apps.set(identity.appId, identity)
  const catalog: Release[] = []
  for (const item of page?.items ?? []) {
    apps.set(item.appId, { name: item.name, appId: item.appId })
    if (item.release) catalog.push(item.release)
  }
  async function save(input: WorkbenchParams) {
    if (pending) return false
    if (
      input.action === 'withdraw' &&
      !(await dialogs.confirm(labels.withdrawWarning))
    )
      return false
    if (input.action === 'revoke' && !(await dialogs.confirm(labels.risk)))
      return false
    setWriting(true)
    setError(false)
    try {
      await request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      if (input.action === 'publish' || input.action === 'withdraw')
        void source.read({ value: '' })
      return true
    } catch {
      setError(true)
      return false
    } finally {
      setWriting(false)
    }
  }
  const body = (
    <>
      <header className="flex items-center gap-2 border-b border-border px-4 py-2">
        <h2 className="mr-auto font-medium">{labels.publisher}</h2>
        {pending && <span role="status">{labels.processing}</span>}
        <Button
          size="icon"
          variant="ghost"
          aria-label={labels.refresh}
          disabled={pending}
          data-testid="publisher-refresh"
          onClick={() => void source.read()}
        >
          <RefreshCw />
        </Button>
        {onClose && (
          <Button
            size="icon"
            variant="ghost"
            aria-label={labels.close}
            data-testid="publisher-close"
            disabled={writing}
            onClick={onClose}
          >
            <X />
          </Button>
        )}
      </header>
      {(failed || error) && (
        <div role="alert" className="px-4 pt-3 text-destructive">
          {error ? labels.saveFailed : labels.readFailed}
        </div>
      )}
      <div className="min-h-0 overflow-y-auto p-4">
        <fieldset disabled={pending} className="grid min-w-0 gap-4">
          <div className="grid gap-1">
            <span className="font-medium">{labels.identity}</span>
            <SelectField
              testId="publisher-app"
              accessibleLabel={labels.identity}
              disabled={pending}
              value={identity?.appId ?? 'new'}
              options={[
                { value: 'new', label: labels.byName },
                ...Array.from(apps.values(), (app) => ({
                  value: app.appId,
                  label: app.name + ' · ' + app.appId,
                })),
              ]}
              onChange={(id) => setIdentity(apps.get(id))}
            />
          </div>
          <Upload
            save={save}
            labels={labels}
            identity={identity}
            prepare={(input, signal) =>
              request(endpoint, {
                signal,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(input),
              })
            }
          />
          {page && <Catalog state={{ catalog }} labels={labels} save={save} />}
          {(cursor.previous || page?.nextCursor) && (
            <div className="flex justify-end gap-1">
              <Button
                size="sm"
                variant="ghost"
                data-testid="publisher-previous"
                disabled={!cursor.previous}
                onClick={() => void source.read(cursor.previous)}
              >
                {labels.previous}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="publisher-next"
                disabled={!page?.nextCursor}
                onClick={() =>
                  page?.nextCursor &&
                  void source.read({ value: page.nextCursor, previous: cursor })
                }
              >
                {labels.next}
              </Button>
            </div>
          )}
        </fieldset>
      </div>
      {dialogs.dialogs}
    </>
  )
  if (inline || !onClose)
    return (
      <section
        data-testid="workbench-publisher"
        className="mx-auto max-w-4xl text-sm text-text-primary"
      >
        {body}
      </section>
    )
  return (
    <DialogSurface
      inline={false}
      onClose={writing ? undefined : onClose}
      render={
        <div
          aria-label={labels.publisher}
          data-testid="workbench-publisher"
          className="flex w-[min(42rem,calc(100vw-2rem))] flex-col rounded-2xl border border-border bg-background text-sm text-text-primary shadow-lg"
        />
      }
    >
      {body}
    </DialogSurface>
  )
}
