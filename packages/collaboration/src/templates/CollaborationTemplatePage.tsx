import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from 'react'
import { RefreshCw } from 'lucide-react'
import type { CollaborationLocale } from '../i18n'
import {
  templateIdentity,
  type TemplateListing,
  type TemplateRecord,
  type TemplateSummary,
} from './types'
import { hasTemplateConflict, type CollaborationTemplateStore } from './store'
import { TemplateCacheConflict } from './templatePersistence'
import { useTemplateRecord, useTemplateRecords } from './context'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { localizeBuiltinTemplateRecord } from './builtins'
import { templateNeedsRepair } from './document'
import { templateMessages } from './messages'
import { cloudConflict, TemplateCatalogGrid } from './TemplateCatalogCards'
import { TemplatePanel } from './TemplatePanel'
import { TemplateImportDialog } from './TemplateImportDialog'
import { TemplatePreview } from './TemplatePreview'
import { createTemplateCatalogResource } from './templateCatalogResource'
import { useFocusRequest } from '../dom-events'
import {
  createTemplatePageNavigation,
  type TemplateDeleteTarget,
  type TemplatePageNavigation,
  type TemplatePageCard,
} from './templatePageNavigation'

function localCard(record: TemplateRecord, locale: CollaborationLocale): TemplatePageCard {
  const { metadata, spec } = localizeBuiltinTemplateRecord(record, locale).document
  return {
    key: templateIdentity(record),
    record,
    id: record.id,
    ownerId: record.ownerId,
    namespace: metadata.namespace,
    name: spec.displayName,
    description:
      spec.description.trim() ||
      spec.resources.collaboration.groups[0]?.roles
        .slice(0, 2)
        .map(role => [role.name, role.responsibility].filter(Boolean).join(' · '))
        .join('　') ||
      '',
    version: spec.version,
  }
}

function createLocalCardReader(locale: CollaborationLocale) {
  // An edit, synchronization or refresh replaces the record even if its name is unchanged.
  const cards = new WeakMap<TemplateRecord, TemplatePageCard>()
  return (record: TemplateRecord) => {
    const cached = cards.get(record)
    if (cached) return cached
    const card = localCard(record, locale)
    cards.set(record, card)
    return card
  }
}

const searchIndex = new WeakMap<
  TemplatePageCard,
  { text: string; keyword: string; matches: boolean }
>()

function matchesSearch(card: TemplatePageCard, keyword: string) {
  const cached = searchIndex.get(card)
  if (cached?.keyword === keyword) return cached.matches
  const text = cached?.text ?? `${card.name} ${card.description}`.toLocaleLowerCase()
  const matches = text.includes(keyword)
  searchIndex.set(card, { text, keyword, matches })
  return matches
}

/** Called after matching owner, namespace and name. Bundled releases have no server id. */
function matchesRelease(cached: TemplateRecord, id: number, version: string, revision?: string) {
  return (
    cached.document.spec.version === version &&
    (cached.source === 'builtin' ||
      (cached.id === id && (revision === undefined || cached.revision === revision)))
  )
}

function listingRevision(listing: TemplateListing, version: string, summary?: TemplateSummary) {
  return summary?.version === version &&
    summary.ownerId === listing.publisher_user_id &&
    summary.namespace === listing.publisher_namespace &&
    summary.name === listing.name
    ? summary.revision
    : undefined
}

