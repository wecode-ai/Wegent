import { useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@/components/ui/button'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { navigateTo } from '@/lib/navigation'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'

interface Account {
  apiBaseUrl: string
  userId: number
}

interface HistoryEntry {
  transcriptId: string
  currentSequence: number
  updatedAt: string
  title?: string | null
}

interface HistoryPage {
  items: HistoryEntry[]
  nextCursor: string | null
}

interface HistoryTurn {
  transcriptId: string
  sequence: number
  turnId: string
  userText: string
  assistantText: string
  status: string
}

interface HistoryBridge {
  list(input: Account & { before?: string }): Promise<HistoryPage>
  read(input: Account & { transcriptId: string; sequence: number }): Promise<HistoryTurn | null>
}

interface PagePosition {
  before?: string
  previous?: PagePosition
}

export default function PortableHistoryPage({ active = true }: { active?: boolean }) {
  const { t } = useTranslation('common')
  const { isConnected, apiBaseUrl, user } = useCloudConnection()
  const bridge = (window as Window & { weworkElectronPortableHistory?: HistoryBridge })
    .weworkElectronPortableHistory

  if (!active) return null
  return (
    <section
      className="h-full min-h-0 overflow-auto px-4 py-6 sm:px-8"
      aria-labelledby="portable-history-heading"
      data-testid="portable-history-page"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-5">
        <h1 id="portable-history-heading" className="text-heading-md font-medium">
          {t('workbench.portable_history_title')}
        </h1>
        {!bridge ? (
          <p className="text-muted-foreground">{t('workbench.portable_history_desktop_only')}</p>
        ) : !isConnected || !apiBaseUrl || !user ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-muted-foreground">{t('workbench.portable_history_connect')}</p>
            <Button
              variant="outline"
              data-testid="portable-history-cloud-settings"
              onClick={() => navigateTo('/settings/connections')}
            >
              {t('workbench.portable_history_connection_settings')}
            </Button>
          </div>
        ) : (
          <AccountHistory
            key={JSON.stringify([apiBaseUrl, user.id])}
            apiBaseUrl={apiBaseUrl}
            userId={user.id}
            bridge={bridge}
          />
        )}
      </div>
    </section>
  )
}

