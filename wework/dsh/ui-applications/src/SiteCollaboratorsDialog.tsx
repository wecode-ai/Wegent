import type { ShareUser } from '@/api/shareDirectory'
import type { Site, SitesApi } from '@/api/sites'
import { useTranslation } from '@/hooks/useTranslation'
import { createRequestId } from '@/lib/request-id'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { DeleteIconButton } from '@wegent/collaboration/controls/DeleteIconButton'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Combobox, ComboboxInput, ComboboxItem, ComboboxList } from '@ui-sdk/react/combobox'
import { AlertCircle, Loader2, Search, UserPlus, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createSiteCollaboratorsResource } from './siteCollaboratorsResource'
import { useSiteDialogScope } from './useSiteDialogScope'

interface SiteCollaboratorsDialogProps {
  api: SitesApi
  site: Site
  onClose: () => void
}

export function SiteCollaboratorsDialog(props: SiteCollaboratorsDialogProps) {
  const scope = useSiteDialogScope(props.api, props.site.siteid)
  return (
    <SiteCollaboratorsDialogContent key={scope.key} {...props} restoreFocus={scope.restoreFocus} />
  )
}

function SiteCollaboratorsDialogContent({
  api,
  site,
  onClose,
  restoreFocus,
}: SiteCollaboratorsDialogProps & { restoreFocus: () => HTMLElement | null }) {
  const { t } = useTranslation('sites')
  const [resource] = useState(() => createSiteCollaboratorsResource(api, site.siteid))
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const { items, loading } = snapshot
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<ShareUser | null>(null)
  const [resultsOpen, setResultsOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [actionError, setError] = useState<string | null>(null)
  const loadFailed = snapshot.failure !== null
  const error =
    actionError ??
    (snapshot.failure
      ? snapshot.failure.cause instanceof Error
        ? snapshot.failure.cause.message || t('collaborators_load_failed', '协作者加载失败')
        : t('collaborators_load_failed', '协作者加载失败')
      : null)
  const adding = useRef(false)
  const deleting = useRef<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const searchQuery = query.trim()
  const searchResource = useMemo(
    () =>
      createAsyncResource<ShareUser[]>(
        `sites/collaborator-users/${searchQuery}`,
        signal => api.searchUsers(searchQuery, signal),
        { delayMs: 250 }
      ),
    [api, searchQuery]
  )
  const searchSnapshot = useSyncExternalStore(
    resultsOpen && searchQuery ? searchResource.subscribe : subscribeIdleResource,
    searchResource.getSnapshot,
    getIdleResourceSnapshot
  )
  const collaboratorNames = useMemo(() => new Set(items.map(item => item.subject)), [items])
  const candidates = useMemo(
    () => (searchSnapshot.data ?? []).filter(user => !collaboratorNames.has(user.user_name)),
    [collaboratorNames, searchSnapshot.data]
  )
  const listFilter = selected ? '' : searchQuery.toLowerCase()
  const visibleItems = useMemo(
    () =>
      listFilter ? items.filter(item => item.subject.toLowerCase().includes(listFilter)) : items,
    [items, listFilter]
  )
  const showResults = resultsOpen && Boolean(searchQuery)
  const alreadyCollaborator = Boolean(searchQuery) && collaboratorNames.has(searchQuery)
  const close = () => {
    if (!adding.current && !deleting.current) onClose()
  }

  const choose = (candidate: ShareUser) => {
    setSelected(candidate)
    setQuery(candidate.user_name)
    setResultsOpen(false)
    inputRef.current?.focus()
  }

  const add = async () => {
    if (!selected || adding.current) return
    adding.current = true
    setSaving(true)
    setError(null)
    try {
      const collaborator = await api.addCollaborator(
        site.siteid,
        selected.user_name,
        createRequestId('collaborator')
      )
      resource.accept(collaborator.subject, collaborator)
      setQuery('')
      setSelected(null)
      setResultsOpen(false)
      inputRef.current?.focus()
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t('collaborator_add_failed', '添加协作者失败')
      )
    } finally {
      adding.current = false
      setSaving(false)
    }
  }

  const remove = async (collaboratorSubject: string) => {
    if (deleting.current) return
    deleting.current = collaboratorSubject
    setRemoving(collaboratorSubject)
    setError(null)
    try {
      await api.removeCollaborator(site.siteid, collaboratorSubject)
      resource.accept(collaboratorSubject, null)
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : t('collaborator_remove_failed', '移除协作者失败')
      )
    } finally {
      deleting.current = null
      setRemoving(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/40 px-4 py-6"
      onClick={event => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <DialogSurface
        onClose={close}
        initialFocus={'[data-testid="site-collaborators-close"]'}
        finalFocus={restoreFocus}
        render={
          <section
            aria-labelledby="site-collaborators-title"
            data-testid="site-collaborators-dialog"
            className="flex max-h-[min(70dvh,36rem)] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-popover p-5 shadow-[0_18px_50px_rgba(0,0,0,0.28)]"
          />
        }
      >
        <header className="flex shrink-0 items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="site-collaborators-title" className="truncate text-base font-medium">
              {t('manage_collaborators', '管理协作者')}
            </h2>
            <p className="mt-1 truncate text-sm text-text-secondary">{site.name}</p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="site-collaborators-close"
            aria-label={t('close', '关闭')}
            onClick={close}
            disabled={saving || Boolean(removing)}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-surface hover:text-text-primary disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </ControlButton>
        </header>

        <div className="mt-5 shrink-0">
          <Combobox<number>
            open={showResults}
            value={selected?.id ?? null}
            query={query}
            filter={false}
            autoHighlight="always"
            onQueryChange={(next, details) => {
              if (details.reason === 'input-change' || details.reason === 'clear-press') {
                setQuery(next)
                setSelected(null)
                setResultsOpen(true)
              }
            }}
            onValueChange={next => {
              const candidate = candidates.find(item => item.id === next)
              if (candidate) choose(candidate)
            }}
            onOpenChange={setResultsOpen}
          >
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
                  aria-hidden="true"
                />
                <ComboboxInput
                  ref={inputRef}
                  data-testid="site-collaborator-subject-input"
                  onKeyDown={event => {
                    if (event.key === 'Enter' && selected && !showResults) {
                      event.preventDefault()
                      void add()
                    } else if (event.key === 'Escape' && showResults) {
                      event.preventDefault()
                      event.stopPropagation()
                      setResultsOpen(false)
                    }
                  }}
                  placeholder={t('collaborator_search_placeholder', '搜索或添加协作者')}
                  aria-label={t('collaborator_search_label', '搜索或添加协作者')}
                  aria-describedby={
                    searchQuery && !selected ? 'site-collaborator-search-hint' : undefined
                  }
                  disabled={saving}
                  className="min-h-11 w-full min-w-0 rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm text-text-primary outline-none placeholder:text-text-secondary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 disabled:cursor-not-allowed disabled:opacity-40 md:min-h-9"
                />
              </div>
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid="site-collaborator-add"
                disabled={!selected || saving}
                onClick={() => void add()}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg bg-text-primary px-3 text-sm font-medium text-background disabled:opacity-50 md:h-9"
              >
                {saving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <UserPlus className="h-4 w-4" />
                )}
                {t('add_collaborator', '添加')}
              </ControlButton>
            </div>

            {showResults ? (
              <div
                data-testid="site-collaborator-search-results"
                className="mt-2 rounded-lg border border-border bg-popover p-1 shadow-sm"
              >
                {searchSnapshot.status === 'error' ? (
                  <div
                    role="alert"
                    data-testid="site-collaborator-search-error"
                    className="flex items-center justify-between gap-3 px-2 py-2 text-sm text-danger"
                  >
                    <span>{t('collaborator_search_failed', '搜索成员失败，请重试')}</span>
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid="site-collaborator-search-retry"
                      onClick={() => void searchResource.reload()}
                      className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-text-primary hover:bg-surface"
                    >
                      {t('retry', '重试')}
                    </ControlButton>
                  </div>
                ) : searchSnapshot.status !== 'ready' ? (
                  <div
                    className="flex items-center gap-2 px-2 py-2 text-sm text-text-secondary"
                    data-testid="site-collaborator-searching"
                  >
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    {t('collaborator_searching', '正在搜索成员')}
                  </div>
                ) : candidates.length === 0 ? (
                  <p
                    className="px-2 py-2 text-sm text-text-secondary"
                    data-testid="site-collaborator-search-empty"
                  >
                    {alreadyCollaborator
                      ? t('collaborator_already_added', '该成员已是协作者')
                      : t('collaborator_search_empty', '未找到匹配成员')}
                  </p>
                ) : (
                  <ComboboxList
                    aria-label={t('collaborator_search_label', '搜索或添加协作者')}
                    className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain"
                  >
                    {candidates.map(candidate => (
                      <ComboboxItem
                        key={candidate.id}
                        value={candidate.id}
                        label={candidate.user_name}
                        data-testid={`site-collaborator-option-${candidate.user_name}`}
                        className="flex min-h-11 w-full min-w-0 items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm text-text-primary outline-none hover:bg-muted data-[highlighted]:bg-muted md:min-h-9"
                      >
                        <span className="truncate">{candidate.user_name}</span>
                        {candidate.email ? (
                          <span className="truncate text-xs text-text-muted">
                            {candidate.email}
                          </span>
                        ) : null}
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                )}
              </div>
            ) : null}
          </Combobox>

          {searchQuery && !selected ? (
            <p
              id="site-collaborator-search-hint"
              className="mt-1 text-xs text-text-muted"
              data-testid="site-collaborator-search-hint"
            >
              {t('collaborator_search_hint', '选择搜索结果可添加成员，下方列表会同步筛选')}
            </p>
          ) : null}
        </div>

        {error ? (
          <p className="mt-3 flex items-center gap-2 text-sm text-danger" role="alert">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}

        {loadFailed && (
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="site-collaborators-retry"
            onClick={() => {
              setError(null)
              void resource.reload()
            }}
            className="mt-2 min-h-11 rounded-md border border-border px-3 text-sm md:min-h-8"
          >
            {t('retry', '重试')}
          </ControlButton>
        )}

        <div className="mt-4 flex min-h-24 flex-1 flex-col overflow-hidden rounded-lg border border-border">
          {loading ? (
            <div className="flex min-h-24 items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-text-secondary" aria-hidden="true" />
            </div>
          ) : loadFailed && items.length === 0 ? null : items.length === 0 ? (
            <p className="flex min-h-24 items-center justify-center text-sm text-text-secondary">
              {t('no_collaborators', '暂无协作者')}
            </p>
          ) : visibleItems.length === 0 ? (
            <p
              className="flex min-h-24 items-center justify-center text-sm text-text-secondary"
              data-testid="site-collaborators-no-matches"
            >
              {t('no_matching_collaborators', '没有匹配的协作者')}
            </p>
          ) : (
            <ul
              className="min-h-0 flex-1 divide-y divide-border overflow-y-auto overscroll-contain"
              data-testid="site-collaborators-list"
            >
              {visibleItems.map(item => (
                <li
                  key={item.subject}
                  className="flex min-h-11 items-center justify-between gap-3 px-3 md:min-h-9"
                >
                  <span className="truncate text-sm">{item.subject}</span>
                  <DeleteIconButton
                    type="button"
                    data-testid={`site-collaborator-remove-${item.subject}`}
                    aria-label={t('remove_collaborator', { name: item.subject })}
                    disabled={Boolean(removing)}
                    onClick={() => void remove(item.subject)}
                    pending={removing === item.subject}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogSurface>
    </div>
  )
}
