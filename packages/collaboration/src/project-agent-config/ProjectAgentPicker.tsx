// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useChoiceSearch } from '../controls/choiceSearch'
import { useFocusRequest } from '../dom-events'
import { RadioGroup, Radio } from '../controls/RadioGroup'
import { AgentAvatar } from '../agent-form/AgentAvatar'
import { Bot, Check, Folder, Info, Plus, Search, SearchX } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { TextField as ControlInput } from '../controls/TextField'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { CollaborationOwnedAgent } from '../types'
import { Tooltip } from '../controls/Tooltip'

export interface InvitationChoice {
  id: string
  name: string
  description?: string
  detail?: string
  added?: boolean
}

interface PickerProps {
  binding?: import('react').ReactNode
  selectedId: string
  loading: boolean
  loadError: string | null
  error: string | null
  busy: boolean
  translate: CollaborationTranslate
  onSelect(id: string): void
  onRetry(): void
  onCreate?: () => void
  onCreateExternal?: () => void
  onClose(): void
  reviewLabel?: string
  onAdd(): void
}

const pageSize = 50
const searchableFields = (item: InvitationChoice) => [item.name, item.description, item.detail]

function invitationSource(agent: CollaborationOwnedAgent, t: CollaborationTranslate) {
  // The local personal folder is storage, not a workspace sharing grant.
  if (agent.location === 'local') {
    return [t('todo.agent_picker_personal', '我的智能体'), t('todo.location_local', '本地')]
  }
  if (agent.owner_type === 'workspace') {
    return [t('todo.agent_picker_shared', '分组共享'), agent.owner_name]
  }
  return [!agent.shared && t('todo.agent_picker_personal', '我的智能体'), agent.owner_name]
}

export function projectInvitationHint(t: CollaborationTranslate) {
  return t(
    'todo.add_project_agent_description',
    '本次邀请仅向当前项目共享智能体定义。个人和组的设备、模型授权不会转移给项目。智能体所有者可在「权限与共享」中单独授权项目。'
  )
}

export function ProjectAgentPicker({
  agents,
  addedTeamIds,
  scope,
  localProject,
  ...props
}: PickerProps & {
  agents: CollaborationOwnedAgent[]
  addedTeamIds: Set<number>
  scope: 'project' | 'workspace'
  localProject?: boolean
}) {
  const t = props.translate
  const choices = useMemo(
    () =>
      agents.map(agent => ({
        id: String(agent.team_id ?? agent.id),
        name: agent.name,
        description: agent.capabilityDescription,
        detail: [
          ...invitationSource(agent, t),
          localProject && agent.hasFixedDevice && t('todo.project_run_provided_device', '自带设备'),
          localProject && agent.hasFixedModel && t('todo.project_run_provided_model', '自带模型'),
        ]
          .filter(Boolean)
          .join(' · '),
        added: agent.team_id != null && addedTeamIds.has(agent.team_id),
      })),
    [agents, addedTeamIds, localProject, t]
  )
  const hint =
    scope === 'workspace'
      ? t(
          'todo.agent_picker_workspace_share',
          '添加后分组内项目可复用此智能体。原定义和私人凭据仍按原权限管理。'
        )
      : localProject
        ? t(
            'todo.local_agent_invitation_hint',
            '将智能体加入当前本地项目，沿用它在此设备上的配置。'
          )
        : projectInvitationHint(t)
  return (
    <InvitationPicker {...props} choices={choices} hint={hint} workspace={scope === 'workspace'} />
  )
}

