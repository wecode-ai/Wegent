import { getNativeFilePath } from '@/desktop/nativeFilePaths'
import { useCallback, useId, useState, useSyncExternalStore } from 'react'
import { ListOrdered, Plus } from 'lucide-react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import { composerIconActionDensity } from '@wegent/collaboration/controls/recipes'
import {
  normalizeQuickPhraseStep,
  type QuickPhraseGroup,
  type QuickPhraseMode,
} from '@wegent/chat-core/composer-quick-phrases'
import type { RuntimeMessageSequenceBatch } from '@/api/runtimeMessageSequence'
import { getAppPreferences, updateAppPreferences } from '@/desktop/appPreferences'
import { useTranslation } from '@/hooks/useTranslation'
import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import {
  admitSequence,
  cancelFailedSequenceAdmission,
  cancelSequenceAdmissionMessage,
  readSequenceAdmission,
  readSequenceAdmissionMessages,
  subscribeSequenceAdmission,
} from '@/features/workbench/runtimeMessageSequenceAdmission'
import type { Attachment, ModelSelectionConfig, RuntimeTaskAddress } from '@/types/api'
import type { LocalConversationQueueProps } from '../ConversationQueuePanel'
import type { ComposerMessageSequenceQueueState } from './ComposerMessageSequenceQueue'
import { serializeMarkdownFragment } from './composerMarkdownSerializer'
import { createComposerDocument } from './composerProseMirrorModel'
import {
  ComposerMessageSequenceEditor,
  type ComposerMessageStep,
} from './ComposerMessageSequenceEditor'

export interface ComposerMessageSequenceTarget {
  scope: string
  draftOwner: ScopedDraftStore
  normalOnly?: boolean
  queue?: ComposerMessageSequenceQueueState
  prepare?: (
    batch: RuntimeMessageSequenceBatch,
    drafts: ComposerMessageStep[],
    deviceId?: string
  ) => Promise<RuntimeMessageSequenceBatch>
  submit: (
    batch: RuntimeMessageSequenceBatch,
    prepare: (deviceId?: string) => Promise<RuntimeMessageSequenceBatch>,
    bind: (address: RuntimeTaskAddress) => void,
    modelSnapshot: { selection?: ModelSelectionConfig | null }
  ) => Promise<RuntimeTaskAddress>
}

interface SequenceDraft {
  scope: string
  id: string
  open: boolean
  steps: ComposerMessageStep[]
  source?: { stepIds: Set<string>; content: string; revision: number }
}

type DraftListener = () => void
interface SequenceDraftEntry {
  draft: SequenceDraft | null
  listeners: Set<DraftListener>
}

const sequenceDrafts = new WeakMap<ScopedDraftStore, Map<string, SequenceDraftEntry>>()

function sequenceDraftEntry(owner: ScopedDraftStore, scope: string) {
  let scopes = sequenceDrafts.get(owner)
  if (!scopes) sequenceDrafts.set(owner, (scopes = new Map()))
  let entry = scopes.get(scope)
  if (!entry) scopes.set(scope, (entry = { draft: null, listeners: new Set() }))
  return entry
}

function useSequenceDraft(owner: ScopedDraftStore | undefined, scope: string) {
  const read = useCallback(
    () => (owner ? (sequenceDrafts.get(owner)?.get(scope)?.draft ?? null) : null),
    [owner, scope]
  )
  const subscribe = useCallback(
    (listener: DraftListener) => {
      if (!owner) return () => {}
      const entry = sequenceDraftEntry(owner, scope)
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        if (!entry.draft && !entry.listeners.size) sequenceDrafts.get(owner)?.delete(scope)
      }
    },
    [owner, scope]
  )
  const draft = useSyncExternalStore(subscribe, read, read)
  const update = useCallback(
    (change: SequenceDraft | null | ((current: SequenceDraft | null) => SequenceDraft | null)) => {
      if (!owner) return
      const entry = sequenceDraftEntry(owner, scope)
      const next = typeof change === 'function' ? change(entry.draft) : change
      if (entry.draft === next) return
      entry.draft = next
      for (const listener of entry.listeners) listener()
      if (!next && !entry.listeners.size) sequenceDrafts.get(owner)?.delete(scope)
    },
    [owner, scope]
  )
  return [draft, update] as const
}

function newMessage(content = '', mode: QuickPhraseMode = 'normal'): ComposerMessageStep {
  return { id: crypto.randomUUID(), mode, content }
}

function readListMessages(content: string): string[] {
  const document = createComposerDocument(content)
  const list = document.firstChild
  const singleBlock =
    document.childCount === 1 || (document.childCount === 2 && document.lastChild?.attrs.trailing)
  if (!singleBlock || !list || !['ordered_list', 'bullet_list'].includes(list.type.name)) {
    return []
  }
  const messages: string[] = []
  list.forEach(item => {
    const message = serializeMarkdownFragment(item.content).trim()
    if (message) messages.push(message)
  })
  return messages
}

