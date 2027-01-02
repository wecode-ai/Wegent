import { useState, useSyncExternalStore } from 'react'
import { RequestUserInputCard } from '@wegent/collaboration/conversation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'
import type { Terminal } from '@xterm/xterm'
import { DesktopConversationTranslation } from '@/components/chat/DesktopConversationTranslation'
import { useTranslation } from '@/hooks/useTranslation'
import { openExternalUrl } from '@/lib/external-links'
import { getTerminalTheme } from '@/lib/xterm-theme'
import type { ManagedProviderSaveInput } from '@/providers'
import { getProviderInstanceManager } from './index'

type Method = {
  id: string
  name: string
  type: 'agent' | 'terminal'
  args: string[]
  environment: string[]
}
interface Account {
  methods: Method[]
  logout: boolean
  status: {
    state: 'authenticated' | 'unauthenticated' | 'unknown' | 'not_required'
    accounts?: { label: string; active: boolean }[]
  }
}
type Update =
  | Account
  | { terminal: true }
  | { output: string }
  | { question: RequestUserInputPayload }
  | { settled: string }
interface Snapshot {
  account?: Account
  busy?: boolean
  error?: boolean
  terminal?: Terminal
  questions: RequestUserInputPayload[]
  changed?: boolean
}

function createPanel(provider: ManagedProviderSaveInput) {
  const request = getProviderInstanceManager().accountRequest
  let state: Snapshot = { questions: [], busy: true }
  let id: string | undefined
  let generation = 0
  let listener: (() => void) | undefined

  function publish(next: Partial<Snapshot>) {
    state = { ...state, ...next }
    listener?.()
  }
  function close() {
    generation++
    if (id) void request({ panel: id, action: 'close' }).catch(() => undefined)
    id = undefined
    state.terminal?.dispose()
  }
  function fail(run: number) {
    if (run !== generation) return
    close()
    publish({ error: true, busy: false, questions: [], terminal: undefined })
  }
  async function send(action: string, params: Record<string, unknown> = {}) {
    if (!id) return
    const run = generation
    if (action === 'login' || action === 'logout') publish({ busy: true })
    try {
      await request({ panel: id, action, ...params })
    } catch {
      fail(run)
    }
  }
  async function receive(run: number) {
    const { panel } = await request<{ panel: string }>({ action: 'open', provider })
    if (run !== generation) {
      await request({ panel, action: 'close' })
      return
    }
    id = panel
    while (run === generation) {
      const event = await request<Update | null>({ panel, action: 'next' })
      if (run !== generation) return
      if (!event) continue
      if ('terminal' in event) {
        const [{ Terminal }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/xterm/css/xterm.css'),
        ])
        if (run !== generation) return
        const terminal = new Terminal({
          cols: 80,
          rows: 20,
          theme: getTerminalTheme(),
          scrollback: 200,
        })
        terminal.onData(input => void send('input', { input }))
        publish({ terminal })
      } else if ('output' in event) {
        state.terminal?.write(Uint8Array.from(atob(event.output), c => c.charCodeAt(0)))
      } else if ('question' in event) {
        publish({ questions: [...state.questions, event.question] })
      } else if ('settled' in event) {
        publish({
          questions: state.questions.filter(question => question.requestId !== event.settled),
        })
      } else {
        state.terminal?.dispose()
        publish({
          account: event,
          changed: state.changed || Boolean(state.account && state.busy),
          busy: false,
          terminal: undefined,
          questions: [],
        })
      }
    }
  }
  return {
    subscribe(notify: () => void) {
      listener = notify
      const run = ++generation
      void receive(run).catch(() => fail(run))
      return () => {
        listener = undefined
        close()
      }
    },
    getSnapshot: () => state,
    send,
  }
}

export function ProviderAccountButton({
  provider,
  disabled,
}: {
  provider: ManagedProviderSaveInput
  disabled: boolean
}) {
  const { t } = useTranslation('common')
  const [panel, setPanel] = useState<ReturnType<typeof createPanel>>()
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        data-testid={`provider-account-${provider.id ?? 'new'}`}
        onClick={() => setPanel(createPanel(provider))}
      >
        {t('workbench.provider_account_account')}
      </Button>
      {panel && (
        <AccountDialog provider={provider} panel={panel} onClose={() => setPanel(undefined)} />
      )}
    </>
  )
}

