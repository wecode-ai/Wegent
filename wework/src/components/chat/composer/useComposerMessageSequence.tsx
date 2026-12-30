import { appendConversationMentionContext } from '@/lib/conversation-mentions'
import { getNativeFilePath } from '@/desktop/nativeFilePaths'
import { useCallback, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import {
  normalizeQuickPhraseStep,
  type QuickPhrase,
  type QuickPhraseGroup,
  type QuickPhraseMode,
} from '@wegent/chat-core/composer-quick-phrases'
import type { RuntimeMessageSequenceBatch } from '@/api/runtimeMessageSequence'
import { getAppPreferences, updateAppPreferences } from '@/desktop/appPreferences'
import { useTranslation } from '@/hooks/useTranslation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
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
  type ReadSequenceStep,
  type SequenceEditorContext,
  type SequenceStepEditors,
} from './ComposerMessageSequenceEditor'
import { resolveSequenceStepTransfers, SequenceTransferError } from './composerMessageSequenceStep'
import { pickComposerWorkspacePaths } from './desktopComposerServices'

export interface ComposerMessageSequenceTarget {
  scope: string
  draftOwner: ScopedDraftStore
  pendingHandoff?: boolean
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
  editors: SequenceStepEditors
}

const sequenceDrafts = new WeakMap<ScopedDraftStore, Map<string, SequenceDraftEntry>>()

function sequenceDraftEntry(owner: ScopedDraftStore, scope: string) {
  let scopes = sequenceDrafts.get(owner)
  if (!scopes) sequenceDrafts.set(owner, (scopes = new Map()))
  let entry = scopes.get(scope)
  if (!entry) scopes.set(scope, (entry = { draft: null, listeners: new Set(), editors: new Map() }))
  return entry
}

