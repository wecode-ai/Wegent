// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { ArrowLeft, ArrowRightLeft, UserRound } from 'lucide-react'
import { Field, FieldLabel } from '../controls/Field'
import { TextField } from '../controls/TextField'
import { useFocusRequest } from '../dom-events'
import { Button } from '../markdown/Button'
import { botAccessMessages } from './messages'

export interface Account {
  id: number
  user_name: string
}

export interface Bot extends Account {
  auth_source: string
  owner_id: number | null
}

interface Members {
  owner: Account
  items: Account[]
  next_cursor: string | null
}

export interface Client {
  get<T>(path: string, options: { signal: AbortSignal; cache?: RequestCache }): Promise<T>
  put<T>(path: string, body?: unknown, options?: { signal: AbortSignal }): Promise<T>
  post<T>(path: string, body: unknown, options: { signal?: AbortSignal }): Promise<T>
  delete<T>(path: string, body?: unknown, options?: { signal: AbortSignal }): Promise<T>
}

export interface Options {
  client: Client
  locale: string
  actor: Account
  isAdmin?: boolean
  onAccessChanged(bot: Account, owner?: Account): void
}

interface PanelProps extends Options {
  bot: Bot
  saving: boolean
  transfer?: Account
  onTransfer(candidate?: Account): void
  onSaving(value: boolean): void
  onBack(): void
}

interface Page {
  cursor?: string
  previous?: Page
}

type Action = 'add' | 'remove' | 'transfer'

