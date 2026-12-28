// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createContext,
  memo,
  useContext,
  useMemo,
  type ComponentProps,
  type ReactElement,
} from 'react'
import { Trash2 } from 'lucide-react'
import type { CollaborationLocale } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { useTemplateRecord } from './context'
import { templateMessages } from './messages'
import { hasTemplateConflict, type CollaborationTemplateStore } from './store'
import type { TemplatePageCard } from './templatePageNavigation'

export function cloudConflict(card: TemplatePageCard) {
  return !card.record && card.cached && hasTemplateConflict(card.cached) ? card.cached : undefined
}

type PublishedVersions = ReadonlyMap<number, string | undefined>

const CatalogBusy = createContext(false)
const CatalogError = createContext<string | null>(null)
const DeleteDisabled = createContext(false)

function CardButton({
  forDeletion,
  ...props
}: ComponentProps<typeof ControlButton> & { forDeletion?: boolean }) {
  const disabled = useContext(forDeletion ? DeleteDisabled : CatalogBusy)
  return <ControlButton variant="unstyled" type="button" {...props} disabled={disabled} />
}

interface CardActions {
  store: CollaborationTemplateStore
  locale: CollaborationLocale
  onOpen(trigger: HTMLElement, card: TemplatePageCard, action: 'details' | 'delete' | 'copy'): void
}

function cardStatus(card: TemplatePageCard, locale: CollaborationLocale, published: boolean) {
  const m = templateMessages[locale]
  if (card.record?.pendingSync) return m.pending
  if (cloudConflict(card)) return m.cloudVersion
  if (published) return m.published
  if (card.record?.source === 'builtin') return m.builtin
  if (card.record?.source === 'personal') return m.personal
  if (card.record) return m.downloaded
  return card.installed ? m.accountAvailable : ''
}

type CardProps = CardActions & {
  card: TemplatePageCard
  publishedVersion?: string
  pendingVersions?: PublishedVersions
}

const TemplateCatalogCard = memo(function TemplateCatalogCard({
  card: entry,
  store,
  locale,
  onOpen,
  publishedVersion,
  pendingVersions,
}: CardProps) {
  const m = templateMessages[locale]
  const catalogError = useContext(CatalogError)
  const pending = entry.record?.pendingSync
  const progress = useTemplateRecord(store, pending ? entry.key : undefined)
  if (pending && !progress) return null
  const card =
    progress && progress !== entry.record && progress !== entry.cached
      ? { ...entry, id: progress.id, record: progress, cached: progress }
      : entry
  const owned = card.ownerId === store.library.ownerId
  const version =
    pendingVersions && card.id !== null ? pendingVersions.get(card.id) : publishedVersion
  const conflict = card.record && hasTemplateConflict(card.record)
  const syncError = conflict
    ? m.syncConflict
    : card.record?.syncError === 'HTTP 401'
      ? m.syncUnauthorized
      : m.syncFailed
  const testId = card.record?.document.metadata.name ?? card.id
  return (
    <article className="collaboration-template-card" data-testid={`template-card-${testId}`}>
      <div className="collaboration-template-card-header">
        <h3>{card.name}</h3>
        <span>{cardStatus(card, locale, owned && card.version === version)}</span>
      </div>
      {card.description && <p className="collaboration-template-summary">{card.description}</p>}
      <footer>
        <span>
          {m.version} {card.version}
        </span>
        {owned &&
          card.namespace === 'default' &&
          (!card.record || card.record.source === 'personal') && (
            <CardButton
              className="collaboration-template-delete"
              aria-label={m.delete}
              title={m.delete}
              data-testid={`template-delete-${testId}`}
              forDeletion
              onClick={event => onOpen(event.currentTarget, card, 'delete')}
            >
              <Trash2 aria-hidden="true" />
            </CardButton>
          )}
        <CardButton
          data-testid={`template-details-${testId}`}
          onClick={event => onOpen(event.currentTarget, card, 'details')}
        >
          {card.record && store.needsRepair(card.record) ? m.repairTitle : m.details}
        </CardButton>
      </footer>
      {card.record?.syncError && syncError !== catalogError && (
        <p role="alert" className="collaboration-template-error">
          {syncError}{' '}
          {conflict && (
            <CardButton
              data-testid={`template-save-copy-${testId}`}
              onClick={event => onOpen(event.currentTarget, card, 'copy')}
            >
              {m.saveCopy}
            </CardButton>
          )}
        </p>
      )}
    </article>
  )
})

// Keep the grid out of panel renders. Unchanged entries retain their element
// while pending cards can still update through their own record subscription.
type CatalogProps = CardActions & {
  cards: TemplatePageCard[]
  publishedVersions: PublishedVersions
}

const TemplateCatalogCards = memo(function TemplateCatalogCards({
  cards,
  publishedVersions,
  locale,
  store,
  onOpen,
}: CatalogProps) {
  const renderCard = useMemo(() => {
    const elements = new WeakMap<TemplatePageCard, ReactElement<CardProps>>()
    return (card: TemplatePageCard, versions: PublishedVersions) => {
      const publishedVersion = card.id === null ? undefined : versions.get(card.id)
      // A draft can acquire its id before the catalog publishes its final snapshot.
      const pendingVersions =
        card.record?.pendingSync && !hasTemplateConflict(card.record) && versions.size
          ? versions
          : undefined
      const previous = elements.get(card)
      if (
        previous &&
        previous.props.publishedVersion === publishedVersion &&
        previous.props.pendingVersions === pendingVersions
      )
        return previous
      const element = (
        <TemplateCatalogCard
          key={card.record ? card.key : `cloud:${card.id}`}
          card={card}
          store={store}
          locale={locale}
          onOpen={onOpen}
          publishedVersion={publishedVersion}
          pendingVersions={pendingVersions}
        />
      )
      elements.set(card, element)
      return element
    }
  }, [locale, store, onOpen])
  return cards.map(card => renderCard(card, publishedVersions))
})

export function TemplateCatalogGrid({
  busy,
  syncing,
  catalogError,
  ...props
}: CatalogProps & { busy: boolean; syncing: boolean; catalogError: string | null }) {
  return (
    <div className="collaboration-template-grid">
      <CatalogBusy value={busy}>
        <DeleteDisabled value={busy || syncing}>
          <CatalogError value={catalogError}>
            <TemplateCatalogCards {...props} />
          </CatalogError>
        </DeleteDisabled>
      </CatalogBusy>
    </div>
  )
}
