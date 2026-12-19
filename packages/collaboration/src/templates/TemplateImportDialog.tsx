import { TextField as ControlInput } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState } from 'react'
import { stringify } from 'yaml'
import type { CollaborationLocale } from '../i18n'
import { importTemplate } from './document'
import { templateFailureMessage, templateMessages } from './messages'
import type { CollaborationTemplateStore } from './store'
import { TemplatePanel } from './TemplatePanel'
import { TemplatePreview } from './TemplatePreview'
import type { CollaborationTemplate, TemplateRecord } from './types'

function importPersonalTemplate(yaml: string, repair?: TemplateRecord) {
  const document = importTemplate(yaml)
  if (repair?.source !== 'personal')
    document.metadata = {
      name: `template-${crypto.randomUUID()}`,
      namespace: 'default',
    }
  return document
}

export function TemplateImportDialog({
  store,
  locale,
  onClose,
  onSaved,
  embedded = false,
  onBusyChange,
  footerTarget,
  repair,
  copy = false,
  cachedAtOpen,
}: {
  store: CollaborationTemplateStore
  locale: CollaborationLocale
  onClose(): void
  embedded?: boolean
  onBusyChange?(busy: boolean): void
  footerTarget?: HTMLElement | null
  repair?: TemplateRecord
  copy?: boolean
  cachedAtOpen?: TemplateRecord
  onSaved(document: CollaborationTemplate): void
}) {
  const m = templateMessages[locale]
  const [document, setDocument] = useState<CollaborationTemplate | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [conflicted, setConflicted] = useState(false)
  const readVersion = useRef(0)
  const editor = useRef<HTMLTextAreaElement>(null)
  const yaml = useMemo(() => (repair ? stringify(repair.document) : ''), [repair])
  const saveCopy = copy || conflicted
  const personal = !saveCopy && repair?.source === 'personal' ? repair : undefined
  return (
    <TemplatePanel
      embedded={embedded}
      footerTarget={footerTarget}
      title={saveCopy ? m.saveCopy : repair ? m.repairTitle : m.importTitle}
      description={saveCopy ? m.saveCopyHint : repair ? m.repairHint : m.importHint}
      closeLabel={m.close}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {(!embedded || repair) && (
            <ControlButton
              variant="unstyled"
              type="button"
              disabled={busy}
              data-testid="template-import-cancel"
              onClick={onClose}
            >
              {m.cancel}
            </ControlButton>
          )}
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-primary-button"
            data-testid="template-import-save"
            disabled={(!document && !repair) || busy}
            onClick={async () => {
              let candidate = document
              if (repair) {
                try {
                  candidate = importPersonalTemplate(editor.current!.value, personal)
                } catch {
                  setError(m.invalid)
                  return
                }
              }
              if (!candidate) return
              setBusy(true)
              onBusyChange?.(true)
              try {
                await store.save(candidate, store.library.ownerId, personal, cachedAtOpen)
                onSaved(candidate)
              } catch (error) {
                const reason = error instanceof Error ? error.message : ''
                if (reason === 'template_version_required') setError(m.repairVersion)
                else if (reason === 'pending_template_conflict' && personal) {
                  setConflicted(true)
                  setError(m.syncConflict)
                } else if (reason === 'invalid_template_scope' || reason === 'personal_namespace')
                  setError(m.invalid)
                else setError(templateFailureMessage(error, locale))
              } finally {
                setBusy(false)
                onBusyChange?.(false)
              }
            }}
          >
            {busy ? m.saving : saveCopy ? m.saveCopy : personal ? m.repairSave : m.save}
          </ControlButton>
        </>
      }
    >
      {repair ? (
        <label className="collaboration-template-field">
          <span>{repair.document.spec.displayName} · YAML</span>
          <Textarea
            ref={editor}
            defaultValue={yaml}
            rows={16}
            spellCheck={false}
            data-testid="template-repair-yaml"
            disabled={busy}
            onChange={() => setError(null)}
          />
          {!personal && !saveCopy && <small>{m.repairCopy}</small>}
          {personal && personal.id !== null && <small>{m.repairVersion}</small>}
        </label>
      ) : (
        <label className="collaboration-template-field">
          <span>{m.file}</span>
          <ControlInput
            type="file"
            accept=".yaml,.yml"
            data-testid="template-import-file"
            disabled={busy}
            onChange={async event => {
              const file = event.target.files?.[0]
              const version = ++readVersion.current
              setDocument(null)
              setError(null)
              if (!file) return
              if (file.size > 1024 * 1024) {
                setError(m.sizeLimit)
                return
              }
              try {
                const parsed = importPersonalTemplate(await file.text())
                if (version !== readVersion.current) return
                setDocument(parsed)
              } catch {
                if (version === readVersion.current) setError(m.invalid)
              }
            }}
          />
          <small>{m.sizeLimit}</small>
        </label>
      )}
      {error && (
        <p role="alert" className="collaboration-template-error">
          {error}
        </p>
      )}
      {document && (
        <>
          <h3 className="text-base font-semibold">{document.spec.displayName}</h3>
          <TemplatePreview document={document} locale={locale} />
        </>
      )}
    </TemplatePanel>
  )
}
