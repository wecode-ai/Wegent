import { useCallback, useMemo, useState } from 'react'
import type { QueuedWorkbenchMessage } from '@wegent/chat-core/conversation-queue'
import { useTranslation } from '@/hooks/useTranslation'
import type {
  RuntimeMessageSequenceChange,
  RuntimeMessageSequenceSnapshot,
  RuntimeMessageSequenceStep,
} from '@/api/runtimeMessageSequence'
import { ConversationQueuePanel, type LocalConversationQueueProps } from '../ConversationQueuePanel'

export interface ComposerMessageSequenceQueueState {
  snapshot: RuntimeMessageSequenceSnapshot
  change: (change: RuntimeMessageSequenceChange, revision?: number) => Promise<void>
}

interface ComposerQueueProps {
  sequence?: ComposerMessageSequenceQueueState
  positions: ReadonlyMap<string, number>
  admission?: LocalConversationQueueProps
  conversation: LocalConversationQueueProps
  onEditStep: (step: RuntimeMessageSequenceStep) => void
}

const emptySteps: RuntimeMessageSequenceStep[] = []

export function ComposerMessageSequenceQueue({
  sequence,
  positions,
  admission,
  conversation,
  onEditStep,
}: ComposerQueueProps) {
  const snapshot = sequence?.snapshot
  if (!snapshot?.steps.length && !admission) return <ConversationQueuePanel {...conversation} />
  return (
    <CombinedQueue
      sequence={sequence}
      positions={positions}
      admission={admission}
      conversation={conversation}
      onEditStep={onEditStep}
    />
  )
}

function CombinedQueue({
  sequence,
  positions,
  admission,
  conversation,
  onEditStep,
}: ComposerQueueProps) {
  const { t } = useTranslation('common')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const snapshot = sequence?.snapshot
  const steps = snapshot?.steps ?? emptySteps
  const stop = snapshot?.stopReason
  const lockedHead = snapshot?.started ? steps[0]?.id : undefined
  const admissionMessages = admission?.queuedMessages
  const admissionRows = useMemo(
    () => admissionMessages?.filter(step => !positions.has(step.id)) ?? [],
    [admissionMessages, positions]
  )
  const admissionIds = useMemo(() => new Set(admissionRows.map(step => step.id)), [admissionRows])
  const isLocal = useCallback(
    (id: string) => !positions.has(id) && !admissionIds.has(id),
    [positions, admissionIds]
  )
  const headDelivered = snapshot?.headDelivered
  const localMessages = conversation.queuedMessages
  const queuedMessages = useMemo<QueuedWorkbenchMessage[]>(() => {
    const pendingSteps = headDelivered && !stop ? steps.slice(1) : steps
    const rows: QueuedWorkbenchMessage[] = pendingSteps.map(step => ({
      id: step.id,
      content:
        step.mode === 'normal'
          ? step.content
          : `${step.mode === 'goal' ? 'Goal' : t('workbench.quick_phrase_mode_plan')} · ${step.content}`,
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
    return [...rows, ...admissionRows, ...localMessages.filter(step => isLocal(step.id))]
  }, [headDelivered, stop, steps, lockedHead, t, admissionRows, localMessages, isLocal])
  const pausedQueue = stop
    ? {
        onResumeQueue: busy
          ? undefined
          : () => void mutate({ action: lockedHead ? 'retry' : 'resume' }),
        resumeQueueLabel: lockedHead ? t('workbench.message_sequence_retry') : undefined,
      }
    : admission?.queuePaused
      ? admission
      : conversation

  async function mutate(action: RuntimeMessageSequenceChange) {
    if (!sequence) return
    setError(null)
    setBusy(true)
    try {
      await sequence.change(action)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('workbench.message_sequence_submit_failed')
      )
    } finally {
      setBusy(false)
    }
  }

  function edit(id: string) {
    const index = positions.get(id)
    if (index !== undefined) {
      onEditStep(steps[index])
    } else {
      conversation.onEditQueuedMessage?.(id)
    }
  }

  return (
    <div
      data-testid={
        steps.length ? 'composer-message-sequence-queue' : 'composer-message-sequence-pending'
      }
    >
      {error && (
        <div role="alert" className="pb-1 text-sm text-destructive">
          {error}
        </div>
      )}
      <ConversationQueuePanel
        {...conversation}
        queuedMessages={queuedMessages}
        preserveQueueOrder
        queuePaused={Boolean(stop || admission?.queuePaused || conversation.queuePaused)}
        resumeQueueLabel={pausedQueue.resumeQueueLabel}
        onResumeQueue={pausedQueue.onResumeQueue}
        canDragQueuedMessage={isLocal}
        canExpediteQueuedMessage={id =>
          isLocal(id) && conversation.canExpediteQueuedMessage?.(id) !== false
        }
        onCancelQueuedMessage={id => {
          if (positions.has(id)) void mutate({ action: 'remove', id })
          else if (admissionIds.has(id)) admission?.onCancelQueuedMessage?.(id)
          else conversation.onCancelQueuedMessage?.(id)
        }}
        canCancelQueuedMessage={id =>
          positions.has(id)
            ? !busy
            : admissionIds.has(id)
              ? Boolean(admission?.canCancelQueuedMessage?.(id))
              : Boolean(
                  conversation.onCancelQueuedMessage &&
                  conversation.canCancelQueuedMessage?.(id) !== false
                )
        }
        canEditQueuedMessage={id =>
          positions.has(id)
            ? !busy && id !== lockedHead && !(lockedHead && stop === 'recovery_required')
            : isLocal(id) &&
              Boolean(
                conversation.onEditQueuedMessage &&
                conversation.canEditQueuedMessage?.(id) !== false
              )
        }
        onEditQueuedMessage={edit}
        getQueueMoveActions={id => {
          const index = positions.get(id)
          if (busy || index === undefined || id === lockedHead) return {}
          return {
            up:
              index > (lockedHead ? 1 : 0)
                ? () => void mutate({ action: 'move', id, direction: 'up' })
                : undefined,
            down:
              index < steps.length - 1
                ? () => void mutate({ action: 'move', id, direction: 'down' })
                : undefined,
          }
        }}
      />
    </div>
  )
}