function AccountHistory({ apiBaseUrl, userId, bridge }: Account & { bridge: HistoryBridge }) {
  const { t, i18n } = useTranslation('common')
  const [position, setPosition] = useState<PagePosition>({})
  const [selected, setSelected] = useState<HistoryEntry | null>(null)
  const resource = useMemo(
    () =>
      createAsyncResource('portable-history-page', async signal => {
        const input = { apiBaseUrl, userId }
        const page = await bridge.list(
          position.before ? { ...input, before: position.before } : input
        )
        signal.throwIfAborted()
        return page
      }),
    [apiBaseUrl, bridge, position.before, userId]
  )
  const page = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot)

  if (selected) {
    return (
      <HistoryDetail
        apiBaseUrl={apiBaseUrl}
        userId={userId}
        bridge={bridge}
        entry={selected}
        onBack={() => setSelected(null)}
      />
    )
  }

  const { data } = page
  const nextCursor = data?.nextCursor
  const previous = position.previous
  const locale = i18n.resolvedLanguage
  return (
    <>
      {page.status === 'error' ? (
        <HistoryError onRetry={resource.reload} />
      ) : !data ? (
        <p role="status" className="text-muted-foreground">
          {t('workbench.portable_history_loading')}
        </p>
      ) : data.items.length === 0 ? (
        <p className="text-muted-foreground" data-testid="portable-history-empty">
          {t('workbench.portable_history_empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
          {data.items.map(entry => {
            const timestamp = new Date(entry.updatedAt)
            return (
              <li key={entry.transcriptId}>
                <Button
                  type="button"
                  variant="unstyled"
                  className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-start hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                  data-testid={`portable-history-row-${entry.transcriptId}`}
                  onClick={() => setSelected(entry)}
                >
                  <span className="min-w-0 flex-1">
                    {entry.title ? (
                      <Tooltip label={entry.title ?? ''} onlyWhenTruncated="not-full">
                        <span className="block truncate font-medium">{entry.title}</span>
                      </Tooltip>
                    ) : null}
                    <time
                      dateTime={entry.updatedAt}
                      className={entry.title ? 'text-muted-foreground' : undefined}
                    >
                      {timestamp.toLocaleString(locale)}
                    </time>
                  </span>
                  <span className="text-muted-foreground">
                    {t('workbench.portable_history_turn_count', { count: entry.currentSequence })}
                  </span>
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {(previous || nextCursor) && (
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            data-testid="portable-history-previous-page"
            disabled={!previous}
            onClick={() => previous && setPosition(previous)}
          >
            {t('workbench.portable_history_previous_page')}
          </Button>
          <Button
            variant="outline"
            data-testid="portable-history-next-page"
            disabled={!nextCursor || page.status !== 'ready'}
            onClick={() => nextCursor && setPosition({ before: nextCursor, previous: position })}
          >
            {t('workbench.portable_history_next_page')}
          </Button>
        </div>
      )}
    </>
  )
}

function HistoryDetail({
  apiBaseUrl,
  userId,
  bridge,
  entry,
  onBack,
}: Account & { bridge: HistoryBridge; entry: HistoryEntry; onBack: () => void }) {
  const { t } = useTranslation('common')
  const [sequence, setSequence] = useState(1)
  const { transcriptId, currentSequence } = entry
  const resource = useMemo(
    () =>
      createAsyncResource('portable-history-turn', async signal => {
        const turn = await bridge.read({ apiBaseUrl, userId, transcriptId, sequence })
        signal.throwIfAborted()
        return turn
      }),
    [apiBaseUrl, bridge, sequence, transcriptId, userId]
  )
  const turn = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot)

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="portable-history-detail">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="outline" data-testid="portable-history-back" onClick={onBack}>
          {t('workbench.portable_history_back')}
        </Button>
        <span className="text-muted-foreground">{t('workbench.portable_history_read_only')}</span>
      </div>
      {turn.status === 'error' ? (
        <HistoryError onRetry={resource.reload} />
      ) : turn.data === undefined ? (
        <p role="status" className="text-muted-foreground">
          {t('workbench.portable_history_loading')}
        </p>
      ) : turn.data === null ? (
        <p className="text-muted-foreground">{t('workbench.portable_history_turn_unavailable')}</p>
      ) : (
        <div className="flex min-w-0 flex-col gap-5">
          <div className="rounded-lg bg-muted px-4 py-3">
            <h2 className="mb-2 font-medium">{t('workbench.portable_history_user')}</h2>
            <p className="whitespace-pre-wrap break-words" data-testid="portable-history-user-text">
              {turn.data.userText}
            </p>
          </div>
          <div className="px-4">
            <h2 className="mb-2 font-medium">{t('workbench.portable_history_assistant')}</h2>
            <p
              className="whitespace-pre-wrap break-words"
              data-testid="portable-history-assistant-text"
            >
              {turn.data.assistantText}
            </p>
          </div>
        </div>
      )}
      {currentSequence > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {t('workbench.portable_history_turn_position', { sequence, total: currentSequence })}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              data-testid="portable-history-previous-turn"
              disabled={sequence <= 1}
              onClick={() => setSequence(sequence - 1)}
            >
              {t('workbench.portable_history_previous_turn')}
            </Button>
            <Button
              variant="outline"
              data-testid="portable-history-next-turn"
              disabled={sequence >= currentSequence}
              onClick={() => setSequence(sequence + 1)}
            >
              {t('workbench.portable_history_next_turn')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function HistoryError({ onRetry }: { onRetry: () => Promise<void> }) {
  const { t } = useTranslation('common')
  return (
    <div className="flex flex-col items-start gap-3">
      <p role="alert" className="text-muted-foreground">
        {t('workbench.portable_history_error')}
      </p>
      <Button variant="outline" data-testid="portable-history-retry" onClick={() => void onRetry()}>
        {t('workbench.portable_history_retry')}
      </Button>
    </div>
  )
}
