import { useCallback, useMemo, useState } from 'react'
import {
  useAccountTargets,
  useBotAccountAccess,
  type ImpersonationTarget as Target,
} from '@wegent/collaboration/bot-accounts'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Field, FieldLabel } from '@wegent/collaboration/controls/Field'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { createPortal } from 'react-dom'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { cn } from '@/lib/utils'
import { Bot, Plus, UserRound, X } from 'lucide-react'
import { ApiError, createHttpClient } from '@/api/http'
import { useTranslation } from '@/hooks/useTranslation'
import { setEmbeddedBrowserOcclusion } from '@/lib/embedded-browser'
import type { User } from '@/types/api'
import { CLOUD_STARTUP_REQUEST_TIMEOUT_MS } from './cloudConnectionSessionHelpers'
import { useCloudConnection } from './useCloudConnection'

type Account = Pick<User, 'id' | 'user_name'>

interface DialogProps {
  actor: Account
  apiBaseUrl: string
  impersonate: (userId: number) => Promise<void>
  onClose: () => void
}

export function ImpersonationDialog({ actor, apiBaseUrl, impersonate, onClose }: DialogProps) {
  const { t, i18n } = useTranslation('common')
  const { accountSession, getTokenForAccount } = useCloudConnection()
  const portalTheme = useCollaborationPortalTheme()
  const [owner, setOwner] = useState<Account>()
  const [name, setName] = useState('')
  const [search, setSearch] = useState('')
  const [created, setCreated] = useState<Target>()
  const [busy, setBusy] = useState<number | 'create'>()
  const [error, setError] = useState<string>()
  const [discard, setDiscard] = useState(false)
  const bindOverlay = useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    setEmbeddedBrowserOcclusion('impersonation-dialog', true)
    return () => setEmbeddedBrowserOcclusion('impersonation-dialog', false)
  }, [])
  const client = useMemo(
    () =>
      createHttpClient({
        baseUrl: apiBaseUrl,
        getToken: () => getTokenForAccount?.(apiBaseUrl, actor.id) ?? null,
        signal: accountSession?.signal,
        redirectOnUnauthorized: false,
        sensitive: true,
      }),
    [apiBaseUrl, actor.id, accountSession, getTokenForAccount]
  )
  const targets = useAccountTargets(client, actor, { timeoutMs: CLOUD_STARTUP_REQUEST_TIMEOUT_MS })
  const { data, page, isAdmin, canCreate } = targets
  const [transferred, setTransferred] = useState<string>()
  const access = useBotAccountAccess({
    actor,
    client,
    locale: i18n.language,
    isAdmin,
    onAccessChanged: (bot, nextOwner) => {
      setCreated(undefined)
      setError(nextOwner ? undefined : t('impersonation.accessChanged'))
      setTransferred(
        nextOwner
          ? t('impersonation.transferred', { name: bot.user_name, owner: nextOwner.user_name })
          : undefined
      )
      targets.search(page.search)
    },
  })
  const pending = busy !== undefined || access.saving
  const firstBot =
    data &&
    data.can_create_bot &&
    !data.is_admin &&
    !transferred &&
    !created &&
    !page.previous &&
    data.items.length === 0
  const creating = owner !== undefined || firstBot
  const { owner: botOwner, create } = targets.botDraft(name, owner)
  const heading = creating ? t('impersonation.newBot') : t('impersonation.title')

  async function createBot() {
    if (pending || !create) return
    setBusy('create')
    setTransferred(undefined)
    setError(undefined)
    try {
      const bot = await create()
      setName('')
      setOwner(undefined)
      setCreated(bot)
      void targets.refresh()
    } catch (reason) {
      setError(
        t(
          reason instanceof ApiError && reason.status === 409
            ? 'impersonation.duplicate'
            : 'impersonation.createFailed'
        )
      )
    } finally {
      setBusy(undefined)
    }
  }

  async function enter(id: number) {
    if (pending) return
    setBusy(id)
    setTransferred(undefined)
    setError(undefined)
    try {
      await impersonate(id)
      onClose()
    } catch (reason) {
      setError(
        t(
          reason instanceof ApiError && reason.status === 403
            ? 'impersonation.forbidden'
            : 'impersonation.enterFailed'
        )
      )
      setBusy(undefined)
    }
  }

  function showCreation(account: Account) {
    setError(undefined)
    setTransferred(undefined)
    setOwner(account)
  }

  function leaveCreation() {
    setOwner(undefined)
    setError(undefined)
    setName('')
    setDiscard(false)
    if (firstBot) onClose()
  }

  function close() {
    if (pending) return
    if (discard) return setDiscard(false)
    if (access.panel) return access.back()
    if (name.trim()) return setDiscard(true)
    if (creating) return leaveCreation()
    onClose()
  }

  function row(target: Target, justCreated = false) {
    const bot = target.auth_source === 'bot'
    const self = target.id === actor.id
    const Icon = bot ? Bot : UserRound
    const role =
      target.owner_id === actor.id
        ? t('impersonation.owned')
        : isAdmin
          ? t('impersonation.bot', { owner: target.owner_id })
          : t('impersonation.maintained')

    return (
      <li
        key={target.id}
        className="flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 hover:bg-muted/50"
        data-testid={justCreated ? 'impersonation-created' : undefined}
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-text-secondary">
          <Icon aria-hidden="true" className="size-5" />
        </span>
        <div className="min-w-0 flex-[1_1_10rem] break-all">
          <p className="font-medium">{target.user_name}</p>
          <p className="text-sm text-text-secondary">
            {[
              justCreated && t('impersonation.created'),
              bot && role,
              self && t('impersonation.current'),
              !target.is_active && t('impersonation.inactive'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div
          role="group"
          aria-label={target.user_name}
          className="ml-auto flex flex-wrap items-center justify-end gap-1"
        >
          {access.manage(target, pending)}
          {isAdmin && canCreate && !bot && target.is_active && (
            <Button
              variant="ghost"
              size="sm"
              data-testid={`bot-owner-${target.id}`}
              disabled={pending}
              onClick={() => showCreation(target)}
            >
              {t('impersonation.selectOwner')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            data-testid={`impersonate-user-${target.id}`}
            disabled={pending || self || !target.is_active}
            onClick={() => void enter(target.id)}
          >
            {t(busy === target.id ? 'impersonation.entering' : 'impersonation.enter')}
          </Button>
        </div>
      </li>
    )
  }

  return createPortal(
    <div
      {...portalTheme}
      ref={bindOverlay}
      className={cn(
        portalTheme.className,
        'fixed inset-0 z-modal flex items-center justify-center bg-black/[0.14]'
      )}
    >
      <DialogSurface
        onClose={close}
        onOutsidePress={close}
        render={
          <div
            aria-label={access.panel ? t('impersonation.title') : heading}
            data-testid="impersonation-dialog"
            className="relative flex max-h-[calc(100dvh-2rem)] w-[600px] max-w-[92vw] flex-col gap-4 overflow-hidden rounded-[20px] bg-popover p-5 text-base text-text-primary shadow-lg ring-1 ring-border"
          />
        }
      >
        <Button
          className="absolute right-3 top-3 z-10"
          variant="ghost"
          size="icon"
          aria-label={t('common.close')}
          disabled={pending}
          data-testid="impersonation-close"
          onClick={close}
        >
          <X aria-hidden="true" />
        </Button>
        {access.panel ??
          (discard ? (
            <>
              <h2 className="heading-dialog pr-9">{t('impersonation.discardPrompt')}</h2>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="outline"
                  data-testid="impersonation-discard-cancel"
                  onClick={() => setDiscard(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button data-testid="impersonation-discard" onClick={leaveCreation}>
                  {t('impersonation.discard')}
                </Button>
              </div>
            </>
          ) : creating ? (
            <>
              <header className="flex items-center gap-3 pr-9">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted">
                  <Bot aria-hidden="true" className="size-5" />
                </span>
                <div className="min-w-0">
                  <h2 className="heading-dialog">{heading}</h2>
                  {firstBot && (
                    <p className="mt-1 text-sm text-text-secondary">{t('impersonation.empty')}</p>
                  )}
                </div>
              </header>
              <form
                className="-mx-1 min-h-0 space-y-4 overflow-y-auto px-1 py-1"
                onSubmit={event => {
                  event.preventDefault()
                  void createBot()
                }}
              >
                <Field>
                  <FieldLabel>{t('impersonation.botName')}</FieldLabel>
                  <TextField
                    className="w-full"
                    value={name}
                    required
                    autoComplete="off"
                    disabled={pending}
                    data-testid="bot-account-name"
                    placeholder={t('impersonation.example')}
                    onChange={event => {
                      setName(event.target.value)
                      setError(undefined)
                    }}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <UserRound aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
                  <span
                    className="min-w-0 flex-1 break-all text-sm text-text-secondary"
                    data-testid="bot-account-owner"
                  >
                    {t('impersonation.owner', { name: botOwner.user_name })}
                  </span>
                  {botOwner.id !== actor.id && (
                    <Button
                      variant="ghost"
                      type="button"
                      size="sm"
                      disabled={pending}
                      data-testid="bot-owner-reset"
                      onClick={() => setOwner(actor)}
                    >
                      {t('impersonation.resetOwner')}
                    </Button>
                  )}
                </div>
                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    variant="ghost"
                    type="button"
                    data-testid="bot-create-cancel"
                    disabled={pending}
                    onClick={close}
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    type="submit"
                    disabled={pending || !create}
                    data-testid="bot-account-create"
                  >
                    {t(busy === 'create' ? 'impersonation.creating' : 'impersonation.create')}
                  </Button>
                </div>
              </form>
            </>
          ) : (
            <>
              <header className="pr-9">
                <h2 className="heading-dialog">{heading}</h2>
                <p className="mt-1 break-all text-sm text-text-secondary">
                  {t('impersonation.signedIn', { name: actor.user_name })}
                </p>
              </header>
              {isAdmin && (
                <form
                  className="flex items-center gap-2"
                  onSubmit={event => {
                    event.preventDefault()
                    if (pending) return
                    setCreated(undefined)
                    setTransferred(undefined)
                    setError(undefined)
                    targets.search(search.trim())
                  }}
                >
                  <TextField
                    className="min-w-0 flex-1"
                    type="search"
                    aria-label={t('impersonation.searchLabel')}
                    placeholder={t('impersonation.searchLabel')}
                    data-testid="impersonation-search"
                    value={search}
                    onChange={event => setSearch(event.target.value)}
                  />
                  <Button
                    variant="outline"
                    type="submit"
                    disabled={pending}
                    data-testid="impersonation-search-submit"
                  >
                    {t('impersonation.search')}
                  </Button>
                </form>
              )}
              {transferred && (
                <p className="break-words text-sm" role="status">
                  {transferred}
                </p>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <div className="-mx-3 max-h-[min(55dvh,30rem)] min-h-0 overflow-y-auto">
                {created && <ul>{row(created, true)}</ul>}
                {targets.loading && (
                  <p className="px-3" role="status">
                    {t('impersonation.loading')}
                  </p>
                )}
                {targets.failed && (
                  <div role="alert" className="flex items-center justify-between gap-2 px-3">
                    <p className="text-sm text-destructive">{t('impersonation.loadFailed')}</p>
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="impersonation-retry"
                      onClick={() => void targets.refresh()}
                    >
                      {t('common.refresh')}
                    </Button>
                  </div>
                )}
                {data &&
                  (data.items.length === 0 && !created ? (
                    <p className="px-3 py-2 text-sm text-text-secondary">
                      {t(data.is_admin ? 'impersonation.noMatch' : 'impersonation.empty')}
                    </p>
                  ) : (
                    <ul>
                      {data.items.map(target => (created?.id === target.id ? null : row(target)))}
                    </ul>
                  ))}
              </div>
              <footer className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                {canCreate && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-ml-3 mr-auto"
                    data-testid="bot-create-open"
                    disabled={pending}
                    onClick={() => showCreation(actor)}
                  >
                    <Plus aria-hidden="true" />
                    {t('impersonation.createForSelf')}
                  </Button>
                )}
                {page.previous && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="impersonation-previous"
                    disabled={pending}
                    onClick={targets.previous}
                  >
                    {t('impersonation.previous')}
                  </Button>
                )}
                {data?.next_cursor && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="impersonation-next"
                    disabled={pending}
                    onClick={targets.next}
                  >
                    {t('impersonation.next')}
                  </Button>
                )}
              </footer>
            </>
          ))}
      </DialogSurface>
    </div>,
    document.body
  )
}
