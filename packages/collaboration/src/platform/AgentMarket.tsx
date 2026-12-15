// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import {
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Layers,
  Monitor,
  Plus,
  Search,
  SearchX,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { IconButton } from '../controls/IconButton'
import { SegmentedControl } from '../controls/SegmentedControl'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '../controls/Tabs'
import { TextField } from '../controls/TextField'
import { useFocusRequest } from '../dom-events'
import { Button } from '../markdown/Button'
import type { CollaborationOwnedAgent, CollaborationWorkspace } from '../types'
import { AgentMarketCard, AgentProfile, MarketAvatar, type MarketActions } from './AgentMarketCard'
import {
  agentMarketMessages,
  buildAgentMarket,
  type MarketCopy,
  type MarketEntry,
  type MarketFilter,
} from './agentMarketModel'
import type { PlatformMessages } from './platformMessages'
import { navigationMessages } from './navigationMessages'
import type { ResourceScope } from './resourceCatalogModel'
import styles from './AgentMarket.module.css'

interface AgentMarketProps extends MarketActions {
  agents: CollaborationOwnedAgent[]
  workspaces: CollaborationWorkspace[]
  messages: PlatformMessages
  locale: string
  currentUserId?: number
  unavailableSource?: 'local' | 'cloud'
  loadError?: string | null
  onOpenResource?(kind: 'devices'): void
  onRetry?(): void
  onCreate?(): void
}

const emptyFilter: MarketFilter = { query: '', device: false, model: false }
const tabs = ['all', 'shared', 'mine'] as const
const previewSize = 4
const pageSize = 50
const formatCount = (template: string, count: number) =>
  template.replace('{{count}}', String(count))

