import { useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { KeyRound, X } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import {
  passwordChannel,
  passwordPath,
  passwordRequest,
  type PasswordPrompt,
  type PasswordRequest,
} from './browserPasswords'

export function BrowserPasswordPrompt({ label, active }: { label: string; active: boolean }) {
  const channel = useMemo(() => passwordChannel(label), [label])
  const prompt = useSyncExternalStore(channel.subscribe, channel.snapshot)
  if (!prompt || !active) return null
  return (
    <Prompt
      key={prompt.token + String(prompt.candidate?.automatic) + String(prompt.error)}
      prompt={prompt}
    />
  )
}

function Prompt({ prompt }: { prompt: PasswordPrompt }) {
  const { t } = useTranslation('common')
  const copy = (key: string) => t('workbench.browser_password_' + key)
  const { accounts, candidate, token, origin, anchor } = prompt
  const [open, setOpen] = useState(!candidate || candidate.automatic)
  const [username, setUsername] = useState(candidate?.username ?? '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const insecure = origin.startsWith('http:')
  const title = copy(
    accounts ? 'choose' : candidate ? (candidate.update ? 'update_title' : 'save_title') : 'title'
  )
  async function act(request: PasswordRequest) {
    if (busy) return
    setBusy(true)
    const reply = await passwordRequest(request)
    setBusy(false)
    if (reply.error) setError(reply.error)
    else if (request.action !== 'more') setOpen(false)
  }
  const rect =
    anchor && accounts
      ? document
          .querySelector('webview[data-wework-browser-label="' + CSS.escape(prompt.label) + '"]')
          ?.getBoundingClientRect()
      : null
  const trigger =
    rect && anchor ? (
      createPortal(
        <PopoverTrigger
          aria-hidden
          tabIndex={-1}
          className="pointer-events-none fixed opacity-0"
          data-testid="browser-password-field-anchor"
          style={{
            left: rect.left + anchor.x * rect.width,
            top: rect.top + (anchor.y - anchor.height) * rect.height,
            width: Math.max(1, anchor.width * rect.width),
            height: anchor.height * rect.height,
          }}
        />,
        document.body
      )
    ) : (
      <PopoverTrigger
        type="button"
        data-testid="browser-password-key"
        aria-label={title}
        title={title}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted"
      >
        <KeyRound className="size-4" />
      </PopoverTrigger>
    )
  return (
    <Popover
      open={open}
      onOpenChange={value => {
        if (!busy) setOpen(value)
      }}
    >
      {trigger}
      <PopoverContent
        data-embedded-browser-occlusion
        data-testid="browser-password-prompt"
        aria-label={title}
        align={rect ? 'start' : 'end'}
        side="bottom"
        initialFocus="none"
        finalFocus="none"
        className="w-80 max-w-[calc(100vw-16px)] overflow-auto text-sm"
        style={{ maxHeight: 'min(var(--available-height),28rem)' }}
      >
        <div className="flex flex-col gap-3 p-3">
          <div className="flex items-center justify-between gap-2">
            <strong>{title}</strong>
            <Button
              size="icon"
              variant="ghost"
              data-testid="browser-password-close"
              aria-label={t('common.close')}
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              <X className="size-4" />
            </Button>
          </div>
          {origin && <bdi className="break-all text-text-secondary">{origin}</bdi>}
          {insecure && <p className="text-xs text-text-secondary">{copy('http')}</p>}
          {token === 'blocked' && <p role="alert">{copy('blocked')}</p>}
          {accounts?.map(item => (
            <Button
              key={item.id}
              variant="ghost"
              size="sm"
              disabled={busy}
              className="justify-start"
              data-testid={'browser-password-fill-' + item.id}
              onClick={() => {
                if (insecure && confirm !== item.id) {
                  setConfirm(item.id)
                  return
                }
                void act({ action: 'fill', id: item.id, token, confirmed: confirm === item.id })
              }}
            >
              <KeyRound className="size-4 shrink-0" />
              <bdi className="truncate">{item.username}</bdi>
              <span className="ml-auto text-xs text-text-secondary">
                {confirm === item.id ? copy('confirm_fill') : '••••••'}
              </span>
            </Button>
          ))}
          {accounts && prompt.more && (
            <Button
              size="sm"
              data-testid="browser-password-more"
              variant="ghost"
              disabled={busy}
              onClick={() => void act({ action: 'more', token })}
            >
              {copy('next')}
            </Button>
          )}
          {candidate && (
            <>
              <label>
                {copy('username')}
                <TextField
                  data-testid="browser-password-username"
                  value={username}
                  autoComplete="off"
                  onChange={event => setUsername(event.target.value)}
                />
              </label>
              <label>
                {copy('password')}
                <TextField
                  type="password"
                  autoComplete="new-password"
                  data-testid="browser-password-replacement"
                  value={password}
                  placeholder="••••••••"
                  onChange={event => setPassword(event.target.value)}
                />
              </label>
              <p className="text-xs text-text-secondary">{copy('keep')}</p>
              <div className="flex flex-wrap justify-end gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  data-testid="browser-password-never"
                  onClick={() => void act({ action: 'never', token })}
                >
                  {copy('never')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  data-testid="browser-password-dismiss"
                  onClick={() => void act({ action: 'dismiss', token })}
                >
                  {copy('later')}
                </Button>
                <Button
                  size="sm"
                  disabled={busy || !username.trim()}
                  data-testid="browser-password-save"
                  onClick={() => void act({ action: 'save', token, username, password })}
                >
                  {copy(candidate.update && username === candidate.username ? 'update' : 'save')}
                </Button>
              </div>
            </>
          )}
          {(error || prompt.error) && <p role="alert">{copy(error || 'failed')}</p>}
          {accounts && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="browser-password-manage"
              onClick={() => navigateTo(passwordPath)}
            >
              {copy('title')}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
