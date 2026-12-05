import { useState } from 'react'
import { createCollaborationTranslator } from '@wegent/collaboration'
import { ConversationQueuePanel } from '@wegent/collaboration/conversation/ConversationQueuePanel'
import { TextInputDialog } from '@wegent/collaboration/controls/TextInputDialog'
import type { QueuedWorkbenchMessage } from '@wegent/chat-core/conversation-queue'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  RuntimeMessageSequenceChange,
  RuntimeMessageSequenceSnapshot,
  RuntimeMessageSequenceStep,
} from '@/api/runtimeMessageSequence'

export function ComposerMessageSequenceQueue({
  snapshot,
  change,
}: {
  snapshot: RuntimeMessageSequenceSnapshot
  change: (change: RuntimeMessageSequenceChange, revision?: number) => Promise<void>
}) {
  const { t, i18n } = useTranslation('common')
  const [editing, setEditing] = useState<{
    step: RuntimeMessageSequenceStep
    revision: number
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const stop = snapshot.stopReason
  const lockedHead = snapshot.started ? snapshot.steps[0]?.id : undefined
  const displayed: QueuedWorkbenchMessage[] = snapshot.steps.map(step => ({
    id: step.id,
    content:
      step.mode === 'normal'
        ? step.content
        : `${
            step.mode === 'goal' ? 'Goal' : t('workbench.quick_phrase_mode_plan')
          } · ${step.content}`,
    createdAt: '',
    status: step.id === lockedHead ? (stop ? 'failed' : 'sending') : 'queued',
    ...(step.id === lockedHead && stop
      ? {
          error: t(`workbench.message_sequence_stop_${stop}`, {
            defaultValue: t('workbench.message_sequence_stopped'),
          }),
        }
      : {}),
  }))
  const positions = new Map(snapshot.steps.map((step, index) => [step.id, index]))

  async function mutate(action: RuntimeMessageSequenceChange) {
    setError(null)
    setBusy(true)
    try {
      await change(action)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('workbench.message_sequence_submit_failed')
      )
    } finally {
      setBusy(false)
    }
  }

  if (!displayed.length) return null
  return (
    <div data-testid="composer-message-sequence-queue">
      {error && (
        <div role="alert" className="pb-1 text-sm text-destructive">
          {error}
        </div>
      )}
      <ConversationQueuePanel
        translate={createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')}
        queuedMessages={displayed}
        guidanceMessages={[]}
        preserveQueueOrder
        queuePaused={Boolean(stop)}
        resumeQueueLabel={lockedHead ? t('workbench.message_sequence_retry') : undefined}
        onResumeQueue={
          busy ? undefined : () => void mutate({ action: lockedHead ? 'retry' : 'resume' })
        }
        onCancelQueuedMessage={busy ? undefined : id => void mutate({ action: 'remove', id })}
        canEditQueuedMessage={id => id !== lockedHead}
        onEditQueuedMessage={
          busy || (lockedHead && stop === 'recovery_required')
            ? undefined
            : id => {
                const index = positions.get(id)
                if (index !== undefined) {
                  setEditing({ step: snapshot.steps[index], revision: snapshot.revision })
                }
              }
        }
        getQueueMoveActions={id => {
          const index = positions.get(id)
          if (busy || index === undefined || id === lockedHead) return {}
          return {
            up:
              index > (lockedHead ? 1 : 0)
                ? () => void mutate({ action: 'move', id, direction: 'up' })
                : undefined,
            down:
              index < snapshot.steps.length - 1
                ? () => void mutate({ action: 'move', id, direction: 'down' })
                : undefined,
          }
        }}
      />
      <TextInputDialog
        open={editing !== null}
        title={t('workbench.message_sequence_edit_pending')}
        label={t('workbench.quick_phrase_content')}
        initialValue={editing?.step.content ?? ''}
        confirmLabel={t('common.save', '保存')}
        cancelLabel={t('common.cancel', '取消')}
        failedLabel={t('workbench.message_sequence_submit_failed')}
        inputTestId="sequence-queued-edit-input"
        confirmTestId="sequence-queued-edit-submit"
        onClose={() => setEditing(null)}
        onSubmit={async content => {
          if (!editing) return
          if (editing.revision === snapshot.revision) {
            await change({ action: 'edit', step: { ...editing.step, content } }, editing.revision)
            return
          }
          const index = positions.get(editing.step.id)
          const current = index === undefined ? undefined : snapshot.steps[index]
          if (!current || current.id === lockedHead || current.content !== editing.step.content) {
            throw new Error(t('workbench.message_sequence_edit_reopen'))
          }
          await change({ action: 'edit', step: { ...current, content } }, snapshot.revision)
        }}
      />
    </div>
  )
}