function mergeCloudCard(
  item: TemplateListing | TemplateSummary,
  cards: Map<string, TemplatePageCard>,
  previous?: ReadonlyMap<string, TemplatePageCard>,
  summaries?: ReadonlyMap<number, TemplateSummary>
) {
  const listing = 'publisher_user_id' in item
  const { id } = item
  const ownerId = listing ? item.publisher_user_id : item.ownerId
  const namespace = listing ? item.publisher_namespace : item.namespace
  const key = `${ownerId}:${namespace}:${item.name}`
  const local = cards.get(key)
  const cached = local?.record ?? (listing ? local?.cached : undefined)
  if (cached?.pendingSync && !hasTemplateConflict(cached)) return
  const version = listing ? (item.current_version?.version ?? '1.0.0') : item.version
  const revision = listing ? listingRevision(item, version, summaries?.get(id)) : item.revision
  const record =
    cached && !cached.pendingSync && matchesRelease(cached, id, version, revision)
      ? cached
      : undefined
  if (!listing && record) return
  const builtin = record?.source === 'builtin' ? local : undefined
  const name = listing ? (builtin?.name ?? item.display_name) : item.displayName
  const description = listing ? (builtin?.description ?? item.description ?? '') : item.description
  const installed = listing ? item.is_installed : true
  const prior = previous?.get(key)
  if (
    prior &&
    prior.cached === cached &&
    prior.record === record &&
    prior.id === id &&
    prior.ownerId === ownerId &&
    prior.namespace === namespace &&
    prior.name === name &&
    prior.description === description &&
    prior.version === version &&
    prior.revision === revision &&
    prior.installed === installed
  ) {
    cards.set(key, prior)
    return
  }
  cards.set(key, {
    key,
    cached,
    record,
    id,
    ownerId,
    namespace,
    name,
    description,
    version,
    revision,
    installed,
  })
}

function createCatalogMerger(readLocalCard: (record: TemplateRecord) => TemplatePageCard) {
  // A refresh returns new objects even for unchanged rows. Retain only the last snapshot.
  let previous: ReadonlyMap<string, TemplatePageCard> | undefined
  let ordered: TemplatePageCard[] = []
  return (
    local: TemplatePageCard[],
    remote: TemplateListing[] | TemplateSummary[],
    summaries?: ReadonlyMap<number, TemplateSummary>,
    ownerId?: number
  ) => {
    if (!remote.length) {
      previous = undefined
      ordered = local
      return local
    }
    const cards = new Map<string, TemplatePageCard>()
    for (const card of local) cards.set(card.key, card)
    for (const item of remote) {
      if (ownerId !== undefined && (!('ownerId' in item) || item.ownerId !== ownerId)) continue
      mergeCloudCard(item, cards, previous, summaries)
    }
    previous = cards
    const result: TemplatePageCard[] = []
    let changed = false
    const append = (card: TemplatePageCard) => {
      if (ordered[result.length] !== card) changed = true
      result.push(card)
    }
    for (const card of cards.values()) {
      const conflict = cloudConflict(card)
      if (conflict) append(readLocalCard(conflict))
      append(card)
    }
    if (changed || ordered.length !== result.length) ordered = result
    return ordered
  }
}

function createPublishedVersionIndex() {
  let versions = new Map<number, string | undefined>()
  return (listings: TemplateListing[]) => {
    const next = new Map<number, string | undefined>()
    let changed = false
    for (const { id, current_version } of listings) {
      const version = current_version?.version
      next.set(id, version)
      if (versions.get(id) !== version || !versions.has(id)) changed = true
    }
    if (changed || versions.size !== next.size) versions = next
    return versions
  }
}

function httpStatus(cause: unknown) {
  return typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined
}

async function readDeleteTarget(store: CollaborationTemplateStore, card: TemplatePageCard) {
  if (card.id === null || !store.library.remote) throw new Error('connection_required')
  let record: TemplateRecord
  try {
    record = await store.library.remote.get(card.id)
  } catch (cause) {
    if (httpStatus(cause) === 404) return null
    throw cause
  }
  if (
    record.id !== card.id ||
    templateIdentity(record) !== card.key ||
    !record.revision ||
    (card.revision === undefined
      ? record.document.spec.version !== card.version
      : record.revision !== card.revision)
  )
    throw new TemplateCacheConflict()
  return record
}

function cachedPreview(store: CollaborationTemplateStore, selected: TemplateRecord) {
  // Drafts are local even after refresh decodes a new object. Check their generation on use.
  if (selected.pendingSync) return selected
  const cached = store.getRecord(templateIdentity(selected))
  if (cached === selected) return cached
  if (
    !cached ||
    cached.pendingSync ||
    selected.id === null ||
    cached.id !== selected.id ||
    cached.revision !== selected.revision ||
    cached.document.spec.version !== selected.document.spec.version
  )
    return undefined
  return cached
}

