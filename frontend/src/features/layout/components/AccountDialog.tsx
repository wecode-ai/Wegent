// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState, type FormEvent } from 'react'
import { Bot, UserRound } from 'lucide-react'
import {
  useAccountTargets,
  useBotAccountAccess,
  type ImpersonationTarget,
} from '@wegent/collaboration/bot-accounts'
import { ApiError, apiClient } from '@/apis/client'
import { userApis } from '@/apis/user'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { useTranslation } from '@/hooks/useTranslation'
import type { User } from '@/types/api'

interface Props {
  user: Pick<User, 'id' | 'user_name' | 'role'>
  onClose: () => void
}

export default function AccountDialog({ user, onClose }: Props) {
  const { t, getCurrentLanguage } = useTranslation('common')
  const targets = useAccountTargets(apiClient, user, { searchDelayMs: 250 })
  const [selectedOwner, setOwner] = useState<Pick<User, 'id' | 'user_name'>>(user)
  const [name, setName] = useState('')
  const [pending, setPending] = useState<'create' | number | null>(null)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const access = useBotAccountAccess({
    client: apiClient,
    actor: user,
    isAdmin: targets.isAdmin,
    locale: getCurrentLanguage(),
    onAccessChanged: (bot, nextOwner) => {
      setError(nextOwner ? '' : t('impersonation.accessChanged'))
      setSuccess(
        nextOwner
          ? t('impersonation.transferred', { name: bot.user_name, owner: nextOwner.user_name })
          : ''
      )
      targets.search(targets.page.search)
    },
  })
  const busy = pending !== null || access.saving
  const { owner, create: createBot } = targets.botDraft(name, selectedOwner)

  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !createBot) return
    setPending('create')
    setError('')
    setSuccess('')
    try {
      const bot = await createBot()
      setName('')
      setSuccess(t('impersonation.created', { name: bot.user_name, owner: owner.user_name }))
      if (targets.isAdmin) targets.search(bot.user_name)
      else if (targets.page.cursor) targets.search('')
      else targets.refresh()
    } catch (err) {
      setError(
        t(
          err instanceof ApiError && err.status === 409
            ? 'impersonation.duplicate'
            : 'impersonation.createError'
        )
      )
    } finally {
      setPending(null)
    }
  }

  const switchAccount = async (account: ImpersonationTarget) => {
    setPending(account.id)
    setError('')
    setSuccess('')
    try {
      await userApis.impersonate(account.id, user)
    } catch {
      setError(t('impersonation.switchError', { name: account.user_name }))
      setPending(null)
      targets.refresh()
    }
  }

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (open || busy) return
        if (access.panel) access.back()
        else onClose()
      }}
    >
      <DialogContent
        className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-xl p-5"
        closeButtonProps={{
          'data-testid': 'account-dialog-close',
          'aria-label': t('actions.close'),
          className: 'right-1 top-1 grid size-11 place-items-center',
          disabled: busy,
        }}
      >
        <DialogHeader className="pr-7 text-left">
          <DialogTitle>{t('impersonation.title')}</DialogTitle>
          <DialogDescription className={access.panel ? 'sr-only' : undefined}>
            {t(user.role === 'admin' ? 'impersonation.adminHint' : 'impersonation.ownerHint')}
          </DialogDescription>
        </DialogHeader>
        {access.panel ?? (
          <>
            {targets.isAdmin && (
              <Input
                type="search"
                className="h-11"
                data-testid="account-search"
                aria-label={t('impersonation.search')}
                placeholder={t('impersonation.search')}
                value={targets.page.search}
                disabled={busy}
                onChange={event => targets.search(event.target.value)}
              />
            )}
            {targets.loading && <Spinner size="sm" text={t('loading')} />}
            {targets.failed && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 text-sm text-error"
              >
                {t('impersonation.loadError')}
                <Button data-testid="account-retry" className="h-11" onClick={targets.refresh}>
                  {t('actions.retry')}
                </Button>
              </div>
            )}
            {targets.data?.items.length === 0 && (
              <p className="py-4 text-center text-sm text-text-muted">
                {t(targets.isAdmin ? 'impersonation.noMatch' : 'impersonation.empty')}
              </p>
            )}
            {targets.data && (
              <ul className="max-h-[36dvh] divide-y divide-border overflow-y-auto">
                {targets.data.items.map(account => {
                  const bot = account.auth_source === 'bot'
                  const Icon = bot ? Bot : UserRound
                  return (
                    <li
                      key={account.id}
                      className="flex flex-wrap items-center gap-2 py-2"
                      data-testid={`account-row-${account.id}`}
                    >
                      <Icon aria-hidden className="size-4 text-text-muted" />
                      <div className="min-w-24 flex-1 text-sm">
                        <div className="break-all font-medium">{account.user_name}</div>
                        <div className="text-xs text-text-muted">
                          #{account.id}
                          {bot && ' · ' + t('impersonation.botOwner', { id: account.owner_id })}
                          {!account.is_active && ' · ' + t('impersonation.inactive')}
                        </div>
                      </div>
                      {access.manage(account, busy)}
                      {targets.isAdmin && targets.canCreate && !bot && account.is_active && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-11"
                          data-testid={`account-owner-${account.id}`}
                          disabled={busy || owner.id === account.id}
                          onClick={() => setOwner(account)}
                        >
                          {t(
                            owner.id === account.id
                              ? 'impersonation.selectedOwner'
                              : 'impersonation.setOwner'
                          )}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        className="h-11"
                        data-testid={`account-switch-${account.id}`}
                        disabled={busy || account.id === user.id || !account.is_active}
                        onClick={() => switchAccount(account)}
                      >
                        {pending === account.id && <Spinner size="sm" />}
                        {t(
                          account.id === user.id ? 'impersonation.current' : 'impersonation.switch'
                        )}
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
            {(targets.page.previous || targets.data?.next_cursor) && (
              <div className="flex justify-between gap-2">
                <Button
                  className="h-11"
                  data-testid="account-previous"
                  disabled={busy || !targets.page.previous}
                  onClick={targets.previous}
                >
                  {t('common.previous')}
                </Button>
                <Button
                  className="h-11"
                  data-testid="account-next"
                  disabled={busy || !targets.data?.next_cursor}
                  onClick={targets.next}
                >
                  {t('common.next')}
                </Button>
              </div>
            )}
            {targets.canCreate && (
              <form onSubmit={create} className="space-y-2 border-t border-border pt-3">
                <Label htmlFor="bot-account-name">{t('impersonation.createBot')}</Label>
                <div className="flex items-center justify-between text-sm text-text-secondary">
                  <span className="break-all">
                    {t('impersonation.owner', { name: owner.user_name })}
                  </span>
                  {owner.id !== user.id && (
                    <Button
                      variant="ghost"
                      type="button"
                      className="h-11"
                      data-testid="account-owner-reset"
                      disabled={busy}
                      onClick={() => setOwner(user)}
                    >
                      {t('impersonation.resetOwner')}
                    </Button>
                  )}
                </div>
                <div className="flex gap-2">
                  <Input
                    id="bot-account-name"
                    data-testid="bot-account-name"
                    className="h-11 min-w-0"
                    value={name}
                    disabled={busy}
                    required
                    placeholder={t('impersonation.name')}
                    onChange={event => setName(event.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    className="h-11"
                    data-testid="bot-account-create"
                    disabled={busy || !createBot}
                  >
                    {t(pending === 'create' ? 'actions.creating' : 'actions.create')}
                  </Button>
                </div>
              </form>
            )}
            {error && (
              <p className="text-sm text-error" role="alert">
                {error}
              </p>
            )}
            {success && (
              <p className="text-sm text-text-secondary" role="status">
                {success}
              </p>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