function AccountDialog({
  provider,
  panel,
  onClose,
}: {
  provider: ManagedProviderSaveInput
  panel: ReturnType<typeof createPanel>
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const { account, busy, error, questions, terminal, changed } = useSyncExternalStore(
    panel.subscribe,
    panel.getSnapshot
  )
  const [confirm, setConfirm] = useState<Method | 'logout'>()
  const title = t('workbench.provider_account_title', { name: provider.label })
  const question = questions[0]
  return (
    <DialogSurface
      inline={false}
      onClose={onClose}
      render={
        <section
          aria-label={title}
          className="flex w-[min(92vw,800px)] flex-col gap-3 rounded-xl border border-border bg-background p-4 text-sm shadow-lg"
        />
      }
    >
      <h3 className="text-base font-medium">{title}</h3>
      <div className="space-y-3 overflow-auto">
        {error ? (
          <p role="alert" className="text-destructive">
            {t('workbench.provider_account_error')}
          </p>
        ) : terminal ? (
          <div
            data-testid="provider-account-terminal"
            ref={node => {
              if (node && !terminal.element) {
                terminal.open(node)
                terminal.focus()
              }
            }}
            className="overflow-auto"
          />
        ) : question ? (
          <DesktopConversationTranslation>
            <RequestUserInputCard
              key={String(question.requestId)}
              payload={question}
              onSubmit={response => panel.send('answer', { key: question.requestId, response })}
              onSkip={() => panel.send('answer', { key: question.requestId })}
              onOpenAuthorizationUrl={url => openExternalUrl(url, { target: 'system' })}
            />
          </DesktopConversationTranslation>
        ) : busy || !account ? (
          <p role="status">{t('workbench.provider_account_pending')}</p>
        ) : confirm ? (
          <>
            {confirm === 'logout' ? (
              <p>{t('workbench.provider_account_logout_confirm')}</p>
            ) : (
              <>
                <p>{t('workbench.provider_account_terminal_notice')}</p>
                <pre dir="ltr" className="whitespace-pre-wrap break-all text-code">
                  {JSON.stringify(
                    {
                      program: provider.executable ?? provider.label,
                      args: confirm.args,
                      environment: confirm.environment,
                    },
                    null,
                    2
                  )}
                </pre>
              </>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                data-testid="provider-account-cancel"
                onClick={() => setConfirm(undefined)}
              >
                {t('workbench.provider_account_cancel')}
              </Button>
              <Button
                type="button"
                data-testid="provider-account-confirm"
                onClick={() => {
                  setConfirm(undefined)
                  void (confirm === 'logout'
                    ? panel.send('logout')
                    : panel.send('login', { method: confirm.id }))
                }}
              >
                {t(
                  confirm === 'logout'
                    ? 'workbench.provider_account_logout'
                    : 'workbench.provider_account_run'
                )}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p
              role="status"
              data-testid="provider-account-status"
              data-state={account.status.state}
            >
              {t(`workbench.provider_account_${account.status.state}`)}
            </p>
            {account.status.accounts?.map(({ label, active }, index) => (
              <p className={active ? 'font-medium' : 'text-text-secondary'} key={index}>
                {label}
              </p>
            ))}
            {account.methods.length === 0 && account.status.state !== 'not_required' && (
              <p>{t('workbench.provider_account_unsupported')}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {account.methods.map((method, index) => (
                <Button
                  type="button"
                  variant="outline"
                  key={method.id}
                  data-testid={`provider-account-login-${index}`}
                  onClick={() =>
                    method.type === 'terminal'
                      ? setConfirm(method)
                      : void panel.send('login', { method: method.id })
                  }
                >
                  {t('workbench.provider_account_login', { method: method.name })}
                </Button>
              ))}
              {account.logout && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="provider-account-logout"
                  onClick={() => setConfirm('logout')}
                >
                  {t('workbench.provider_account_logout')}
                </Button>
              )}
            </div>
            {changed && (
              <p className="text-text-secondary">{t('workbench.provider_account_saved')}</p>
            )}
          </>
        )}
      </div>
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          data-testid="provider-account-close"
          onClick={onClose}
        >
          {t('workbench.provider_account_close')}
        </Button>
      </div>
    </DialogSurface>
  )
}