export function InvitationPicker({
  choices,
  binding,
  hint,
  configure,
  pickProject = false,
  workspace = false,
  selectedId,
  loading,
  loadError,
  error,
  busy,
  translate: t,
  onSelect,
  onRetry,
  onCreate,
  onCreateExternal,
  onClose,
  reviewLabel,
  onAdd,
}: PickerProps & {
  choices: InvitationChoice[]
  hint?: string
  configure?: { label: string; onSelect(): void }
  pickProject?: boolean
  workspace?: boolean
}) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useFocusRequest(searchRef, undefined, {
    enabled: !workspace,
    restoreFocus: true,
  })
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const index = useMemo(() => new Map(choices.map(item => [item.id, item])), [choices])
  const search = useChoiceSearch(choices, searchableFields, Boolean(normalizedQuery))
  const results = normalizedQuery ? search.find(normalizedQuery) : choices
  const pages = Math.ceil(results.length / pageSize)
  const current = Math.max(0, Math.min(page, pages - 1))
  const visible = results.slice(current * pageSize, (current + 1) * pageSize)
  const selected = index.get(selectedId)
  const canAdd = Boolean(selected && !selected.added && !loading && !loadError && !busy)
  const listLabel = pickProject
    ? t('todo.invite_choose_project', '选择一个项目')
    : t('todo.agent_picker_list', '选择一个智能体')
  const searchLabel = pickProject
    ? t('todo.invite_search_project', '搜索项目')
    : t('todo.agent_picker_search', '搜索智能体')
  const loadingLabel = pickProject
    ? t('todo.invite_loading_projects', '正在加载项目…')
    : t('todo.agent_picker_loading', '正在加载智能体…')
  const pending = loading || (!loadError && search.pending)
  const changePage = (value: number) => {
    setPage(value)
    if (listRef.current) listRef.current.scrollTop = 0
  }
  return (
    <div
      className="flex min-h-0 flex-col"
      data-testid={pickProject ? 'agent-invite-projects' : undefined}
    >
      <div className="flex shrink-0 items-center gap-2 px-5 pb-4 pt-1">
        <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-background px-3 text-text-secondary keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/20 md:h-9">
          <Search aria-hidden="true" className="h-4 w-4 shrink-0" />
          <ControlInput
            appearance="plain"
            ref={searchRef}
            type="search"
            data-testid={pickProject ? 'agent-invite-project' : 'project-agent-search'}
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={event => {
              setQuery(event.target.value)
              changePage(0)
            }}
            disabled={busy}
            className="min-w-0 flex-1 placeholder:text-text-secondary"
          />
        </label>
        {onCreate ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="project-agent-mode-create"
            onClick={onCreate}
            disabled={busy}
            className="h-11 shrink-0 gap-1.5 rounded-lg text-text-secondary disabled:opacity-40 md:h-9"
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
            {t('todo.create_agent', '新建智能体')}
          </Button>
        ) : null}
      </div>
      {onCreateExternal ? (
        <div className="px-5 pb-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCreateExternal}
            disabled={busy}
            data-testid="project-agent-connect-external"
          >
            {t('todo.connect_external_agent', '接入外部智能体')}
          </Button>
        </div>
      ) : null}
      <div className="flex shrink-0 items-center justify-between px-5 pb-2 text-xs text-text-secondary">
        <span>{pending ? loadingLabel : listLabel}</span>
        {!pending && !loadError ? <span>{results.length}</span> : null}
      </div>
      <div
        ref={listRef}
        className={
          workspace
            ? 'max-h-72 min-h-0 shrink overflow-y-auto overscroll-contain px-3 pb-3'
            : 'min-h-0 overflow-y-auto overscroll-contain px-3 pb-3'
        }
        data-testid="project-agent-picker-content"
        aria-busy={pending}
      >
        {pending ? (
          <div role="status" data-testid="project-agent-candidates-loading">
            <span className="sr-only">{loadingLabel}</span>
            {Array.from({ length: 4 }, (_, index) => (
              <div
                key={index}
                aria-hidden="true"
                className="flex h-16 items-center gap-3 rounded-lg px-3 motion-safe:animate-pulse"
              >
                <div className="h-9 w-9 shrink-0 rounded-lg bg-muted" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-1/3 rounded bg-muted" />
                  <div className="h-2.5 w-1/2 rounded bg-muted" />
                </div>
              </div>
            ))}
          </div>
        ) : loadError || search.failed ? (
          <div
            role="alert"
            data-testid="project-agent-candidates-error"
            className="flex h-full flex-col items-center justify-center gap-2 px-5 text-center"
          >
            <Bot aria-hidden="true" className="mb-1 h-6 w-6 text-text-secondary" />
            <p className="text-sm font-medium text-text-primary">
              {pickProject
                ? t('todo.invite_load_failed', '无法加载项目')
                : t('todo.agent_picker_load_failed', '无法加载智能体')}
            </p>
            <p className="max-w-full break-words text-xs text-text-secondary">{loadError}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="project-agent-candidates-retry"
              onClick={() => {
                searchRef.current?.focus()
                onRetry()
              }}
              className="mt-2 min-h-11 rounded-lg md:min-h-8"
            >
              {t('common.retry', '重试')}
            </Button>
          </div>
        ) : visible.length ? (
          <RadioGroup
            value={selectedId}
            name="project-agent-candidate"
            aria-label={listLabel}
            onValueChange={next => {
              if (next === null) return
              const item = index.get(next)
              if (item && !busy && !item.added) onSelect(next)
            }}
            render={<div />}
            data-testid="project-agent-wegent-team"
            className="space-y-1"
          >
            {visible.map(item => {
              const { id, added } = item
              const checked = id === selectedId
              return (
                <Radio
                  key={id}
                  value={id}
                  data-testid={
                    pickProject ? `agent-invite-project-option-${id}` : `project-agent-option-${id}`
                  }
                  aria-label={item.name}
                  disabled={added || busy}
                  className={`flex min-h-16 w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left ${added || busy ? 'cursor-default' : 'cursor-pointer hover:bg-muted/60'} ${checked ? 'bg-muted' : ''} keyboard:focus-within:ring-2 keyboard:focus-within:ring-inset keyboard:focus-within:ring-focus/20`}
                >
                  {pickProject ? (
                    <span
                      aria-hidden="true"
                      className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-muted text-text-secondary"
                    >
                      <Folder className="h-5 w-5" />
                    </span>
                  ) : (
                    <AgentAvatar name={item.name} />
                  )}
                  <span className="min-w-0 flex-1">
                    <Tooltip label={item.name ?? ''} onlyWhenTruncated="not-full">
                      <span className="block truncate text-sm font-medium text-text-primary">
                        {item.name}
                      </span>
                    </Tooltip>
                    {item.description && (
                      <span className="mt-0.5 block truncate text-xs text-text-secondary">
                        {item.description}
                      </span>
                    )}
                    {item.detail && (
                      <Tooltip label={item.detail ?? ''} onlyWhenTruncated="not-full">
                        <span className="mt-0.5 block truncate text-xs text-text-secondary">
                          {item.detail}
                        </span>
                      </Tooltip>
                    )}
                  </span>
                  {added ? (
                    <span className="text-xs text-text-secondary">
                      {t('todo.agent_picker_added', '已添加')}
                    </span>
                  ) : (
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${checked ? 'border-text-primary bg-text-primary text-background' : 'border-border'}`}
                    >
                      {checked ? <Check aria-hidden="true" className="h-3 w-3" /> : null}
                    </span>
                  )}
                </Radio>
              )
            })}
          </RadioGroup>
        ) : (
          <div
            data-testid="project-agent-wegent-empty"
            className="flex h-full flex-col items-center justify-center gap-2 px-5 text-center"
          >
            {normalizedQuery ? (
              <SearchX aria-hidden="true" className="mb-1 h-6 w-6 text-text-secondary" />
            ) : (
              <Bot aria-hidden="true" className="mb-1 h-6 w-6 text-text-secondary" />
            )}
            <p className="text-sm font-medium text-text-primary">
              {pickProject
                ? normalizedQuery
                  ? t('todo.invite_no_match', '没有匹配的项目')
                  : t('todo.invite_no_projects', '暂无可邀请的项目')
                : normalizedQuery
                  ? t('todo.agent_picker_no_match', '没有匹配的智能体')
                  : t('todo.agent_picker_empty', '还没有可添加的智能体')}
            </p>
            <p className="text-xs text-text-secondary">
              {normalizedQuery
                ? t('todo.agent_picker_try_search', '试试其他名称，或清除搜索。')
                : pickProject
                  ? null
                  : onCreate
                    ? t('todo.agent_picker_create_hint', '新建一个智能体，让它协助处理任务。')
                    : t('todo.agent_picker_share_hint', '请确认你有权邀请该智能体。')}
            </p>
            {normalizedQuery ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="project-agent-search-clear"
                onClick={() => {
                  setQuery('')
                  changePage(0)
                  searchRef.current?.focus()
                }}
                className="mt-2 min-h-11 rounded-lg md:min-h-8"
              >
                {t('todo.agent_picker_clear_search', '清除搜索')}
              </Button>
            ) : null}
          </div>
        )}
      </div>
      {pages > 1 && (
        <div className="flex shrink-0 items-center justify-end gap-2 px-5 py-2 text-xs text-text-secondary">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-invite-previous"
            disabled={busy || current === 0}
            onClick={() => changePage(current - 1)}
          >
            {t('todo.invite_previous', '上一页')}
          </Button>
          <span>
            {current + 1} / {pages}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="agent-invite-next"
            disabled={busy || current === pages - 1}
            onClick={() => changePage(current + 1)}
          >
            {t('todo.invite_next', '下一页')}
          </Button>
        </div>
      )}
      {error ? (
        <p
          role="alert"
          className="px-5 pb-3 text-xs text-destructive"
          data-testid="project-agent-dialog-error"
        >
          {error}
        </p>
      ) : null}
      <footer className="shrink-0 border-t border-border px-5 pb-4 pt-3">
        {binding}
        {hint && !reviewLabel && (
          <p className="mb-4 flex items-start gap-2 text-xs leading-5 text-text-secondary">
            <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{hint}</span>
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Tooltip label={selected?.name ?? ''} onlyWhenTruncated="not-full">
            <p
              aria-live="polite"
              className="w-full min-w-0 truncate text-xs text-text-secondary sm:w-auto sm:flex-1"
              data-testid="project-agent-selection-summary"
            >
              {selected
                ? t('todo.agent_picker_selected', '已选择：{{name}}', {
                    name: selected.name,
                  })
                : pickProject
                  ? t('todo.invite_project_hint', '选择项目后即可邀请')
                  : t('todo.agent_picker_select_hint', '选择智能体后即可添加')}
            </p>
          </Tooltip>
          {configure && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="agent-invite-configure-resources"
              disabled={!canAdd}
              onClick={configure.onSelect}
            >
              {configure.label}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={pickProject ? 'agent-invite-cancel' : 'project-agent-dialog-cancel'}
            disabled={busy}
            onClick={onClose}
            className="h-11 shrink-0 rounded-lg text-text-secondary disabled:opacity-40 md:h-9"
          >
            {t('common.cancel', '取消')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid={pickProject ? 'agent-invite-submit' : 'project-agent-wegent-create'}
            disabled={!canAdd}
            onClick={onAdd}
            className="h-11 shrink-0 rounded-lg px-4 hover:opacity-90 disabled:opacity-40 md:h-9"
            style={{
              color: 'var(--collaboration-primary-foreground, rgb(var(--color-bg-base)))',
              backgroundColor:
                'var(--collaboration-primary-background, rgb(var(--color-text-primary)))',
            }}
          >
            {busy
              ? t('todo.agent_picker_adding', '添加中…')
              : (reviewLabel ??
                (workspace
                  ? t('todo.add_to_workspace', '加入分组')
                  : t('todo.add_to_project', '加入项目')))}
          </Button>
        </div>
      </footer>
    </div>
  )
}
