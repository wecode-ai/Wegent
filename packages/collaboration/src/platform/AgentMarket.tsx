// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementBadge, AgreementListView } from './AgreementCenter'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import section from './CollaborationSection.module.css'
import { AgentSearchField } from './AgentSearchField'
import { useAgentSearch } from './agentSearch'
import { Bot, Check, ChevronRight, Layers, Monitor, Plus, SearchX } from 'lucide-react'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { ListPagination } from '../controls/ListPagination'
import { SegmentedControl } from '../controls/SegmentedControl'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '../controls/Tabs'
import { useFocusRequest } from '../dom-events'
import { Button } from '../markdown/Button'
import type { CollaborationOwnedAgent, CollaborationWorkspace } from '../types'
import { AgentMarketCard, AgentProfile, type MarketActions } from './AgentMarketCard'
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
  scope: ResourceScope
  pending?: boolean
  onScopeChange?(scope: ResourceScope): void
  onRetry?(): void
  projectFilter?: ReactNode
  onCreate?(): void
}

const emptyFilter: MarketFilter = { query: '', device: false, model: false }
const tabs = ['all', 'shared', 'mine'] as const
const previewSize = 4
const pageSize = 50
const formatCount = (template: string, count: number) =>
  template.replace('{{count}}', String(count))

function MarketSearch({
  projectFilter,
  scope,
  filter,
  update,
  copy,
}: {
  projectFilter?: ReactNode
  scope: ResourceScope
  filter: MarketFilter
  update(change: Partial<MarketFilter>): void
  copy: MarketCopy
}) {
  return (
    <div className={styles.findLine}>
      <AgentSearchField
        label={copy.search}
        clearLabel={copy.clearSearch}
        value={filter.query}
        onChange={query => update({ query })}
        testId="collaboration-agents-search"
        clearTestId="collaboration-agents-clear-search"
      />
      {projectFilter}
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
  projectFilter,
  onCreate,
  unavailableSource,
  loadError,
  scope,
  pending,
  onScopeChange,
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
    setFilters(current => ({
      ...current,
      [scope]: { ...current[scope], ...change },
    }))
  }
  const active = filter.query.trim() || filter.device || filter.model
  const discover = scope === 'all'
  const selected = discover && catalog.hasCategory(category) ? category : ''
  const showCategories =
    catalog.sections.length > 1 || catalog.sections[0]?.items.length > previewSize
  const search = useAgentSearch(catalog.search, filter.query)
  const searching = Boolean(filter.query.trim() && !search.data)
  const { items, total } = useMemo(
    () => catalog.filter(scope, filter, selected, search.data),
    [catalog, scope, filter, selected, search.data]
  )
  const options = useMemo(
    () => [
      {
        value: '',
        label: messages.allSources,
        testId: 'collaboration-agents-category-all',
      },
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
        <ListPagination
          page={page}
          pages={pages}
          navigation={navigation}
          testId="collaboration-agents"
          openPage={openPage}
        />
      </>
    )
  }
  return (
    <div className={styles.page} data-testid="collaboration-agents-page">
      {profile && (
        <AgentProfile
          locale={language}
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
            onScopeChange?.(next)
            setPageIndex(0)
          }
        }}
        render={<div className={styles.list} hidden={Boolean(profile)} />}
      >
        <CollaborationSectionHeader
          icon={Bot}
          title={messages.agents}
          actions={
            <>
              {onOpenResource && (
                <nav aria-label={copy.resources}>
                  <Button
                    variant="ghost"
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
            </>
          }
        >
          {' '}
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
                  {tab === 'mine' && <AgreementBadge />}
                </TabsTab>
              ))}
            </TabsList>
          </div>
        </CollaborationSectionHeader>
        <div className={`${section.body} flex w-full min-h-0 flex-1 flex-col`}>
          <MarketSearch
            projectFilter={projectFilter}
            filter={filter}
            scope={scope}
            update={update}
            copy={copy}
          />
          <TabsPanel
            key={scope}
            ref={content}
            value={scope}
            className={styles.body}
            data-testid={`collaboration-agents-panel-${scope}`}
          >
            {scope === 'mine' && !profile && <AgreementListView view="inbox" />}
            {discover && showCategories && (
              <div className={styles.categories}>
                <SegmentedControl
                  className="w-max min-w-full md:w-max"
                  label={copy.category}
                  value={selected}
                  options={options}
                  onChange={select}
                />
              </div>
            )}
            {(loadError || unavailableSource) && (
              <div
                role="alert"
                className="flex items-center gap-2 py-3 text-sm text-text-secondary"
              >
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
            {(pending || searching) && (
              <p className={styles.matches} role="status">
                {messages.loading}
              </p>
            )}
            {searching || !items.length ? (
              !searching &&
              !pending &&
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
                  const preview = !selected && rows.length > previewSize
                  return (
                    <section
                      key={value}
                      aria-label={label}
                      data-testid={`collaboration-agents-section-${value}`}
                    >
                      <div className={styles.sectionTitle}>
                        <h2>{label}</h2>
                        {!preview && <span>{rows.length}</span>}
                        {preview && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={styles.more}
                            data-testid={`collaboration-agents-more-${value}`}
                            onClick={() => select(value)}
                          >
                            {formatCount(copy.showMore, rows.length)}
                            <ChevronRight aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                      {renderGrid(preview ? rows.slice(0, previewSize) : rows, false)}
                    </section>
                  )
                })}
              </div>
            )}
          </TabsPanel>
        </div>
      </TabsRoot>
    </div>
  )
}
