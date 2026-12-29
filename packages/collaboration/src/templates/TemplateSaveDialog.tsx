import { Textarea as ControlTextarea } from '../controls/Textarea'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState, useSyncExternalStore } from 'react'
import type { CollaborationLocale } from '../i18n'
import { templateFailureMessage, templateMessages } from './messages'
import { hasTemplateConflict, type CollaborationTemplateStore } from './store'
import { TemplateDialog } from './TemplateDialog'
import { TemplatePreview } from './TemplatePreview'
import { templateIdentity, type CollaborationTemplate, type TemplateRecord } from './types'
import { useTemplateRecord } from './context'

export function TemplateSaveDialog({
  document,
  store,
  locale,
  onClose,
  onSaved,
  sourceDescription,
}: {
  document: CollaborationTemplate
  store: CollaborationTemplateStore
  locale: CollaborationLocale
  onClose(): void
  onSaved(identity: string): void
  sourceDescription?: string
}) {
  const m = templateMessages[locale]
  const [name, setName] = useState(document.spec.displayName)
  const [description, setDescription] = useState(document.spec.description)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <TemplateDialog
      title={m.saveTitle}
      description={sourceDescription ?? m.saveHint}
      closeLabel={m.close}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="template-save-close"
            disabled={busy}
            onClick={onClose}
          >
            {m.close}
          </ControlButton>
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-primary-button"
            data-testid="template-save-confirm"
            disabled={busy || !name.trim()}
            onClick={async () => {
              setBusy(true)
              setError(null)
              try {
                const record = await store.save(
                  {
                    ...document,
                    metadata: {
                      name: `template-${crypto.randomUUID()}`,
                      namespace: 'default',
                    },
                    spec: {
                      ...document.spec,
                      displayName: name.trim(),
                      description,
                    },
                  },
                  store.library.ownerId
                )
                onSaved(templateIdentity(record))
              } catch (error) {
                setError(templateFailureMessage(error, locale))
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? m.saving : m.save}
          </ControlButton>
        </>
      }
    >
      <label className="collaboration-template-field">
        <span>{m.saveName}</span>
        <ControlInput
          data-testid="template-save-name"
          disabled={busy}
          value={name}
          onChange={event => setName(event.target.value)}
        />
      </label>
      <label className="collaboration-template-field">
        <span>{m.descriptionLabel}</span>
        <ControlTextarea
          data-testid="template-save-description"
          disabled={busy}
          value={description}
          onChange={event => setDescription(event.target.value)}
          rows={2}
        />
      </label>
      {error && (
        <p role="alert" className="collaboration-template-error">
          {error}
        </p>
      )}
      <TemplatePreview document={document} locale={locale} showDescription={false} />
    </TemplateDialog>
  )
}

// Follow the saved record so retries and background sync update the same line.
export function TemplateSaveResult({
  identity,
  store,
  locale,
  hint,
}: {
  identity?: string
  store: CollaborationTemplateStore
  locale: CollaborationLocale
  hint: string
}) {
  const m = templateMessages[locale]
  const saved = useTemplateRecord(store, identity)
  return (
    <div className="mt-1 break-words text-sm text-text-secondary">
      {saved ? (
        <div role="status" data-testid="project-template-save-result">
          {saved.document.spec.displayName} · {m.saved} ·{' '}
          {saved.pendingSync ? m.saveOffline : m.saveOnline}
        </div>
      ) : (
        hint
      )}
      {saved?.pendingSync && store.library.remote && (
        <TemplateSyncRetry store={store} saved={saved} locale={locale} />
      )}
    </div>
  )
}

function TemplateSyncRetry({
  store,
  saved,
  locale,
}: {
  store: CollaborationTemplateStore
  saved: TemplateRecord
  locale: CollaborationLocale
}) {
  const m = templateMessages[locale]
  const state = useSyncExternalStore(store.subscribe, store.getSyncState, store.getSyncState)
  const conflict = hasTemplateConflict(saved)
  const failure = conflict
    ? m.syncConflict
    : saved.syncError === 'HTTP 401'
      ? m.syncUnauthorized
      : saved.syncError
        ? m.syncFailed
        : state.error === 'syncStorageFailed'
          ? m.syncStorageFailed
          : m.pending
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2" role="alert">
      {state.syncing ? m.pending : failure}
      {!conflict && (
        <ControlButton
          variant="link"
          size="sm"
          type="button"
          data-testid="template-save-retry-sync"
          disabled={state.syncing}
          onClick={() => void store.synchronize(templateIdentity(saved)).catch(() => undefined)}
        >
          {m.retrySync}
        </ControlButton>
      )}
    </div>
  )
}
