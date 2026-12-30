// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  createAsyncResource,
  subscribeIdleResource,
  getIdleResourceSnapshot,
} from '@wegent/chat-core/async-resource'
import { useDocumentEvent, useWindowEvent } from '../dom-events'
import type { CollaborationLocale } from '../i18n'
import type {
  Agreement,
  AgreementAction,
  AgreementList,
  AgentAgreements,
} from '../ports/AgentAgreements'
import { Button } from '../markdown/Button'
import { usePanelData } from './usePanelData'

const messages = {
  zh: {
    title: { joined: '已加入的项目', project: '发出的邀请', team: '项目邀请', inbox: '项目邀请' },
    actions: { withdraw: '撤回邀请', accept: '接受全部条款', reject: '拒绝邀请' },
    success: {
      accept: '已加入项目',
      reject: '已拒绝邀请',
      leave: '已退出项目',
      withdraw: '已撤回邀请',
    },
    joined: '已加入',
    rejected: '已拒绝',
    outgoing: '待对方确认',
    unread: '未读 · 待确认',
    pending: '待确认',
  },
  en: {
    title: {
      joined: 'Joined projects',
      project: 'Sent invitations',
      team: 'Project invitations',
      inbox: 'Project invitations',
    },
    actions: { withdraw: 'Withdraw', accept: 'Accept all terms', reject: 'Decline' },
    success: {
      accept: 'Joined project',
      reject: 'Invitation declined',
      leave: 'Left project',
      withdraw: 'Invitation withdrawn',
    },
    joined: 'Joined',
    rejected: 'Declined',
    outgoing: 'Awaiting approval',
    unread: 'Unread · Pending',
    pending: 'Pending',
  },
}
export const AgreementPageVisible = createContext(true)
const Center = createContext<{
  api?: AgentAgreements
  zh: boolean
  count: number
  snapshot?: { count: number }
  refresh: () => void
}>({ zh: true, count: 0, refresh: () => {} })
export function AgreementCenter({
  api,
  locale,
  children,
}: {
  api?: AgentAgreements
  locale: CollaborationLocale
  children: ReactNode
}) {
  const counter = useMemo(
    () =>
      createAsyncResource('agent-invitations', () => api!.count(), {
        refreshIntervalMs: 60000,
        refreshIntervalMode: 'after-settle',
        refreshEnabled: () => !document.hidden,
      }),
    [api]
  )
  const state = useSyncExternalStore(
    api ? counter.subscribe : subscribeIdleResource,
    counter.getSnapshot,
    getIdleResourceSnapshot
  )
  const refresh = useCallback(() => {
    if (api) void counter.reload()
  }, [api, counter])
  useDocumentEvent(
    'visibilitychange',
    () => {
      if (!document.hidden) refresh()
    },
    { enabled: !!api }
  )
  const count = state.data?.count ?? 0
  const value = useMemo(
    () => ({ api, zh: locale === 'zh-CN', count, snapshot: state.data, refresh }),
    [api, locale, count, state.data, refresh]
  )
  return <Center.Provider value={value}>{children}</Center.Provider>
}
export function AgreementBadge() {
  const { count, zh } = useContext(Center)
  return count ? (
    <span
      className="ml-1 rounded-full bg-text-primary px-1.5 text-xs text-background"
      aria-label={zh ? count + ' 份未读邀请' : count + ' unread invitations'}
    >
      {count > 99 ? '99+' : count}
    </span>
  ) : null
}
export function AgreementListView({
  view,
  team,
  project,
  onReapply,
  onAccepted,
}: {
  onAccepted?: () => void
  view: AgreementList
  team?: number
  project?: string
  onReapply?: (team: number) => void
}) {
  const { api, zh, snapshot, refresh } = useContext(Center)
  const [pages, setPages] = useState<string[]>([])
  const before = pages.at(-1)
  const visible = useContext(AgreementPageVisible)
  const revision = view === 'inbox' || view === 'team' ? snapshot : undefined
  const load = useMemo(
    () => () => api!.list(view, team, project, before),
    [api, view, team, project, before]
  )
  const state = usePanelData(load, !!api && visible, revision)
  const [expanded, expand] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [notice, setNotice] = useState('')
  useWindowEvent('focus', () => void state.refresh(), {
    enabled: !!api && visible && view === 'project',
  })
  if (!api || !visible) return null
  const copy = zh ? messages.zh : messages.en
  const joined = view === 'joined'
  const outgoing = view === 'project'
  async function submit(action: Exclude<AgreementAction, { action: 'invite' | 'policy' }>) {
    if (!api || busy) return
    setBusy(true)
    setError(false)
    setNotice('')
    try {
      await api.change(action)
      if (action.action === 'accept') onAccepted?.()
      if (action.action !== 'read') {
        expand('')
        setNotice(copy.success[action.action])
      }
      if (view === 'team' || view === 'inbox') {
        refresh()
        state.setData(
          page =>
            page && {
              ...page,
              items: page.items.flatMap(item => {
                if (!('id' in action) || item.id !== action.id) return [item]
                return action.action === 'read' ? [{ ...item, unread: 0 }] : []
              }),
            }
        )
      } else {
        await state.refresh()
      }
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  function row(item: Agreement) {
    const open = expanded === item.id
    const rejected = item.status === 'rejected'
    const self = zh ? '项目自备' : 'Provided by project'
    const title = outgoing
      ? item.agent
      : view === 'inbox'
        ? item.agent + ' → ' + item.project_name
        : item.project_name
    return (
      <li key={item.id} className="py-2">
        <Button
          type="button"
          variant="ghost"
          className="flex min-h-11 w-full justify-between gap-2 md:min-h-8"
          disabled={busy}
          data-testid={'agreement-open-' + item.id}
          aria-expanded={open}
          onClick={() => {
            expand(open ? '' : item.id)
            if (!open && !outgoing && item.unread)
              void submit({ team: item.team, id: item.id, action: 'read' })
          }}
        >
          <span className="truncate">{title}</span>
          <span className="shrink-0 text-xs text-text-secondary">
            {joined
              ? copy.joined
              : rejected
                ? copy.rejected
                : outgoing
                  ? copy.outgoing
                  : item.unread
                    ? copy.unread
                    : copy.pending}{' '}
            {open ? '−' : '+'}
          </span>
        </Button>
        {open && (
          <div className="space-y-2 px-3 py-2 text-sm">
            <p>
              {item.project_name} · #{item.project}{' '}
              {item.requester && ' · ' + (zh ? '邀请人 ' : 'Invited by ') + item.requester}
            </p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1">
              <dt>{zh ? '智能体' : 'Agent'}</dt>
              <dd>{item.agent}</dd>
              <dt>{zh ? '模型' : 'Model'}</dt>
              <dd>{item.model ?? self}</dd>
              <dt>{zh ? '运行环境' : 'Environment'}</dt>
              <dd>{item.device ?? self}</dd>
            </dl>
            <p className="text-text-secondary">
              {joined
                ? zh
                  ? '退出后项目将失去此智能体及配套授权，进行中的执行将请求取消。再次邀请需要你确认。'
                  : 'Leaving revokes access and requests cancellation of running work. New invitations require your approval.'
                : zh
                  ? '仅限本项目通过该智能体使用。使用提供方的资源会消耗其额度。'
                  : 'Only this project can use these resources through this agent. Usage is charged to the provider.'}
            </p>
            <div className="flex justify-end gap-2">
              {joined ? (
                <Button
                  variant="outline"
                  type="button"
                  disabled={busy}
                  data-testid={'agreement-leave-' + item.id}
                  onClick={() =>
                    void submit({
                      action: 'leave',
                      team: item.team,
                      project: item.project,
                      binding: item.id,
                    })
                  }
                >
                  {zh ? '确认退出项目' : 'Confirm departure'}
                </Button>
              ) : rejected ? (
                <Button
                  type="button"
                  data-testid={'agreement-reapply-' + item.id}
                  onClick={() => onReapply?.(item.team)}
                >
                  {zh ? '调整并重新邀请' : 'Revise and invite again'}
                </Button>
              ) : (
                (outgoing ? (['withdraw'] as const) : (['reject', 'accept'] as const)).map(
                  action => (
                    <Button
                      key={action}
                      type="button"
                      variant={action === 'accept' ? 'primary' : 'outline'}
                      disabled={busy}
                      data-testid={'agreement-' + action + '-' + item.id}
                      onClick={() => void submit({ action, team: item.team, id: item.id })}
                    >
                      {copy.actions[action]}
                    </Button>
                  )
                )
              )}
            </div>
          </div>
        )}
      </li>
    )
  }
  if (
    !state.loading &&
    !joined &&
    !pages.length &&
    !state.data?.items.length &&
    !state.error &&
    !notice &&
    !error
  )
    return null
  return (
    <section data-testid={'agreements-' + view} className="space-y-2 border-b border-border py-3">
      <h3 className="font-medium">{copy.title[view]}</h3>
      {state.loading && !state.data && <p role="status">{zh ? '正在加载…' : 'Loading…'}</p>}
      {notice && <p role="status">{notice}</p>}
      {error || state.error ? (
        <p role="alert">
          {zh
            ? '邀请或权限可能已变化，请刷新核对。'
            : 'Could not confirm current terms. Review again.'}
          <Button
            type="button"
            variant="ghost"
            data-testid={'agreement-retry-' + view}
            onClick={() => {
              setError(false)
              void state.refresh()
            }}
          >
            {zh ? '刷新' : 'Refresh'}
          </Button>
        </p>
      ) : null}
      {joined && !state.loading && !state.error && !state.data?.items.length && (
        <p className="text-sm text-text-secondary">{zh ? '尚未加入项目' : 'No joined projects'}</p>
      )}
      <ul className="divide-y divide-border">{state.data?.items.map(row)}</ul>
      {pages.length > 0 && (
        <Button
          type="button"
          data-testid={'agreement-prev-' + view}
          onClick={() => setPages(pages.slice(0, -1))}
        >
          {zh ? '上一页' : 'Previous'}
        </Button>
      )}
      {state.data?.next && (
        <Button
          type="button"
          data-testid={'agreement-next-' + view}
          onClick={() => setPages([...pages, state.data!.next!])}
        >
          {zh ? '下一页' : 'Next'}
        </Button>
      )}
    </section>
  )
}