export function useComposerMessageSequence({
  target,
  disabled,
  readDraft,
  clearDraft,
  mode,
  attachments,
}: {
  target?: ComposerMessageSequenceTarget
  disabled: boolean
  readDraft: () => string
  clearDraft: (scope: string, expected: string, attachmentIds: number[], revision: number) => void
  mode: QuickPhraseMode
  attachments: Attachment[]
}) {
  const { t } = useTranslation('common')
  const panelId = useId()
  const [draft, setDraft] = useSequenceDraft(target?.draftOwner, target?.scope ?? '')
  const owner = target?.draftOwner
  const admissionScope = target?.scope ?? ''
  const subscribeAdmission = useCallback(
    (listener: DraftListener) =>
      owner ? subscribeSequenceAdmission(owner, admissionScope, listener) : () => {},
    [owner, admissionScope]
  )
  const readAdmission = useCallback(
    () => (owner ? readSequenceAdmission(owner, admissionScope)?.revision : undefined),
    [owner, admissionScope]
  )
  useSyncExternalStore(subscribeAdmission, readAdmission, readAdmission)
  const [saving, setSaving] = useState(false)
  const visible = target && draft?.scope === target.scope ? draft : null
  if (!target) return null
  const { scope, draftOwner } = target
  const admission = readSequenceAdmission(draftOwner, scope)
  const busy = Boolean(admission)

  function updateSteps(steps: ComposerMessageStep[]) {
    setDraft(current =>
      current?.scope === scope ? { ...current, id: crypto.randomUUID(), steps } : current
    )
  }

  function toggle() {
    if (visible?.open) {
      setDraft({ ...visible, open: false })
      return
    }
    if (visible?.steps.length) {
      setDraft({ ...visible, open: true })
      return
    }
    const content = readDraft()
    const [firstContent = content, ...rest] = readListMessages(content)
    const steps = [
      { ...newMessage(firstContent, mode), attachments },
      ...rest.map(message => newMessage(message)),
    ]
    const source =
      content.trim() || attachments.length
        ? {
            stepIds: new Set(steps.map(step => step.id)),
            content,
            revision: draftOwner.read(scope).revision,
          }
        : undefined
    setDraft({ scope, id: crypto.randomUUID(), open: true, steps, source })
  }

  function onSelectGroup(group: QuickPhraseGroup) {
    if (busy) return
    const incoming = group.steps.map(step => ({ ...step, id: crypto.randomUUID() }))
    setDraft({
      scope,
      id: crypto.randomUUID(),
      open: true,
      source: visible?.source,
      steps: [...(visible?.steps.filter(hasMessage) ?? []), ...incoming],
    })
  }

  const hasUnsupportedMode = (steps: ComposerMessageStep[]) =>
    target.normalOnly && steps.some(step => step.mode !== 'normal')

  function submit(next: SequenceDraft) {
    if (
      !target ||
      !next.steps.length ||
      !next.steps.every(hasMessage) ||
      hasUnsupportedMode(next.steps)
    )
      return
    const batch = {
      id: next.id,
      steps: next.steps.map(({ id, content, mode: stepMode, attachments: stepAttachments }) => ({
        id,
        content: content.trim(),
        mode: stepMode,
        attachments: stepAttachments,
      })),
    }
    let prepared: RuntimeMessageSequenceBatch | undefined
    let boundDeviceId: string | undefined
    const prepare = async (deviceId?: string) => {
      if (boundDeviceId && deviceId !== boundDeviceId) {
        throw new Error(t('workbench.message_sequence_original_device_required'))
      }
      boundDeviceId = deviceId
      prepared ??= target.prepare ? await target.prepare(batch, next.steps, deviceId) : batch
      return prepared
    }
    const modelSnapshot: { selection?: ModelSelectionConfig | null } = {}
    const start = admitSequence(
      draftOwner,
      scope,
      batch.steps.map(step => ({
        id: step.id,
        content: step.content || t('workbench.message_sequence_attached_files'),
        createdAt: '',
        status: 'sending',
      })),
      bind => target.submit(batch, prepare, bind, modelSnapshot),
      t('workbench.message_sequence_submit_failed')
    )
    if (!start) return
    const source = next.source
    const sourceSteps = source && next.steps.filter(step => source.stepIds.has(step.id))
    if (source && sourceSteps?.length) {
      clearDraft(
        scope,
        source.content,
        sourceSteps.flatMap(step => step.attachments?.map(attachment => attachment.id) ?? []),
        source.revision
      )
    }
    setDraft(current => (current?.id === next.id ? null : current))
    start()
  }

  const label = t('workbench.message_sequence_action')
  const valid = visible && visible.steps.length > 0 && visible.steps.every(hasMessage)
  const action = (
    <Button
      type="button"
      variant="unstyled"
      className={`${composerIconActionDensity} inline-flex items-center justify-center rounded-full hover:bg-muted aria-expanded:bg-muted`}
      aria-label={label}
      aria-expanded={Boolean(visible?.open)}
      aria-controls={visible?.open ? panelId : undefined}
      data-testid="composer-message-sequence"
      disabled={disabled || busy}
      onClick={toggle}
    >
      <ListOrdered className="size-4" aria-hidden="true" />
    </Button>
  )
  const panel = visible?.open ? (
    <section
      id={panelId}
      className="w-full min-w-0 border-b border-border pb-2"
      aria-label={label}
      aria-busy={busy}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {t('workbench.message_sequence_group')}{' '}
          <span className="ml-1 text-xs font-normal tabular-nums text-text-secondary">
            {t('workbench.quick_phrase_message_count', { count: visible.steps.length })}
          </span>
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="sequence-return"
          disabled={busy}
          onClick={toggle}
        >
          {t('workbench.message_sequence_return')}
        </Button>
      </div>
      <ComposerMessageSequenceEditor
        steps={visible.steps}
        allowFiles={Boolean(target.prepare)}
        normalOnly={target.normalOnly}
        disabled={disabled || busy}
        onChange={updateSteps}
      />
      {hasUnsupportedMode(visible.steps) && (
        <p role="status" className="pt-2 text-sm text-text-secondary">
          {t('workbench.message_sequence_normal_only')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 pt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="sequence-add"
          disabled={disabled || busy}
          onClick={() => updateSteps([...visible.steps, newMessage()])}
        >
          <Plus />
          {t('workbench.message_sequence_add')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="sequence-save"
          disabled={!valid || busy}
          onClick={() => setSaving(true)}
        >
          {t('workbench.message_sequence_save')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="ml-auto"
          data-testid="sequence-submit"
          disabled={!valid || disabled || busy || hasUnsupportedMode(visible.steps)}
          onClick={() => void submit(visible)}
        >
          {t('workbench.message_sequence_submit')}
        </Button>
      </div>
      <TextInputDialog
        open={saving}
        title={t('workbench.message_sequence_save')}
        label={t('workbench.quick_phrase_title')}
        initialValue=""
        confirmLabel={t('common.save', '保存')}
        cancelLabel={t('common.cancel', '取消')}
        failedLabel={t('workbench.message_sequence_save_failed')}
        inputTestId="sequence-dialog-input"
        confirmTestId="sequence-dialog-submit"
        onClose={() => setSaving(false)}
        onSubmit={async title => {
          const [first, ...rest] = visible.steps.map(step => {
            const paths = step.attachments?.map(attachment => {
              if (!attachment.local_path) {
                throw new Error(t('workbench.message_sequence_attachment_unavailable'))
              }
              return attachment.local_path
            })
            return normalizeQuickPhraseStep({
              ...step,
              attachmentPaths: [
                ...(step.attachmentPaths ?? []),
                ...(paths ?? []),
                ...(step.files ?? []).map(file => {
                  const path = getNativeFilePath(file)
                  if (!path) throw new Error(t('workbench.message_sequence_attachment_unavailable'))
                  return path
                }),
              ],
            })
          })
          if (!first || !rest.every(step => step !== null)) {
            throw new Error(t('workbench.quick_phrase_required'))
          }
          const preferences = await getAppPreferences()
          await updateAppPreferences({
            quickPhrases: [
              ...preferences.quickPhrases,
              { id: crypto.randomUUID(), title, steps: [first, ...rest] },
            ],
          })
        }}
      />
    </section>
  ) : null
  const pending: LocalConversationQueueProps | undefined = admission
    ? {
        queuedMessages: readSequenceAdmissionMessages(draftOwner, scope),
        guidanceMessages: [],
        queuePaused: Boolean(admission.error),
        onResumeQueue: admission.retry,
        resumeQueueLabel: t('workbench.message_sequence_retry'),
        onCancelQueuedMessage: id => cancelSequenceAdmissionMessage(draftOwner, scope, id),
        canCancelQueuedMessage: id => admission.followers.has(id),
      }
    : undefined
  const cancelFailedAdmission =
    admission?.error && !admission.followers.size ? (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="cancel-failed-message-sequence"
        onClick={() => cancelFailedSequenceAdmission(draftOwner, scope)}
      >
        {t('workbench.message_sequence_cancel_group')}
      </Button>
    ) : null
  return {
    action,
    panel,
    pending,
    cancelFailedAdmission,
    draftOpen: Boolean(visible?.open),
    onSelectGroup,
  }
}

function hasMessage(step: ComposerMessageStep) {
  return Boolean(
    step.content.trim() ||
    (step.mode !== 'goal' &&
      (step.attachments?.length || step.attachmentPaths?.length || step.files?.length))
  )
}
