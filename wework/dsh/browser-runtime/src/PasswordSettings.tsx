import { useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, KeyRound } from 'lucide-react'
import { useDocumentEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSwitch,
} from '@/components/settings/settings-ui'
import { BrowserDialog } from '@/features/browser-tabs/BrowserDialog'
import {
  loadPasswords,
  exclusions,
  loadExclusions,
  vault,
  passwordRequest,
  type PasswordRequest,
  type SavedAccount,
} from '@/features/browser-tabs/browserPasswords'
import { copyTextToClipboard } from '@/lib/clipboard'
import { navigateTo } from '@/lib/navigation'
import { useTranslation } from '@/hooks/useTranslation'

function useCopy() {
  const { t } = useTranslation('common')
  return (key: string) => t('workbench.browser_password_' + key)
}
const blank = { id: '', revision: '', origin: '', username: '' }
export function PasswordSettings() {
  const copy = useCopy()
  const { status, data } = useSyncExternalStore(vault.subscribe, vault.getSnapshot)
  const excluded = useSyncExternalStore(exclusions.subscribe, exclusions.getSnapshot)
  const [editing, setEditing] = useState<SavedAccount>()
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const matches = data?.accounts
  function find(term: string) {
    setFilter(term)
    loadPasswords(term)
  }
  async function run(request: PasswordRequest) {
    setBusy(true)
    const reply = await passwordRequest(request)
    setError(reply.error ?? '')
    setBusy(false)
  }
  return (
    <SettingsPage data-testid="browser-password-settings-page">
      <Button
        size="sm"
        variant="ghost"
        className="mb-2"
        data-testid="browser-password-back"
        onClick={() => navigateTo('/settings/browser')}
      >
        <ArrowLeft className="size-4" />
        {copy('back')}
      </Button>
      <SettingsPageHeader title={copy('title')} description={copy('subtitle')} />
      {(error || status === 'error' || excluded.status === 'error') && (
        <p role="alert">
          {copy(error || 'failed')}{' '}
          <Button
            size="sm"
            variant="ghost"
            data-testid="browser-password-retry"
            onClick={() => {
              setError('')
              void vault.reload()
              if (excluded.status === 'error') void exclusions.reload()
            }}
          >
            {copy('retry')}
          </Button>
        </p>
      )}
      {!data && status === 'loading' && <p role="status">{copy('loading')}</p>}
      {data && (
        <>
          <SettingsGroup>
            {(['save', 'fill'] as const).map(key => (
              <SettingsRow
                key={key}
                label={copy(key + '_toggle')}
                children={
                  <SettingsSwitch
                    data-testid={'browser-password-' + key + '-toggle'}
                    aria-label={copy(key + '_toggle')}
                    checked={data[key]}
                    disabled={busy}
                    onCheckedChange={value =>
                      void run({
                        action: 'preferences',
                        preferences: { save: data.save, fill: data.fill, [key]: value },
                      })
                    }
                  />
                }
              />
            ))}
          </SettingsGroup>
          <form
            className="my-3 flex items-center gap-2"
            onSubmit={event => {
              event.preventDefault()
              find(search)
            }}
          >
            <TextField
              type="search"
              className="min-w-0 flex-1"
              aria-label={copy('search')}
              data-testid="browser-password-search"
              placeholder={copy('search')}
              value={search}
              onChange={event => {
                setSearch(event.target.value)
                if (!event.target.value) find('')
              }}
            />
            <Button type="submit" size="sm" variant="outline" data-testid="browser-password-find">
              {copy('find')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="browser-password-add"
              onClick={() => setEditing(blank)}
            >
              {copy('add')}
            </Button>
          </form>
          <SettingsGroup>
            {!matches?.length && (
              <p className="px-3 py-4 text-sm text-text-secondary">
                {copy(filter ? 'no_matches' : 'empty')}
              </p>
            )}
            {matches?.map(account => (
              <Button
                key={account.id}
                variant="ghost"
                data-testid={'browser-password-record-' + account.id}
                className="flex h-auto w-full justify-start gap-2 py-2"
                onClick={() => setEditing(account)}
              >
                <KeyRound className="size-4 shrink-0" />
                <span className="flex min-w-0 flex-col items-start">
                  <bdi className="max-w-full truncate">{account.origin}</bdi>
                  <bdi className="max-w-full truncate text-xs text-text-secondary">
                    {account.username}
                  </bdi>
                </span>
              </Button>
            ))}
          </SettingsGroup>
          <div className="flex justify-end gap-2">
            {data.paged && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="browser-password-first"
                onClick={() => find(filter)}
              >
                {copy('first')}
              </Button>
            )}
            {data.next && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="browser-password-next"
                onClick={() => loadPasswords(filter, data.next)}
              >
                {copy('next')}
              </Button>
            )}
            {status === 'loading' && <span role="status">{copy('loading')}</span>}
          </div>
          {!!excluded.data?.sites.length && (
            <>
              <h2 className="mb-2 mt-5 text-sm font-semibold">{copy('excluded')}</h2>
              <SettingsGroup>
                {excluded.data.sites.map(origin => (
                  <SettingsRow
                    key={origin}
                    label={origin}
                    children={
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        data-testid={'browser-password-allow-' + origin}
                        onClick={() => void run({ action: 'allow', origin })}
                      >
                        {copy('restore')}
                      </Button>
                    }
                  />
                ))}
              </SettingsGroup>
              <div className="flex justify-end gap-2">
                {excluded.data.paged && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="browser-password-excluded-first"
                    onClick={() => loadExclusions()}
                  >
                    {copy('first')}
                  </Button>
                )}
                {excluded.data.next && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="browser-password-excluded-next"
                    onClick={() => loadExclusions(excluded.data?.next)}
                  >
                    {copy('next')}
                  </Button>
                )}
              </div>
            </>
          )}
          {editing && <PasswordEditor account={editing} close={() => setEditing(undefined)} />}
        </>
      )}
    </SettingsPage>
  )
}

