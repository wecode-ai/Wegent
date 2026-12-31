// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useMemo, useState, useSyncExternalStore } from 'react'
import type { Account, Bot, Client } from './BotAccessPanel'

export interface ImpersonationTarget extends Bot {
  is_active: boolean
}

interface Permissions {
  is_admin: boolean
  can_create_bot: boolean
}

interface TargetList extends Permissions {
  items: ImpersonationTarget[]
  next_cursor: string | null
}

interface Page {
  search: string
  cursor?: string
  previous?: Page
}

interface Options {
  searchDelayMs?: number
  timeoutMs?: number
}

export function useAccountTargets(
  client: Client,
  actor: Account,
  { searchDelayMs, timeoutMs }: Options
) {
  const [page, setPage] = useState<Page>({ search: '' })
  // Retain the form and search controls while loading a different page.
  const [permissions, setPermissions] = useState<Permissions>()
  const resource = useMemo(
    () =>
      createAsyncResource(
        'impersonation-targets',
        signal => {
          const params = new URLSearchParams()
          if (page.search.trim()) params.set('search', page.search.trim())
          if (page.cursor) params.set('cursor', page.cursor)
          return client.get<TargetList>(
            '/users/impersonation-targets' + (params.size ? '?' + params : ''),
            {
              signal: timeoutMs
                ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
                : signal,
              cache: 'no-store',
            }
          )
        },
        {
          delayMs: page.search && !page.cursor ? searchDelayMs : 0,
          success: ({ is_admin, can_create_bot }) => setPermissions({ is_admin, can_create_bot }),
        }
      ),
    [client, page, searchDelayMs, timeoutMs]
  )
  const { data, status } = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const isAdmin = permissions?.is_admin
  const canCreate = permissions?.can_create_bot
  return {
    data,
    page,
    isAdmin,
    canCreate,
    loading: status === 'loading' || status === 'idle',
    failed: status === 'error',
    search: (search: string) => setPage({ search }),
    refresh: resource.reload,
    previous: () => page.previous && setPage(page.previous),
    next: () =>
      data?.next_cursor &&
      setPage({
        search: page.search,
        cursor: data.next_cursor,
        previous: page,
      }),
    botDraft(name: string, selectedOwner?: Account) {
      const owner = (isAdmin && selectedOwner) || actor
      const user_name = name.trim()
      const length = Array.from(user_name).length
      const valid = canCreate && length >= 2 && length <= 50 && !/\p{Cc}/u.test(user_name)
      return {
        owner,
        create: valid
          ? () =>
              client.post<ImpersonationTarget>(
                '/users/bot-accounts',
                {
                  user_name,
                  ...(actor.id === owner.id ? {} : { owner_id: owner.id }),
                },
                {
                  signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
                }
              )
          : undefined,
      }
    },
  }
}
