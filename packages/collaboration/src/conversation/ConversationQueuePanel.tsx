import { decodeMessageQuoteBody, splitMessageQuote } from './messageQuoteFormat'
import { SortableRoot, SortableItem, SortableHandle } from '../controls/Sortable'
import {
  canReorderQueuedMessage,
  type GuidanceWorkbenchMessage,
  type QueuedWorkbenchMessage,
} from '@wegent/chat-core/conversation-queue'
import {
  ArrowDown,
  ArrowUp,
  CornerDownRight,
  GripVertical,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Trash2,
  Zap,
} from 'lucide-react'
import { useMemo } from 'react'
import { ActionMenu } from '../controls/ActionMenu'
import { controlActionDensity, controlIconActionDensity } from '../controls/recipes'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'

export interface ConversationQueuePanelProps {
  translate: CollaborationTranslate
  queuedMessages: QueuedWorkbenchMessage[]
  guidanceMessages: GuidanceWorkbenchMessage[]
  inlineGuidance?: boolean
  inlineGuidanceIds?: Pick<ReadonlySet<string>, 'has'>
  onCancelQueuedMessage?: (id: string) => void
  canCancelQueuedMessage?: (id: string) => boolean
  onForceStartQueuedMessage?: (id: string) => void
  onRetryQueuedMessage?: (id: string) => void
  onSendQueuedAsGuidance?: (id: string) => void
  onInterruptAndSendQueuedMessage?: (id: string) => void
  onEditQueuedMessage?: (id: string) => void
  canEditQueuedMessage?: (id: string) => boolean
  onReorderQueuedMessages?: (sourceId: string, targetId: string) => void
  canDragQueuedMessage?: (id: string) => boolean
  canExpediteQueuedMessage?: (id: string) => boolean
  queuePaused?: boolean
  preserveQueueOrder?: boolean
  resumeQueueLabel?: string
  getQueueMoveActions?: (id: string) => { up?: () => void; down?: () => void }
  onResumeQueue?: () => void
  onCancelGuidanceMessage?: (id: string) => void
}

export function ConversationQueuePanel({
  translate: t,
  queuedMessages,
  guidanceMessages,
  onCancelQueuedMessage,
  canCancelQueuedMessage,
  onForceStartQueuedMessage,
  onRetryQueuedMessage,
  onSendQueuedAsGuidance,
  onInterruptAndSendQueuedMessage,
  onEditQueuedMessage,
  canEditQueuedMessage,
  onReorderQueuedMessages,
  canDragQueuedMessage,
  canExpediteQueuedMessage,
  queuePaused = false,
  inlineGuidance = false,
  inlineGuidanceIds,
  preserveQueueOrder = false,
  resumeQueueLabel,
  getQueueMoveActions,
  onResumeQueue,
  onCancelGuidanceMessage,
}: ConversationQueuePanelProps) {
  const visibleQueuedMessages = useMemo(
    () =>
      queuedMessages.filter(message => {
        const isSendingGuidance =
          message.deliveryMode === 'guidance' && message.status === 'sending'
        if (inlineGuidance && isSendingGuidance && inlineGuidanceIds?.has(message.id)) {
          return false
        }
        if (message.awaitingGuidanceAcceptance) {
          return Boolean(inlineGuidance && isSendingGuidance)
        }
        return true
      }),
    [queuedMessages, inlineGuidance, inlineGuidanceIds]
  )
  const queuedMessageIds = useMemo(
    () =>
      visibleQueuedMessages
        .filter(
          message =>
            canReorderQueuedMessage(message) && canDragQueuedMessage?.(message.id) !== false
        )
        .map(message => message.id),
    [visibleQueuedMessages, canDragQueuedMessage]
  )
  const displayedQueuedMessages = useMemo(
    () =>
      preserveQueueOrder
        ? visibleQueuedMessages
        : [...visibleQueuedMessages].sort(
            (left, right) =>
              queuedMessageDisplayPriority(left.status) - queuedMessageDisplayPriority(right.status)
          ),
    [visibleQueuedMessages, preserveQueueOrder]
  )
  if (visibleQueuedMessages.length === 0 && guidanceMessages.length === 0) {
    return null
  }

  return (
    <div
      data-testid="conversation-queue-panel"
      className="[container-type:inline-size] mb-1 rounded-[18px] border border-border bg-base px-2 py-1 shadow-[0_8px_24px_rgba(15,23,42,0.05)]"
    >
      <SortableRoot
        value={queuedMessageIds}
        aria-label={t('conversation.queue.reorder')}
        onValueChange={(_ids, details) => {
          const targetId = queuedMessageIds[details.toIndex]
          if (!onReorderQueuedMessages || !targetId || details.key === targetId) {
            details.cancel()
            return
          }
          onReorderQueuedMessages(details.key, targetId)
        }}
      >
        {state => {
          const draft = state.moving?.order ?? state.value
          const byId = new Map(displayedQueuedMessages.map(message => [message.id, message]))
          const reorderable = new Set(queuedMessageIds)
          let next = 0
          const renderedMessages = displayedQueuedMessages
            .map(message => (reorderable.has(message.id) ? byId.get(draft[next++]) : message))
            .filter((message): message is (typeof displayedQueuedMessages)[number] =>
              Boolean(message)
            )
          return (
            <div className="flex flex-col">
              {queuePaused && visibleQueuedMessages.length > 0 && (
                <div className="flex h-8 items-center justify-between gap-2 px-2 text-xs text-text-muted">
                  <span>{t('conversation.queue.paused')}</span>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="resume-queue-button"
                    onClick={onResumeQueue}
                    disabled={!onResumeQueue}
                    className={`${controlActionDensity.dense} rounded-lg px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary`}
                  >
                    {resumeQueueLabel ?? t('conversation.queue.resume')}
                  </ControlButton>
                </div>
              )}
              {guidanceMessages.map(message => (
                <QueueRow
                  translate={t}
                  key={message.id}
                  id={message.id}
                  content={message.content}
                  status={message.status}
                  error={message.error}
                  mode="guidance"
                  onCancel={onCancelGuidanceMessage}
                  onInterrupt={onInterruptAndSendQueuedMessage}
                />
              ))}
              {renderedMessages.map(message => (
                <QueueRow
                  translate={t}
                  key={message.id}
                  id={message.id}
                  content={message.content}
                  status={message.status}
                  error={message.error}
                  notice={message.notice}
                  deliveryMode={message.deliveryMode}
                  runtimeQueued={message.runtimeQueued}
                  runtimeQueuePosition={message.runtimeQueuePosition}
                  mode="queue"
                  onForceStart={message.sequenceTransfer ? undefined : onForceStartQueuedMessage}
                  onRetry={
                    message.status === 'failed' &&
                    !message.runtimeQueued &&
                    !message.sequenceTransfer &&
                    message.deliveryMode !== 'guidance' &&
                    canExpediteQueuedMessage?.(message.id) !== false
                      ? onRetryQueuedMessage
                      : undefined
                  }
                  onGuide={
                    canExpediteQueuedMessage?.(message.id) === false
                      ? undefined
                      : onSendQueuedAsGuidance
                  }
                  onInterrupt={
                    canExpediteQueuedMessage?.(message.id) === false
                      ? undefined
                      : onInterruptAndSendQueuedMessage
                  }
                  onEdit={
                    message.sequenceTransfer || canEditQueuedMessage?.(message.id) === false
                      ? undefined
                      : onEditQueuedMessage
                  }
                  moves={getQueueMoveActions?.(message.id)}
                  canReorder={
                    reorderable.has(message.id) &&
                    queuedMessageIds.length > 1 &&
                    Boolean(onReorderQueuedMessages)
                  }
                  onCancel={
                    message.sequenceTransfer || canCancelQueuedMessage?.(message.id) === false
                      ? undefined
                      : onCancelQueuedMessage
                  }
                />
              ))}
            </div>
          )
        }}
      </SortableRoot>
    </div>
  )
}

