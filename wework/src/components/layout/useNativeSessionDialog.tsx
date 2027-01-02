import { useState } from 'react'
import { X } from 'lucide-react'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { findRuntimeProvider, type RuntimeProvider } from '@/providers'
import type { RuntimeTaskAddress } from '@/types/api'

type Response = Awaited<ReturnType<NonNullable<RuntimeProvider['nativeSessions']>>>
type Action = 'list' | 'rename' | 'history' | 'options' | 'delete'
interface State {
  key: string
  busy?: { action: Action }
  error?: boolean
  page?: Response
  detail?: Response
  viewing?: string
  confirm?: 'delete' | 'discard'
  deleted?: boolean
  title?: string
}

export function useNativeSessionDialog(task?: RuntimeTaskAddress) {
  const { t } = useTranslation('common')
  const [current, setCurrent] = useState<State>()
  const key = task ? task.deviceId + '\0' + task.taskId : ''
  const request = findRuntimeProvider(task?.runtime)?.nativeSessions
  if (current && current.key !== key) setCurrent(undefined)
  if (!request || !task || Object.keys(task.runtimeHandle?.origin ?? {}).length) return {}
  const { taskId, deviceId } = task
  const state = current?.key === key ? current : undefined
  const page = state?.page
  const detail = state?.detail
  const capabilities = page?.capabilities
  const title = state?.title ?? page?.session?.title ?? ''
  const busy = Boolean(state?.busy)
  const dirty = title !== (page?.session?.title ?? '')
  const discarding = state?.confirm === 'discard'
  const close = () => {
    if (state && dirty) {
      if (state.busy?.action === 'rename' || state.busy?.action === 'delete') return
      setCurrent({ ...state, confirm: discarding ? undefined : 'discard' })
      return
    }
    setCurrent(undefined)
  }
  async function run(
    action: Action,
    cursor?: Response['nextCursor'],
    owner?: NonNullable<Response['sessions']>[number]
  ) {
    if (!request || busy) return
    const pending = { ...state, key, busy: { action }, error: false }
    // Keep a read in flight across dismissal prompts. A late response can only
    // release its own busy state once the user has moved to another view.
    const settleRead = (previous?: State) =>
      previous?.busy === pending.busy ? { ...previous, busy: undefined } : previous
    setCurrent(pending)
    try {
      const result = await request({
        taskId: owner?.taskId ?? taskId,
        deviceId,
        action,
        cursor,
        expectedSession:
          action === 'list' && !cursor ? undefined : (owner?.sessionId ?? page?.sessionId),
        generation: page?.generation,
        ...(action === 'rename' && { title: title.trim() }),
      })
      setCurrent(previous => {
        if (previous !== pending) return settleRead(previous)
        if (action === 'delete') return { key, deleted: true }
        if (action === 'rename') {
          return {
            key,
            page: { ...page, ...result, session: { ...page?.session, ...result.session } },
          }
        }
        if (action === 'list') {
          const sameSession = page?.sessionId === result.sessionId
          return {
            key,
            page:
              cursor && sameSession
                ? { ...result, session: page?.session ?? result.session }
                : result,
            title: sameSession ? state?.title : undefined,
          }
        }
        return {
          key,
          page,
          title: state?.title,
          detail: result,
          viewing: owner?.title || owner?.sessionId,
        }
      })
    } catch {
      setCurrent(previous =>
        previous === pending ? { ...state, key, error: true } : settleRead(previous)
      )
    }
  }
  const open = () => void run('list')
  return {
    open,
    dialog: state && (
      <DialogSurface
        inline={false}
        onClose={close}
        onOutsidePress={close}
        render={
          <section
            aria-label={t('nativeSessions.title')}
            className="flex w-[min(520px,92vw)] flex-col gap-4 rounded-[20px] bg-background p-5 shadow-lg ring-1 ring-border"
          />
        }
      >
        <header className="flex items-center justify-between">
          <h2 className="text-base font-semibold">{t('nativeSessions.title')}</h2>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('nativeSessions.close')}
            data-testid="acp-sessions-close"
            onClick={close}
          >
            <X />
          </Button>
        </header>
        <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
          {state.deleted && <p role="status">{t('nativeSessions.deleted')}</p>}
          {page && (
            <div data-testid="acp-sessions-loaded" className="space-y-2">
              <div className="break-all text-xs text-text-muted">
                {page.sessionId} {page.session?.updatedAt}
              </div>
              {state.confirm ? (
                <p>{t(discarding ? 'nativeSessions.discardPrompt' : 'nativeSessions.warning')}</p>
              ) : (
                <>
                  {capabilities?.rename ? (
                    <div className="flex items-center gap-2">
                      <TextField
                        aria-label={t('nativeSessions.rename')}
                        value={title}
                        data-testid="acp-sessions-title"
                        disabled={busy}
                        onChange={event => setCurrent({ ...state, title: event.target.value })}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !title.trim() || title.trim() === page.session?.title}
                        data-testid="acp-sessions-rename"
                        onClick={() => void run('rename')}
                      >
                        {t('nativeSessions.rename')}
                      </Button>
                    </div>
                  ) : (
                    <p className="break-words">{page.session?.title}</p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {capabilities?.history && (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="acp-sessions-history"
                        disabled={busy}
                        onClick={() => void run('history')}
                      >
                        {t('nativeSessions.history')}
                      </Button>
                    )}
                    {capabilities?.options && (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="acp-sessions-options"
                        disabled={busy}
                        onClick={() => void run('options')}
                      >
                        {t('nativeSessions.options')}
                      </Button>
                    )}
                    {page.nextCursor && (
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid="acp-sessions-next"
                        disabled={busy}
                        onClick={() => void run('list', page.nextCursor)}
                      >
                        {t('nativeSessions.next')}
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
          {page?.sessions?.length && !state.confirm && capabilities?.history ? (
            <div className="space-y-1">
              <p className="text-xs text-text-muted">{t('nativeSessions.related')}</p>
              {page.sessions.map(owner => (
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-full justify-start"
                  disabled={busy}
                  key={owner.taskId}
                  data-testid={`acp-session-history-${owner.taskId}`}
                  onClick={() => void run('history', undefined, owner)}
                >
                  <span className="truncate">{owner.title || owner.sessionId}</span>
                </Button>
              ))}
            </div>
          ) : null}
          {state.viewing && !state.confirm && (
            <h3 className="break-words font-semibold">{state.viewing}</h3>
          )}
          {detail &&
            !state.confirm &&
            (detail.messages ? (
              <div data-testid="acp-sessions-transcript" className="space-y-3">
                {detail.messages.map(([user, text], i) => (
                  <div className="whitespace-pre-wrap break-words" key={i}>
                    <strong className="block">
                      {user ? t('nativeSessions.you') : t('nativeSessions.agent')}
                    </strong>
                    {text}
                  </div>
                ))}
                {detail.truncated && <p>{t('nativeSessions.truncated')}</p>}
                {!detail.messages.length && <p>{t('nativeSessions.empty')}</p>}
              </div>
            ) : (
              <dl>
                {detail.modes?.currentModeId && (
                  <>
                    <dt>{t('nativeSessions.mode')}</dt>
                    <dd>{detail.modes.currentModeId}</dd>
                  </>
                )}
                {detail.configOptions?.map(({ name, currentValue }, i) => (
                  <div className="flex justify-between gap-2" key={i}>
                    <dt>{name}</dt>
                    <dd>{String(currentValue)}</dd>
                  </div>
                ))}
                {!detail.modes?.currentModeId && !detail.configOptions?.length && (
                  <p>{t('nativeSessions.empty')}</p>
                )}
              </dl>
            ))}
          {busy && <p role="status">{t('nativeSessions.loading')}</p>}
          {state.error && (
            <div role="alert" className="text-destructive">
              {t('nativeSessions.error')}
              <Button size="sm" variant="ghost" data-testid="acp-sessions-reload" onClick={open}>
                {t('nativeSessions.reload')}
              </Button>
            </div>
          )}
        </div>
        {(discarding || (capabilities?.delete && !state.viewing)) && (
          <footer className="flex justify-end gap-2">
            {state.confirm && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy && !discarding}
                data-testid="acp-sessions-cancel"
                onClick={() => setCurrent({ ...state, confirm: undefined })}
              >
                {t('nativeSessions.cancel')}
              </Button>
            )}
            <Button
              size="sm"
              variant={state.confirm ? 'destructive' : 'destructive-ghost'}
              disabled={busy && !discarding}
              data-testid={
                discarding
                  ? 'acp-sessions-discard'
                  : state.confirm
                    ? 'acp-sessions-confirm'
                    : 'acp-sessions-delete'
              }
              onClick={() =>
                discarding
                  ? setCurrent(undefined)
                  : state.confirm
                    ? void run('delete')
                    : setCurrent({ ...state, confirm: 'delete' })
              }
            >
              {t(discarding ? 'acpConfig.discard' : 'nativeSessions.delete')}
            </Button>
          </footer>
        )}
      </DialogSurface>
    ),
  }
}