export function BotAccessPanel({
  actor,
  bot,
  client,
  locale,
  transfer,
  saving,
  onSaving,
  onBack,
  onTransfer,
  onAccessChanged,
}: PanelProps) {
  const labels = botAccessMessages(locale)
  const base = `/users/bot-accounts/${bot.id}`
  const [page, setPage] = useState<Page>({})
  const [name, setName] = useState('')
  const [candidate, setCandidate] = useState<Account>()
  const [searching, setSearching] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  useFocusRequest(title, transfer)
  const members = useMemo(
    () =>
      createAsyncResource(base, signal => {
        const query = page.cursor ? '?cursor=' + encodeURIComponent(page.cursor) : ''
        return client.get<Members>(base + '/maintainers' + query, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        })
      }),
    [base, client, page]
  )
  const { data, status, error } = useSyncExternalStore(
    members.subscribe,
    members.getSnapshot,
    members.getSnapshot
  )
  const lostAccess = error instanceof Error && 'status' in error && error.status === 403
  const busy = saving || searching || status !== 'ready'

  async function search(event: FormEvent) {
    event.preventDefault()
    const username = name.trim()
    if (!username || !data || busy) return
    setSearching(true)
    setCandidate(undefined)
    setNotice('')
    setProblem('')
    try {
      const match =
        username === actor.user_name
          ? actor
          : (
              await client.get<{ users: Account[] }>(
                '/users/search?exact=true&q=' + encodeURIComponent(username),
                { signal: AbortSignal.timeout(15000) }
              )
            ).users[0]
      if (!match) setProblem(labels.noMatch)
      else if (match.id === data.owner.id) setProblem(labels.isOwner)
      else setCandidate(match)
    } catch {
      setProblem(labels.searchFailed)
    } finally {
      setSearching(false)
    }
  }

  async function change(action: Action, member: Account) {
    if (!data || busy) return
    setProblem('')
    setNotice('')
    onSaving(true)
    try {
      const options = { signal: AbortSignal.timeout(15000) }
      if (action === 'transfer') {
        await client.post(
          base + '/transfer',
          { owner_id: member.id, expected_owner_id: data.owner.id },
          options
        )
        onAccessChanged(bot, member)
        return
      }
      const path = base + '/maintainers/' + member.id
      if (action === 'add') await client.put(path, undefined, options)
      else await client.delete(path, undefined, options)
      setNotice(
        action === 'add' ? labels.added(member.user_name) : labels.removed(member.user_name)
      )
      setName('')
      setCandidate(undefined)
      if (page.previous && (action === 'add' || data.items.length === 1)) setPage({})
      else void members.reload()
    } catch (error) {
      const code = error instanceof Error && 'status' in error ? error.status : undefined
      if (code === 403) onAccessChanged(bot)
      else if (code === 400) setProblem(labels.invalid)
      else if (code === 409 && action === 'transfer') {
        onTransfer(undefined)
        setCandidate(undefined)
        setProblem(labels.conflict)
        void members.reload()
      } else setProblem(labels[`${action}Failed`])
    } finally {
      onSaving(false)
    }
  }

  function confirmTransfer(account: Account) {
    setProblem('')
    setNotice('')
    onTransfer(account)
  }

  if (lostAccess)
    return (
      <div className="space-y-3">
        <p role="alert">{labels.forbidden}</p>
        <Button
          variant="outline"
          data-testid="bot-manage-back"
          onClick={() => onAccessChanged(bot)}
        >
          {labels.back}
        </Button>
      </div>
    )

  return (
    <section
      className="-mx-1 min-h-0 space-y-4 overflow-y-auto px-1 py-1 text-sm text-text-primary"
      data-testid="bot-access-panel"
    >
      <div className="flex items-start gap-3 pr-9">
        {transfer ? (
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted">
            <ArrowRightLeft className="size-4" aria-hidden="true" />
          </span>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            disabled={saving}
            aria-label={labels.back}
            data-testid="bot-manage-back"
            onClick={onBack}
          >
            <ArrowLeft aria-hidden="true" />
          </Button>
        )}
        <div className="min-w-0 space-y-1 break-words [overflow-wrap:anywhere]">
          <h3 className="text-lg font-medium outline-none" tabIndex={-1} ref={title}>
            {transfer ? labels.confirm(bot.user_name, transfer.user_name) : bot.user_name}
          </h3>
          {data && (
            <p className="text-text-secondary" data-testid="bot-current-owner">
              {labels.owner(data.owner.user_name)}
            </p>
          )}
        </div>
      </div>
      {transfer ? (
        <>
          <p className="text-base text-text-secondary">{labels.consequence}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              data-testid="bot-transfer-cancel"
              disabled={saving}
              onClick={onBack}
            >
              {labels.cancel}
            </Button>
            <Button
              variant="primary"
              data-testid="bot-transfer-confirm"
              disabled={busy}
              onClick={() => void change('transfer', transfer)}
            >
              {labels.confirmTransfer}
            </Button>
          </div>
        </>
      ) : (
        <>
          <form className="flex items-end gap-2" onSubmit={search}>
            <Field className="flex-1">
              <FieldLabel>{labels.label}</FieldLabel>
              <TextField
                className="w-full"
                data-testid="bot-member-name"
                value={name}
                autoComplete="off"
                disabled={saving || searching}
                onChange={event => {
                  setName(event.target.value)
                  setCandidate(undefined)
                  setProblem('')
                  setNotice('')
                }}
              />
            </Field>
            <Button
              type="submit"
              variant="outline"
              data-testid="bot-member-search"
              disabled={!name.trim() || busy}
            >
              {searching ? labels.searching : labels.search}
            </Button>
          </form>
          {candidate && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-muted px-3 py-2">
              <UserRound className="size-4 text-text-secondary" aria-hidden="true" />
              <span
                className="min-w-20 flex-1 break-all text-base font-medium"
                data-testid="bot-member-result"
              >
                {candidate.user_name}
              </span>
              <div className="ml-auto flex flex-wrap justify-end gap-1">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="bot-maintainer-add"
                  disabled={busy || data?.items.some(person => person.id === candidate.id)}
                  onClick={() => void change('add', candidate)}
                >
                  {labels.add}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="bot-transfer"
                  disabled={busy}
                  onClick={() => confirmTransfer(candidate)}
                >
                  {labels.transfer}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      {problem && (
        <p className="text-destructive" role="alert">
          {problem}
        </p>
      )}
      {saving && <p role="status">{labels.saving}</p>}
      {notice && <p role="status">{notice}</p>}
      {!transfer && (
        <div className="space-y-2 border-t border-border pt-3">
          <h4 className="text-base font-medium">{labels.maintainers}</h4>
          <p className="text-text-secondary">{labels.permissions}</p>
          {status === 'error' && (
            <div className="flex items-center justify-between gap-2" role="alert">
              {labels.loadFailed}
              <Button
                variant="outline"
                size="sm"
                data-testid="bot-maintainers-retry"
                onClick={() => void members.reload()}
              >
                {labels.retry}
              </Button>
            </div>
          )}
          {!data && status !== 'error' && <p role="status">{labels.loading}</p>}
          {data && (
            <ul aria-busy={status === 'loading'} className="divide-y divide-border">
              {data.items.length === 0 && <li className="text-text-secondary">{labels.empty}</li>}
              {data.items.map(member => (
                <li
                  key={member.id}
                  className="flex min-h-11 flex-wrap items-center gap-2 py-2"
                  data-testid={`bot-maintainer-${member.id}`}
                >
                  <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-text-secondary">
                    <UserRound className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-20 flex-1 break-all text-base">{member.user_name}</span>
                  <div className="ml-auto flex flex-wrap justify-end gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid={`bot-maintainer-transfer-${member.id}`}
                      aria-label={labels.transferLabel(member.user_name)}
                      disabled={busy}
                      onClick={() => confirmTransfer(member)}
                    >
                      {labels.transfer}
                    </Button>
                    <Button
                      variant="destructive-ghost"
                      size="sm"
                      data-testid={`bot-maintainer-remove-${member.id}`}
                      aria-label={labels.removeLabel(member.user_name)}
                      disabled={busy}
                      onClick={() => void change('remove', member)}
                    >
                      {labels.remove}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2 empty:hidden">
            {page.previous && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="bot-maintainers-previous"
                disabled={saving}
                onClick={() => setPage(page.previous!)}
              >
                {labels.previous}
              </Button>
            )}
            {data?.next_cursor && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="bot-maintainers-next"
                disabled={busy}
                onClick={() => setPage({ cursor: data.next_cursor!, previous: page })}
              >
                {labels.next}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