function queuedMessageDisplayPriority(status: QueuedWorkbenchMessage['status']): number {
  if (status === 'sending') return 0
  if (status === 'queued') return 1
  return 2
}

interface QueueRowProps {
  translate: CollaborationTranslate
  id: string
  content: string
  status: QueuedWorkbenchMessage['status'] | GuidanceWorkbenchMessage['status']
  error?: string
  notice?: string
  deliveryMode?: QueuedWorkbenchMessage['deliveryMode']
  runtimeQueued?: boolean
  runtimeQueuePosition?: number | null
  mode: 'queue' | 'guidance'
  onForceStart?: (id: string) => void
  onRetry?: (id: string) => void
  onGuide?: (id: string) => void
  onEdit?: (id: string) => void
  moves?: { up?: () => void; down?: () => void }
  onInterrupt?: (id: string) => void
  canReorder?: boolean
  onCancel?: (id: string) => void
}

function QueueRow({
  translate: t,
  id,
  content,
  status,
  error,
  notice,
  deliveryMode,
  runtimeQueued = false,
  runtimeQueuePosition,
  mode,
  onForceStart,
  onRetry,
  onGuide,
  onEdit,
  moves,
  onInterrupt,
  canReorder = false,
  onCancel,
}: QueueRowProps) {
  const summary = useMemo(() => {
    const quote = splitMessageQuote(content)
    return quote ? quote.reply || decodeMessageQuoteBody(quote.body) : content
  }, [content])
  const isBusy = status === 'sending'
  const isSendingGuidance = isBusy && deliveryMode === 'guidance'
  const showInlineInterrupt = Boolean(onInterrupt) && !runtimeQueued && !onRetry
  const statusText =
    status === 'failed'
      ? (error ?? t('conversation.queue.send_failed'))
      : status === 'expired'
        ? (error ?? t('conversation.queue.expired'))
        : status === 'sending'
          ? isSendingGuidance
            ? t('conversation.queue.guiding')
            : (notice ?? t('conversation.queue.sending'))
          : runtimeQueued
            ? runtimeQueuePosition
              ? t('workbench.runtime_follow_up_queued_position', undefined, {
                  position: runtimeQueuePosition,
                })
              : t('workbench.runtime_follow_up_queued')
            : null

  return (
    <SortableItem
      value={mode === 'guidance' ? `guidance:${id}` : id}
      label={summary}
      disabled={!canReorder}
      data-testid={`conversation-queue-row-${id}`}
      className="flex min-h-8 flex-wrap items-center gap-x-2 rounded-xl px-2 text-sm text-text-secondary hover:bg-surface"
    >
      {canReorder && (
        <SortableHandle
          type="button"
          data-testid={`queue-drag-handle-${id}`}
          className="shrink-0 text-text-muted hover:bg-muted"
          aria-label={t('conversation.queue.reorder')}
          title={t('conversation.queue.reorder')}
        >
          <GripVertical className="h-4 w-4" aria-hidden="true" />
        </SortableHandle>
      )}
      <span className="grid min-w-0 flex-[1_1_10rem] grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 [@container(min-width:28rem)]:flex">
        <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
        <span className="truncate text-text-secondary">{summary}</span>
        {statusText && (
          <span
            className={[
              'col-start-2 min-w-0 shrink-0 truncate text-xs [@container(min-width:28rem)]:max-w-[14rem]',
              status === 'failed' ? 'text-red-500' : 'text-text-muted',
            ].join(' ')}
          >
            {statusText}
          </span>
        )}
      </span>
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
        {onRetry && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`queue-retry-button-${id}`}
            onClick={() => onRetry(id)}
            className={`${controlActionDensity.dense} inline-flex min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary md:min-w-0`}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('common.retry')}</span>
          </ControlButton>
        )}
        {runtimeQueued && onForceStart && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`queue-force-start-button-${id}`}
            onClick={() => onForceStart(id)}
            disabled={isBusy}
            className={`${controlActionDensity.dense} inline-flex min-w-11 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-text-secondary hover:bg-muted hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 md:min-w-0`}
            aria-label={t('workbench.runtime_follow_up_force_start')}
          >
            <Zap className="h-3.5 w-3.5" />
            <span>{t('workbench.runtime_follow_up_force_start')}</span>
          </ControlButton>
        )}
        {mode === 'queue' && !runtimeQueued && !onRetry && !isSendingGuidance && onGuide && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`queue-guidance-button-${id}`}
            onClick={() => onGuide?.(id)}
            disabled={isBusy}
            className={`${controlActionDensity.dense} inline-flex min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 md:min-w-0`}
            aria-label={t('conversation.queue.send_as_guidance')}
          >
            <CornerDownRight className="h-3.5 w-3.5" />
            <span>{t('conversation.queue.guide')}</span>
          </ControlButton>
        )}
        {showInlineInterrupt && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`queue-interrupt-button-${id}`}
            onClick={() => onInterrupt?.(id)}
            className={`${controlActionDensity.dense} inline-flex min-w-11 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-text-secondary hover:bg-muted hover:text-text-primary md:min-w-0`}
            aria-label={t('workbench.interrupt_and_send')}
          >
            <Zap className="h-3.5 w-3.5" />
            <span>{t('workbench.interrupt_and_send_short')}</span>
          </ControlButton>
        )}
        {!isSendingGuidance && onCancel && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`queue-cancel-button-${id}`}
            onClick={() => onCancel?.(id)}
            disabled={isBusy}
            className={`${runtimeQueued ? controlActionDensity.dense : controlIconActionDensity.dense} inline-flex min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs text-text-muted hover:bg-muted hover:text-text-secondary disabled:cursor-not-allowed disabled:opacity-50 md:min-w-7`}
            aria-label={runtimeQueued ? t('common.cancel') : t('conversation.queue.remove')}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {runtimeQueued && <span>{t('common.cancel')}</span>}
          </ControlButton>
        )}
        {mode === 'queue' && !runtimeQueued && !isBusy && (onEdit || moves?.up || moves?.down) && (
          <ActionMenu
            density="dense"
            ariaLabel={t('conversation.queue.more')}
            testId={`queue-more-button-${id}`}
            icon={MoreHorizontal}
            triggerClassName="inline-flex items-center justify-center rounded-lg text-text-muted hover:bg-muted hover:text-text-secondary"
            items={[
              ...(onEdit
                ? [
                    {
                      label: t('conversation.queue.edit'),
                      icon: Pencil,
                      testId: `queue-edit-button-${id}`,
                      onSelect: () => onEdit(id),
                    },
                  ]
                : []),
              ...(moves?.up
                ? [
                    {
                      label: t('workbench.move_up', '上移'),
                      icon: ArrowUp,
                      testId: `queue-move-up-${id}`,
                      onSelect: moves.up,
                    },
                  ]
                : []),
              ...(moves?.down
                ? [
                    {
                      label: t('workbench.move_down', '下移'),
                      icon: ArrowDown,
                      testId: `queue-move-down-${id}`,
                      onSelect: moves.down,
                    },
                  ]
                : []),
            ]}
          />
        )}
      </div>
    </SortableItem>
  )
}