function MarketSearch({
  scope,
  filter,
  update,
  copy,
}: {
  scope: ResourceScope
  filter: MarketFilter
  update(change: Partial<MarketFilter>): void
  copy: MarketCopy
}) {
  const input = useRef<HTMLInputElement>(null)
  const clear = () => {
    update({ query: '' })
    input.current?.focus()
  }
  return (
    <div className={styles.findLine}>
      <div className={styles.search}>
        <Search aria-hidden="true" />
        <TextField
          ref={input}
          data-testid="collaboration-agents-search"
          placeholder={copy.search}
          aria-label={copy.search}
          value={filter.query}
          onChange={event => update({ query: event.target.value })}
          onKeyDown={event => {
            if (event.key === 'Escape' && !isImeComposingEvent(event) && filter.query) {
              event.preventDefault()
              event.stopPropagation()
              clear()
            }
          }}
        />
        {filter.query && (
          <IconButton
            density="compact"
            type="button"
            aria-label={copy.clearSearch}
            data-testid="collaboration-agents-clear-search"
            onClick={clear}
          >
            <X aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {scope !== 'mine' && (
        <div className={styles.filters}>
          {(['device', 'model'] as const).map(key => {
            const Icon = filter[key] ? Check : key === 'device' ? Monitor : Layers
            return (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="outline"
                data-testid={`collaboration-agents-filter-${key}`}
                aria-pressed={filter[key]}
                onClick={() => update({ [key]: !filter[key] })}
              >
                <Icon aria-hidden="true" />
                {copy[key]}
              </Button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function EmptyMarket({
  scope,
  copy,
  filter,
  total,
  update,
  select,
}: {
  scope: ResourceScope
  copy: MarketCopy
  filter: MarketFilter
  total: number
  update(change: Partial<MarketFilter>): void
  select(category: string): void
}) {
  const active = filter.device || filter.model
  const searching = active || filter.query.trim()
  const Icon = searching ? SearchX : Bot
  const title = active ? copy.noFilterMatch : searching ? copy.noSearchMatch : copy.empty[scope]
  return (
    <div className={styles.empty}>
      <Icon aria-hidden="true" />
      <h2>{title}</h2>
      {!active && (
        <p>{!searching ? copy.emptyHint[scope] : total ? copy.otherMatches : copy.searchHint}</p>
      )}
      {searching && (
        <div className={styles.actions}>
          {active && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="collaboration-agents-clear-filters"
              onClick={() => update({ device: false, model: false })}
            >
              {copy.clearFilters}
            </Button>
          )}
          {total ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="collaboration-agents-all-matches"
              onClick={() => select('')}
            >
              {formatCount(copy.allMatches, total)}
            </Button>
          ) : (
            !active && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="collaboration-agents-reset"
                onClick={() => {
                  update(emptyFilter)
                  if (scope === 'all') select('')
                }}
              >
                {copy.resetSearch}
              </Button>
            )
          )}
        </div>
      )}
    </div>
  )
}

export function AgentMarket({
  agents,
  workspaces,
  currentUserId,
  messages,
  locale,
  onOpenResource,
  onCreate,
  unavailableSource,
  loadError,
  onRetry,
  ...actions
}: AgentMarketProps) {
  const language = locale === 'zh-CN' ? 'zh-CN' : 'en'
  const copy = agentMarketMessages[language]
  const navigation = navigationMessages[language]
  const catalog = useMemo(
    () => buildAgentMarket(agents, workspaces, copy, currentUserId),
    [agents, workspaces, copy, currentUserId]
  )
  const [scope, setScope] = useState<ResourceScope>('all')
  const [category, setCategory] = useState('')
  const [filters, setFilters] = useState({
    all: emptyFilter,
    shared: emptyFilter,
    mine: emptyFilter,
  })
  const [selectedId, setSelectedId] = useState<string>()
  const profile = selectedId ? catalog.byId.get(selectedId) : undefined
  if (selectedId && !profile) setSelectedId(undefined)
  const [pageIndex, setPageIndex] = useState(0)
  const content = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<{ selector: string }>()
  useFocusRequest(content, focus, {
    enabled: Boolean(focus),
    selector: focus?.selector,
    preventScroll: true,
  })
  const changePage = (index: number) => {
    setPageIndex(index)
    if (content.current) content.current.scrollTop = 0
  }
  const filter = filters[scope]
  const update = (change: Partial<MarketFilter>) => {
    changePage(0)
    setFilters(current => ({ ...current, [scope]: { ...current[scope], ...change } }))
  }
  const active = filter.query.trim() || filter.device || filter.model
  const discover = scope === 'all'
  const selected = discover && catalog.hasCategory(category) ? category : ''
  const search = useSyncExternalStore(
    filter.query.trim() ? catalog.search.subscribe : subscribeIdleResource,
    catalog.search.getSnapshot,
    catalog.search.getSnapshot
  )
  const { items, total } = useMemo(
    () => catalog.filter(scope, filter, selected, search.data),
    [catalog, scope, filter, selected, search.data]
  )
  const options = useMemo(
    () => [
      { value: '', label: messages.allSources, testId: 'collaboration-agents-category-all' },
      ...catalog.sections.map(({ category: value, label }) => ({
        value,
        label,
        testId: `collaboration-agents-category-${value}`,
      })),
    ],
    [catalog, messages.allSources]
  )
  const select = (value: string) => {
    setCategory(value)
    changePage(0)
    setFocus({ selector: 'button[data-checked]' })
  }
  const renderGrid = (rows: MarketEntry[], showCategory: boolean) => {
    const pages = Math.ceil(rows.length / pageSize)
    const page = Math.min(pageIndex, pages - 1)
    const openPage = (index: number) => {
      changePage(index)
      setFocus({ selector: '[data-testid^="collaboration-agents-profile-"]' })
    }
    return (
      <>
        <div className={styles.grid}>
          {rows.slice(page * pageSize, (page + 1) * pageSize).map(item => (
            <AgentMarketCard
              key={item.agent.id}
              item={item}
              scope={scope}
              copy={copy}
              messages={messages}
              actions={actions}
              showCategory={showCategory}
              onOpen={() => setSelectedId(item.agent.id)}
            />
          ))}
        </div>
        {pages > 1 && (
          <div className="mt-3 flex items-center justify-end gap-2">
            <IconButton
              type="button"
              aria-label={navigation.previous}
              disabled={!page}
              showTooltip={page > 0}
              data-testid="collaboration-agents-previous"
              onClick={() => openPage(page - 1)}
            >
              <ChevronLeft aria-hidden="true" />
            </IconButton>
            <span className="text-sm text-text-secondary" aria-live="polite">
              {page + 1} / {pages}
            </span>
            <IconButton
              type="button"
              aria-label={navigation.next}
              disabled={page + 1 === pages}
              showTooltip={page + 1 < pages}
              data-testid="collaboration-agents-next"
              onClick={() => openPage(page + 1)}
            >
              <ChevronRight aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </>
    )
  }
  return (
    <div className={styles.page} data-testid="collaboration-agents-page">
      {profile && (
        <AgentProfile
          item={profile}
          onBack={() => setSelectedId(undefined)}
          scope={scope}
          messages={messages}
          actions={actions}
          copy={copy}
        />
      )}
      <TabsRoot
        value={scope}
        onValueChange={next => {
          if (next === 'all' || next === 'shared' || next === 'mine') {
            setScope(next)
            setPageIndex(0)
          }
        }}
        render={<div className={styles.list} hidden={Boolean(profile)} />}
      >
        <header className={styles.header}>
          <div>
            <h1>{messages.agents}</h1>
            <p>{copy.subtitle}</p>
          </div>
          <div className={styles.actions}>
            {onOpenResource && (
              <nav aria-label={copy.resources}>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  data-testid="collaboration-primary-devices"
                  onClick={() => onOpenResource('devices')}
                >
                  <Monitor aria-hidden="true" />
                  {messages.devices}
                </Button>
              </nav>
            )}
            {onCreate && (
              <Button
                variant="primary"
                type="button"
                size="sm"
                data-testid="collaboration-agents-create"
                onClick={onCreate}
              >
                <Plus aria-hidden="true" />
                {messages.createAgent}
              </Button>
            )}
          </div>
        </header>
        <div className={styles.toolbar}>
          <TabsList appearance="surface" aria-label={messages.agents} className={styles.tabs}>
            {tabs.map(tab => (
              <TabsTab
                appearance="surface"
                key={tab}
                type="button"
                value={tab}
                data-testid={`collaboration-agents-scope-${tab}`}
              >
                {copy.tabs[tab]}
              </TabsTab>
            ))}
          </TabsList>
          <MarketSearch filter={filter} scope={scope} update={update} copy={copy} />
        </div>
        <TabsPanel
          key={scope}
          ref={content}
          value={scope}
          className={styles.body}
          data-testid={`collaboration-agents-panel-${scope}`}
        >
          {discover && catalog.sections.length > 1 && (
            <SegmentedControl
              className={styles.categories}
              label={copy.category}
              value={selected}
              options={options}
              onChange={select}
            />
          )}
          {(loadError || unavailableSource) && (
            <div role="alert" className="flex items-center gap-2 py-3 text-sm text-text-secondary">
              {loadError || (unavailableSource && copy.unavailable[unavailableSource])}
              <Button
                variant="ghost"
                type="button"
                size="sm"
                data-testid="collaboration-agents-retry"
                onClick={onRetry}
              >
                {copy.retry}
              </Button>
            </div>
          )}
          {filter.query.trim() && !search.data ? (
            <p className={styles.matches} role="status">
              {messages.loading}
            </p>
          ) : !items.length ? (
            !loadError &&
            !unavailableSource && (
              <EmptyMarket
                scope={scope}
                copy={copy}
                filter={filter}
                total={total}
                update={update}
                select={select}
              />
            )
          ) : !discover || active ? (
            <>
              {active && (
                <p className={styles.matches} role="status">
                  {formatCount(copy.matchCount, items.length)}
                </p>
              )}
              {renderGrid(items, true)}
            </>
          ) : (
            <div className={styles.groups}>
              {catalog.sections.map(({ category: value, label, items: rows }) => {
                if (selected && selected !== value) return null
                const preview =
                  !selected && catalog.sections.length > 1 && rows.length > previewSize
                return (
                  <section
                    key={value}
                    aria-label={label}
                    data-testid={`collaboration-agents-section-${value}`}
                  >
                    <div className={styles.sectionTitle}>
                      <h2>{label}</h2>
                      <span>{rows.length}</span>
                    </div>
                    {renderGrid(preview ? rows.slice(0, previewSize) : rows, false)}
                    {preview && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={styles.more}
                        data-testid={`collaboration-agents-more-${value}`}
                        onClick={() => select(value)}
                      >
                        <span className={styles.faces}>
                          {rows.slice(previewSize, previewSize + 3).map(item => (
                            <MarketAvatar item={item} key={item.agent.id} />
                          ))}
                        </span>
                        {formatCount(copy.showMore, rows.length)}
                        <ChevronRight aria-hidden="true" />
                      </Button>
                    )}
                  </section>
                )
              })}
            </div>
          )}
        </TabsPanel>
      </TabsRoot>
    </div>
  )
}