function useTemplatePublication(
  store: CollaborationTemplateStore,
  selected: TemplateRecord | null,
  cached?: TemplateRecord
) {
  const { remote, ownerId } = store.library
  const live = useTemplateRecord(
    store,
    selected?.pendingSync ? templateIdentity(selected) : undefined
  )
  const target = selected?.pendingSync ? live : selected
  const resource = useMemo(() => {
    if (
      !remote ||
      !selected ||
      !target ||
      target.pendingSync ||
      target.id === null ||
      target.source !== 'personal' ||
      target.ownerId !== ownerId ||
      target.document.metadata.namespace !== 'default' ||
      (cached?.pendingSync && !selected.pendingSync) ||
      (selected.id !== null && selected.id !== target.id) ||
      selected.document.spec.version !== target.document.spec.version
    )
      return
    return createAsyncResource<'available' | 'confirm' | 'published'>(
      templateIdentity(target),
      signal => remote.getPublication(target, signal)
    )
  }, [remote, ownerId, selected, target, cached])
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  return { target, resource, snapshot }
}

export function CollaborationTemplatePage(
  props: ComponentProps<typeof ScopedCollaborationTemplatePage>
) {
  const [scope, setScope] = useState({ store: props.store, version: 0 })
  if (scope.store !== props.store) setScope({ store: props.store, version: scope.version + 1 })
  return (
    <ScopedCollaborationTemplatePage
      key={`${props.store.library.scope}:${scope.version}`}
      {...props}
    />
  )
}