function useSequenceDraftSubscription(owner: ScopedDraftStore | undefined, scope: string) {
  return useCallback(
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
}

export function useSequenceDraftOpen(owner: ScopedDraftStore | undefined, scope: string) {
  const subscribe = useSequenceDraftSubscription(owner, scope)
  const read = useCallback(
    () => Boolean(owner && sequenceDrafts.get(owner)?.get(scope)?.draft?.open),
    [owner, scope]
  )
  return useSyncExternalStore(subscribe, read, read)
}

function useSequenceDraft(owner: ScopedDraftStore | undefined, scope: string) {
  const read = useCallback(
    () => (owner ? (sequenceDrafts.get(owner)?.get(scope)?.draft ?? null) : null),
    [owner, scope]
  )
  const subscribe = useSequenceDraftSubscription(owner, scope)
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
  const getStepEditors = useCallback(
    () => (owner ? sequenceDraftEntry(owner, scope).editors : undefined),
    [owner, scope]
  )
  return [draft, update, read, getStepEditors] as const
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
  editorContext,
  projectPhrases,
  onReturn,
}: {
  target?: ComposerMessageSequenceTarget
  disabled: boolean
  readDraft: () => string
  clearDraft: (scope: string, expected: string, attachmentIds: number[], revision: number) => void
  mode: QuickPhraseMode
  attachments: Attachment[]
  editorContext: SequenceEditorContext
  projectPhrases?: QuickPhrase[]
  onReturn: () => void
}) {
  const { t } = useTranslation('common')
  const panelId = useId()
  const [draft, setDraft, readSequenceDraft, getStepEditors] = useSequenceDraft(
    target?.draftOwner,
    target?.scope ?? ''
  )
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
  const readStep = useCallback<ReadSequenceStep>(
    id => {
      const steps = readSequenceDraft()?.steps
      if (!steps) return
      const index = steps.findIndex(step => step.id === id)
      if (index >= 0) return { step: steps[index], index }
    },
    [readSequenceDraft]
  )
  const updateSteps = useCallback(
    (update: (steps: ComposerMessageStep[]) => ComposerMessageStep[]) => {
      setDraft(current => {
        if (!current || current.scope !== admissionScope) return current
        const steps = update(current.steps)
        return steps === current.steps ? current : { ...current, id: crypto.randomUUID(), steps }
      })
    },
    [admissionScope, setDraft]
  )
  const openSequence = useStableEvent(toggle, readSequenceDraft)
  const selectGroup = useStableEvent(onSelectGroup, readSequenceDraft)
  const hasDraft = Boolean(visible?.steps.length)
  const menu = useMemo(
    () => ({ hasDraft, onOpen: openSequence, onSelectGroup: selectGroup }),
    [hasDraft, openSequence, selectGroup]
  )
  if (!target) return null
  const { scope, draftOwner } = target
  const admission = readSequenceAdmission(draftOwner, scope)
  const busy = Boolean(admission)

  function toggle() {
    if (visible?.open) {
      setDraft({ ...visible, open: false })
      onReturn()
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

  // A sequence appends to the bound session. Only an ordinary send can commit a handoff.
  const submitDisabledReason = target.pendingHandoff
    ? 'pendingHandoff'
    : visible?.open && target.normalOnly && visible.steps.some(step => step.mode !== 'normal')
      ? 'normalOnly'
      : undefined

  const resolveDraftSteps = (steps: ComposerMessageStep[]) =>
    Promise.all(steps.map(resolveSequenceStepTransfers)).catch(() => {
      throw new Error(t('workbench.message_sequence_attachment_reselect'))
    })

  function submit(next: SequenceDraft) {
    if (!target || submitDisabledReason || !next.steps.length || !next.steps.every(hasMessage))
      return
    const batch = {
      id: next.id,
      steps: next.steps.map(({ id, content, mode: stepMode, attachments: stepAttachments }) => ({
        id,
        content: content.trim(),
        mode: stepMode,
        additionalContext: appendConversationMentionContext(content, undefined),
        attachments: stepAttachments,
      })),
    }
    let acceptedSteps = next.steps
    let failedTransfer: SequenceTransferError | undefined
    let prepared: RuntimeMessageSequenceBatch | undefined
    let boundDeviceId: string | undefined
    const prepare = async (deviceId?: string) => {
      if (boundDeviceId && deviceId !== boundDeviceId) {
        throw new Error(t('workbench.message_sequence_original_device_required'))
      }
      boundDeviceId = deviceId
      if (prepared) return prepared
      if (!target.prepare) return batch
      if (failedTransfer) {
        const { stepId, transfer } = failedTransfer
        const replacement = await pickComposerWorkspacePaths(editorContext.workspaceTarget?.path)
        if (!replacement.attachmentFiles.length && !replacement.referenceEntries.length) {
          throw new Error(t('workbench.message_sequence_attachment_reselect'))
        }
        acceptedSteps = acceptedSteps.map(step =>
          step.id === stepId
            ? {
                ...step,
                pendingTransfers: step.pendingTransfers?.map(pending =>
                  pending === transfer
                    ? { ...pending, result: Promise.resolve(replacement) }
                    : pending
                ),
              }
            : step
        )
        failedTransfer = undefined
      }
      const drafts = await Promise.all(acceptedSteps.map(resolveSequenceStepTransfers)).catch(
        error => {
          if (!(error instanceof SequenceTransferError)) throw error
          failedTransfer = error
          throw new Error(t('workbench.message_sequence_attachment_reselect'))
        }
      )
      if (!drafts.every(hasMessage)) {
        throw new Error(t('workbench.message_sequence_attachment_unavailable'))
      }
      const resolvedBatch = {
        ...batch,
        steps: batch.steps.map((step, index) => ({
          ...step,
          content: drafts[index].content.trim(),
        })),
      }
      prepared = await target.prepare(resolvedBatch, drafts, deviceId)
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
      (bind, retryTarget: ComposerMessageSequenceTarget = target) =>
        // Submitting replaces the blank pane. A retry from there must use the pane that is shown now.
        (retryTarget.scope === target.scope ? retryTarget : target).submit(
          batch,
          prepare,
          bind,
          modelSnapshot
        ),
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

  const valid = visible && visible.steps.length > 0 && visible.steps.every(hasMessage)
  const panel = visible?.open ? (
    <>
      <ComposerMessageSequenceEditor
        id={panelId}
        steps={visible.steps}
        readStep={readStep}
        getStepEditors={getStepEditors}
        allowFiles={Boolean(target.prepare)}
        normalOnly={target.normalOnly}
        submitDisabledReason={submitDisabledReason}
        disabled={disabled}
        busy={busy}
        valid={Boolean(valid)}
        onChange={updateSteps}
        editorContext={editorContext}
        projectPhrases={projectPhrases}
        onReturn={toggle}
        onAdd={() => {
          const step = newMessage()
          updateSteps(steps => [...steps, step])
          return step.id
        }}
        onSave={() => setSaving(true)}
        onSubmit={() => void submit(visible)}
      />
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
          const steps = await resolveDraftSteps(visible.steps)
          const [first, ...rest] = steps.map(step => {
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
    </>
  ) : null
  const pending: LocalConversationQueueProps | undefined = admission
    ? {
        queuedMessages: readSequenceAdmissionMessages(draftOwner, scope),
        guidanceMessages: [],
        queuePaused: Boolean(admission.error),
        onResumeQueue: target.pendingHandoff ? undefined : () => admission.retry(target),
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
    menu: busy ? undefined : menu,
    panel,
    pending,
    cancelFailedAdmission,
    draftOpen: Boolean(visible?.open),
  }
}

function hasMessage(step: ComposerMessageStep) {
  if (step.pathTransferFailed) return false
  return Boolean(
    step.content.trim() ||
    (step.mode !== 'goal' &&
      (step.attachments?.length ||
        step.attachmentPaths?.length ||
        step.files?.length ||
        step.pendingTransfers?.length))
  )
}