function PasswordEditor({ account, close }: { account: SavedAccount; close: () => void }) {
  const copy = useCopy()
  const [origin, setOrigin] = useState(account.origin)
  const [username, setUsername] = useState(account.username)
  const [password, setPassword] = useState('')
  const [revealed, setRevealed] = useState('')
  const [confirm, setConfirm] = useState<'delete' | 'discard'>()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [failure, setFailure] = useState('')
  const { id, revision } = account
  const dirty = !!password || username !== account.username || origin !== account.origin
  const revealRevision = useRef(0)
  function hidePassword() {
    revealRevision.current++
    setRevealed('')
  }
  useWindowEvent('blur', hidePassword)
  useDocumentEvent('visibilitychange', () => {
    if (document.hidden) hidePassword()
  })
  async function act(request: PasswordRequest) {
    if (busy) return
    const revisionAtRequest = revealRevision.current
    setBusy(true)
    setFailure('')
    setFeedback('')
    const reply = await passwordRequest(request)
    setBusy(false)
    if (reply.error) {
      setFailure(reply.error)
      return
    }
    if (request.action === 'reveal') {
      // A focus change invalidates the request even if the tab is back by now.
      if (revisionAtRequest === revealRevision.current && !document.hidden && document.hasFocus())
        setRevealed(reply.password ?? '')
    } else if (request.action === 'copy') setFeedback('copied')
    else close()
  }
  function dismiss() {
    if (busy) return
    if (confirm) setConfirm(undefined)
    else if (dirty) setConfirm('discard')
    else close()
  }
  return (
    <BrowserDialog id="browser-password-editor" title={copy(id ? 'edit' : 'add')} onClose={dismiss}>
      {failure && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {copy(failure)}
        </p>
      )}
      {confirm ? (
        <div className="space-y-3 text-sm">
          <p>{copy(confirm + '_question')}</p>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid="browser-password-cancel"
              onClick={dismiss}
            >
              {copy('cancel')}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              data-testid="browser-password-confirm"
              onClick={() =>
                confirm === 'delete' ? void act({ action: 'delete', id, revision }) : close()
              }
            >
              {copy(confirm)}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3 text-sm"
          autoComplete="off"
          onSubmit={event => {
            event.preventDefault()
            void act({
              action: 'write',
              id: id || undefined,
              revision: revision || undefined,
              origin,
              login: { username, password },
            })
          }}
        >
          <label>
            {copy('site')}
            <TextField
              type="url"
              required
              readOnly={!!id}
              pattern="https?://.+"
              placeholder="https://example.com"
              data-testid="browser-password-site"
              value={origin}
              onChange={event => setOrigin(event.target.value)}
            />
          </label>
          {origin.startsWith('http:') && (
            <p className="text-xs text-text-secondary">{copy('http')}</p>
          )}
          <label>
            {copy('username')}
            <TextField
              required
              maxLength={1024}
              data-testid="browser-password-name"
              value={username}
              onChange={event => setUsername(event.target.value)}
            />
          </label>
          {id && (
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="browser-password-copy-name"
                onClick={() =>
                  void copyTextToClipboard(account.username).then(
                    () => setFeedback('copied'),
                    () => setFailure('failed')
                  )
                }
              >
                {copy('copy_name')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="browser-password-reveal"
                onClick={() =>
                  revealed ? hidePassword() : void act({ action: 'reveal', id, revision })
                }
              >
                {copy(revealed ? 'hide' : 'reveal')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="browser-password-copy"
                onClick={() => void act({ action: 'copy', id, revision })}
              >
                {copy('copy')}
              </Button>
              {revealed && (
                <bdi className="w-full select-text break-all rounded-lg bg-muted p-2 font-mono">
                  {revealed}
                </bdi>
              )}
              {feedback && <span role="status">{copy(feedback)}</span>}
            </div>
          )}
          <label>
            {copy(id ? 'new_password' : 'password')}
            <TextField
              type="password"
              required={!id}
              autoComplete="new-password"
              maxLength={8192}
              data-testid="browser-password-value"
              value={password}
              onChange={event => setPassword(event.target.value)}
            />
          </label>
          {id && <p className="text-xs text-text-secondary">{copy('unchanged')}</p>}
          <div className="flex justify-end gap-2">
            {id && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                data-testid="browser-password-delete"
                onClick={() => setConfirm('delete')}
              >
                {copy('delete')}
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              disabled={!dirty || busy || !username.trim()}
              data-testid="browser-password-commit"
            >
              {copy('save')}
            </Button>
          </div>
        </form>
      )}
    </BrowserDialog>
  )
}