function ScopedCollaborationTemplatePage({
  store,
  locale,
  mode = 'desktop',
  onUse,
  onUseExisting,
  embedded = false,
  allowPublication = !embedded,
  inSection = false,
  navigation: hostNavigation,
  footerTarget,
}: {
  store: CollaborationTemplateStore
  locale: CollaborationLocale
  mode?: 'desktop' | 'marketplace'
  onUse?(record: TemplateRecord): void
  onUseExisting?(record: TemplateRecord): void
  embedded?: boolean
  allowPublication?: boolean
  inSection?: boolean
  navigation?: TemplatePageNavigation
  footerTarget?: HTMLElement | null
}) {
  const m = templateMessages[locale]
  const local = useTemplateRecords(store)
  const [tab, setTab] = useState<'discover' | 'available' | 'mine'>('discover')
  const [search, setSearch] = useState('')
  const catalog = useMemo(
    () => createTemplateCatalogResource(store.library.remote, search),
    [store, search]
  )
  const remote = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  const { listings, mine, nextCursor, error: remoteError, loading: remoteLoading } = remote
  const refresh = catalog.refresh
  const refreshLibrary = useCallback(() => {
    void store.refresh().catch(() => undefined)
    void refresh()
  }, [refresh, store])
  const synchronize = () =>
    void store
      .synchronize()
      .then(() => refresh())
      .catch(() => undefined)
  const navigation = useMemo(
    () => hostNavigation ?? createTemplatePageNavigation(store),
    [hostNavigation, store]
  )
  const [pageOwner] = useState(() => ({}))
  const subscribePage = useCallback(
    (listener: () => void) => navigation.subscribePage(pageOwner, listener),
    [navigation, pageOwner]
  )
  const detailState = useSyncExternalStore(
    subscribePage,
    navigation.getSnapshot,
    navigation.getSnapshot
  )
  const { selected: rawSelected, deleting, importOpen, busy, importBusy } = detailState
  const { setSelected, setDeleting, setImportOpen, setBusy, setImportBusy } = navigation
  const current = useCallback(
    () => navigation.owner === store && navigation.hasPage(pageOwner),
    [navigation, store, pageOwner]
  )
  const selected = useMemo(
    () => rawSelected && localizeBuiltinTemplateRecord(rawSelected, locale),
    [rawSelected, locale]
  )
  const copy = !!(detailState.copying && selected && hasTemplateConflict(selected))
  const repair = useMemo(
    () => (selected && (copy || templateNeedsRepair(selected.document)) ? selected : undefined),
    [selected, copy]
  )
  const { target, resource, snapshot } = useTemplatePublication(
    store,
    allowPublication && tab === 'mine' && !repair ? selected : null,
    detailState.selectedCache
  )
  const publication = snapshot.data
  const [selectedInstalled, setSelectedInstalled] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const downloaded = rawSelected && cachedPreview(store, rawSelected)
  const useLabel = onUseExisting
    ? downloaded
      ? m.newProject
      : m.downloadNew
    : downloaded
      ? m.use
      : m.download
  const prepareRecord = async (accept?: (record: TemplateRecord) => void) => {
    if (!rawSelected) return
    setBusy(true)
    setError(null)
    try {
      let record = cachedPreview(store, rawSelected)
      if (!record) {
        const cached = detailState.selectedCache
        if (cached && cached !== rawSelected && hasTemplateConflict(cached)) {
          setError(m.cloudDraftConflict)
          return
        }
        if (rawSelected.id === null || rawSelected === cached || cached?.pendingSync)
          throw new TemplateCacheConflict()
        record = await store.download(rawSelected.id, {
          record: rawSelected,
          cached,
        })
      }
      if (!current() || !catalog.hasSubscribers()) return
      store.assertCurrent(record)
      if (accept) {
        setSelected(null)
        accept(localizeBuiltinTemplateRecord(record, locale))
      } else {
        setStatus(m.added)
      }
    } catch {
      setError(m.failed)
    } finally {
      if (current()) setBusy(false)
    }
  }
  const pageRef = useRef<HTMLElement>(null)
  const returnTrigger = useRef<HTMLElement | null>(null)
  const focusTarget = useMemo(
    () => ({
      get current() {
        const trigger = returnTrigger.current
        return trigger?.isConnected
          ? trigger
          : (pageRef.current?.querySelector<HTMLInputElement>('[data-testid="template-search"]') ??
              null)
      },
    }),
    []
  )
  useFocusRequest(focusTarget, detailState.focusRequest, {
    enabled:
      embedded &&
      !selected &&
      !deleting &&
      !importOpen &&
      !busy &&
      !importBusy &&
      detailState.focusRequest > 0,
  })
  const indexVersions = useMemo(createPublishedVersionIndex, [])
  const publishedVersions = useMemo(() => indexVersions(listings), [indexVersions, listings])
  const summaries = useMemo(() => {
    if (tab !== 'discover') return undefined
    const byId = new Map<number, TemplateSummary>()
    for (const summary of mine) byId.set(summary.id, summary)
    return byId
  }, [mine, tab])
  const readLocalCard = useMemo(() => createLocalCardReader(locale), [locale])
  const personalOnly = tab === 'mine'
  const localCards = useMemo(() => {
    const cards: TemplatePageCard[] = []
    for (const record of local.records) {
      if (!personalOnly || record.source === 'personal') cards.push(readLocalCard(record))
    }
    return cards
  }, [local.records, personalOnly, readLocalCard])
  const mergeCatalog = useMemo(() => createCatalogMerger(readLocalCard), [readLocalCard])
  const cloud = tab === 'discover' ? listings : mine
  const ownerId = personalOnly ? store.library.ownerId : undefined
  const candidates = useMemo(
    () => mergeCatalog(localCards, cloud, summaries, ownerId),
    [mergeCatalog, localCards, cloud, summaries, ownerId]
  )
  const visible = useMemo(() => {
    if (!search) return candidates
    const keyword = search.toLocaleLowerCase()
    return candidates.filter(card => matchesSearch(card, keyword))
  }, [candidates, search])
  const choose = useCallback(
    async (card: TemplatePageCard) => {
      setError(null)
      setStatus(null)
      setSelectedInstalled(
        !!card.installed || card.ownerId === 0 || card.ownerId === store.library.ownerId
      )
      if (card.record) {
        setSelected(card.record, card.cached ?? card.record)
        return
      }
      if (!card.id || !store.library.remote) return
      setBusy(true)
      try {
        const record = await navigation.getRecord(card.id)
        if (current()) setSelected(record, card.cached ?? store.getRecord(templateIdentity(record)))
      } catch {
        setError(m.failed)
      } finally {
        if (current()) setBusy(false)
      }
    },
    [current, m, navigation, setBusy, setSelected, store]
  )
  const deleteTemplate = useCallback(
    async (card: TemplateDeleteTarget, action: 'open' | 'confirm' | 'discard') => {
      setError(null)
      if (action === 'open' && (card.record || card.revision !== undefined)) {
        setDeleting(card)
        return
      }
      setBusy(true)
      try {
        if (action === 'discard') {
          if (!card.record) throw new TemplateCacheConflict()
          await store.discardConflict(card.record)
          if (current()) setDeleting(null)
          return
        }
        const record = card.record ?? card.verified ?? (await readDeleteTarget(store, card))
        if (!current() || !catalog.hasSubscribers()) return
        if (action === 'open' && (record || card.cached)) {
          // A missing listing can still have a local copy. Confirm before removing it.
          setDeleting({ ...card, verified: record ?? undefined })
          return
        }
        if (record) {
          if (!card.record && card.cached) await store.delete(record, card.cached)
          else await store.delete(record)
        } else if (action === 'confirm' && card.id !== null) {
          // Another device or an earlier DELETE with a lost response removed it.
          await store.confirmCloudRemoval(card.key, card.id, card.cached)
        }
        catalog.remove(card.id, card.key)
        if (current()) setDeleting(null)
        void refresh()
      } catch (cause) {
        if (!current()) return
        // Another window may have uploaded the draft while this dialog was open.
        const latest = store.getRecord(card.key)
        if (cause instanceof Error && cause.message === 'template_upload_unconfirmed')
          setError(m.deletePendingSync)
        else if (
          cause instanceof Error &&
          cause.message === 'connection_required' &&
          latest?.id != null
        )
          setDeleting({ ...card, id: latest.id, record: latest })
        else if (cause instanceof TemplateCacheConflict || httpStatus(cause) === 412) {
          setError(m.deleteChanged)
          refreshLibrary()
        } else setError(m.failed)
      } finally {
        if (current()) setBusy(false)
      }
    },
    [catalog, current, m, refresh, refreshLibrary, setBusy, setDeleting, store]
  )

  const openCard = useCallback<ComponentProps<typeof TemplateCatalogGrid>['onOpen']>(
    (trigger, card, action) => {
      if (navigation.getSnapshot().busy) return
      returnTrigger.current = trigger
      if (action === 'delete') return void deleteTemplate(card, 'open')
      if (action === 'copy' && card.record) return setSelected(card.record, undefined, true)
      void choose(card)
    },
    [choose, deleteTemplate, navigation, setSelected]
  )
  const catalogHidden = embedded && Boolean(selected || deleting || importOpen)
  const catalogError =
    remoteError || local.error || local.refreshFailed
      ? local.error && !local.refreshFailed
        ? m[local.error]
        : m.failed
      : null
  const retrySynchronizes = local.error && !local.refreshFailed && store.library.remote
  const discardable =
    deleting?.record && deleting.id !== null && hasTemplateConflict(deleting.record)

  return (
    <section
      ref={pageRef}
      className={`collaboration-template-page${embedded || inSection ? ' is-embedded' : ''}`}
      data-testid="collaboration-template-page"
    >
      <div
        hidden={catalogHidden}
        style={{
          display: catalogHidden ? 'none' : 'contents',
        }}
      >
        <header className="collaboration-template-page-heading">
          <div>
            {!embedded && !inSection && <h2>{m.title}</h2>}
            <p>{m.description}</p>
          </div>
          <div className="collaboration-template-actions">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="template-refresh"
              aria-label={m.refresh}
              disabled={remoteLoading}
              onClick={refreshLibrary}
            >
              <RefreshCw aria-hidden="true" />
            </ControlButton>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="template-import-open"
              disabled={busy}
              onClick={event => {
                returnTrigger.current = event.currentTarget
                setImportOpen(true)
              }}
            >
              {m.import}
            </ControlButton>
          </div>
        </header>
        {!store.library.remote && <p className="collaboration-template-notice">{m.offline}</p>}
        <div className="collaboration-template-toolbar">
          <div role="group" aria-label={m.title}>
            {(['discover', 'available', 'mine'] as const).map(value => (
              <ControlButton
                variant="unstyled"
                type="button"
                key={value}
                data-testid={`template-tab-${value}`}
                aria-pressed={tab === value}
                onClick={() => setTab(value)}
              >
                {value === 'available' && mode === 'marketplace' ? m.capabilities : m[value]}
              </ControlButton>
            ))}
          </div>
          <ControlInput
            aria-label={m.search}
            placeholder={m.search}
            data-testid="template-search"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
        {catalogError && (
          <p role="alert" className="collaboration-template-notice">
            {catalogError}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="template-retry"
              disabled={Boolean(local.error && local.syncing)}
              onClick={() => {
                if (local.refreshFailed) return refreshLibrary()
                if (retrySynchronizes) return synchronize()
                if (local.error) void store.load().catch(() => undefined)
                void refresh()
              }}
            >
              {m.retry}
            </ControlButton>
          </p>
        )}
        {error && (
          <p role="alert" className="collaboration-template-error">
            {error}
          </p>
        )}
        {local.canSynchronize && !retrySynchronizes && (
          <div className="collaboration-template-notice">
            <span>{m.pending}</span>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="template-sync"
              disabled={!store.library.remote || local.syncing}
              onClick={synchronize}
            >
              {m.sync}
            </ControlButton>
          </div>
        )}
        <TemplateCatalogGrid
          busy={busy && !catalogHidden}
          cards={visible}
          catalogError={catalogError}
          locale={locale}
          store={store}
          syncing={local.syncing}
          publishedVersions={publishedVersions}
          onOpen={openCard}
        />
        {!visible.length && !remoteLoading && !local.loading && (
          <p className="collaboration-template-empty">{m.noResults}</p>
        )}
        {tab === 'discover' && nextCursor && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="template-load-more"
            disabled={remoteLoading}
            onClick={() => void catalog.loadMore()}
          >
            {m.more}
          </ControlButton>
        )}
      </div>
      {rawSelected && selected && !repair && (
        <TemplatePanel
          embedded={embedded}
          footerTarget={footerTarget}
          title={selected.document.spec.displayName}
          closeLabel={embedded ? m.backToTemplates : m.close}
          onClose={() => setSelected(null)}
          busy={busy}
          footer={
            <>
              {(!embedded || !hostNavigation) && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="template-detail-cancel"
                  disabled={busy}
                  onClick={() => setSelected(null)}
                >
                  {embedded ? m.backToTemplates : m.cancel}
                </ControlButton>
              )}
              {hasTemplateConflict(selected) && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="template-save-copy"
                  disabled={busy}
                  onClick={() => setSelected(selected, undefined, true)}
                >
                  {m.saveCopy}
                </ControlButton>
              )}
              {resource && target && (publication === 'available' || publication === 'confirm') && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="template-publish"
                  className={publication === 'confirm' ? 'collaboration-primary-button' : undefined}
                  disabled={busy}
                  onClick={async () => {
                    if (publication === 'available') {
                      setError(null)
                      resource.update(() => 'confirm')
                      return
                    }
                    if (!store.library.remote || target.id === null) return
                    setBusy(true)
                    setError(null)
                    try {
                      await store.library.remote.publish(target.id, target.document.spec.version)
                      if (current()) {
                        resource.update(() => 'published')
                        void refresh('discovery')
                      }
                    } catch {
                      if (current()) setError(m.failed)
                    } finally {
                      if (current()) setBusy(false)
                    }
                  }}
                >
                  {publication === 'confirm' ? m.publishConfirm : m.publish}
                </ControlButton>
              )}
              {publication !== 'confirm' && mode === 'marketplace' ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="collaboration-primary-button"
                  data-testid="template-account-add"
                  disabled={
                    busy ||
                    !!status ||
                    selectedInstalled ||
                    selected.id === null ||
                    !store.library.remote
                  }
                  onClick={async () => {
                    setBusy(true)
                    try {
                      if (selected.ownerId !== 0 && selected.ownerId !== store.library.ownerId)
                        await store.library.remote!.install(selected.id!)
                      setStatus(m.cloudAdded)
                      void refresh()
                    } catch {
                      setError(m.failed)
                    } finally {
                      if (current()) setBusy(false)
                    }
                  }}
                >
                  {status ?? (selectedInstalled ? m.cloudAdded : m.cloudAdd)}
                </ControlButton>
              ) : null}
              {publication !== 'confirm' && onUseExisting && (
                <ControlButton
                  variant="outline"
                  size="sm"
                  type="button"
                  data-testid="template-use-existing"
                  disabled={busy}
                  onClick={() => prepareRecord(onUseExisting)}
                >
                  {downloaded ? m.applyExisting : m.downloadExisting}
                </ControlButton>
              )}
              {publication !== 'confirm' && (mode !== 'marketplace' || onUse) && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="collaboration-primary-button"
                  data-testid="template-use"
                  disabled={busy || (!onUse && !!status)}
                  onClick={() => prepareRecord(onUse)}
                >
                  {(mode === 'marketplace' ? null : status) ?? useLabel}
                </ControlButton>
              )}
            </>
          }
        >
          {embedded && (
            <h3 className="text-base font-semibold">{selected.document.spec.displayName}</h3>
          )}
          {publication === 'confirm' && (
            <div className="collaboration-template-notice" role="status">
              <strong>{m.publishTitle}</strong> {m.publishHint}
            </div>
          )}
          {publication === 'published' && <p role="status">{m.published}</p>}
          {snapshot.status === 'error' && resource && (
            <p role="alert" className="collaboration-template-error">
              {m.publicationFailed}
              <ControlButton
                variant="link"
                type="button"
                data-testid="template-publication-retry"
                onClick={() => void resource.reload()}
              >
                {m.retry}
              </ControlButton>
            </p>
          )}
          <TemplatePreview document={selected.document} locale={locale} />
          {error && (
            <p role="alert" className="collaboration-template-error">
              {error}
            </p>
          )}
        </TemplatePanel>
      )}
      {deleting && (
        <TemplatePanel
          embedded={embedded}
          footerTarget={footerTarget}
          title={m.delete}
          closeLabel={m.close}
          onClose={() => setDeleting(null)}
          busy={busy}
          footer={
            <>
              {!embedded && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="template-delete-cancel"
                  disabled={busy}
                  onClick={() => setDeleting(null)}
                >
                  {m.cancel}
                </ControlButton>
              )}
              {discardable && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="collaboration-danger-button"
                  data-testid="template-discard-conflict-confirm"
                  disabled={busy}
                  onClick={() => void deleteTemplate(deleting, 'discard')}
                >
                  {m.discardDraft}
                </ControlButton>
              )}
              <ControlButton
                variant="unstyled"
                type="button"
                className="collaboration-danger-button"
                data-testid="template-delete-confirm"
                disabled={busy || (deleting.id !== null && !store.library.remote)}
                onClick={() => void deleteTemplate(deleting, 'confirm')}
              >
                {discardable ? m.deleteBoth : m.delete}
              </ControlButton>
            </>
          }
        >
          <p>
            {(discardable
              ? m.deleteBothHint
              : cloudConflict(deleting)
                ? m.deleteCloudHint
                : m.deleteHint
            ).replace('{name}', deleting.name)}
          </p>
          {deleting.id !== null && !store.library.remote && (
            <p role="alert">{m.deleteConnectionRequired}</p>
          )}
          {error && <p role="alert">{error}</p>}
        </TemplatePanel>
      )}
      {(importOpen || repair) && (
        <TemplateImportDialog
          repair={repair}
          copy={copy}
          cachedAtOpen={detailState.selectedCache}
          embedded={embedded}
          footerTarget={footerTarget}
          onBusyChange={value => {
            if (current()) (repair ? setBusy : setImportBusy)(value)
          }}
          store={store}
          locale={locale}
          onClose={navigation.closeDetail}
          onSaved={() => {
            if (!current()) return
            if (repair) setSelected(null)
            else setImportOpen(false)
            setTab('mine')
            void refresh()
          }}
        />
      )}
    </section>
  )
}
