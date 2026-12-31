import { Button as ControlButton } from '../markdown/Button'
import {
  useContext,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type TransitionEvent as ReactTransitionEvent,
} from 'react'
import { Check, CircleAlert, Copy, CornerDownLeft, Pencil, Quote } from 'lucide-react'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { Tooltip } from '../controls/Tooltip'
import { useMarkdownServices } from '../markdown/MarkdownServices'
import { useConversationTranslation } from './ConversationTranslation'
import { useToolInteractionServices } from './ToolInteractionServices'
import { composerActionFor, MainComposerActionContext } from './mainComposerAction'

function ForkTurnIcon() {
  return (
    <svg
      data-testid="fork-message-icon"
      aria-hidden="true"
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 12h4c4 0 4-6 8-6h6" />
      <path d="M7 12c4 0 4 6 8 6h6" />
      <path d="m18 3 3 3-3 3" />
      <path d="m18 15 3 3-3 3" />
    </svg>
  )
}

const RECENT_MESSAGE_TIME_RANGE_MS = 7 * 24 * 60 * 60 * 1000
const ACTION_CLASS =
  'flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-secondary'
function formatMessageTime(
  createdAt: string,
  t: ReturnType<typeof useConversationTranslation>['t']
) {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()

  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (isToday) return time

  const ageMs = now.getTime() - date.getTime()
  if (ageMs >= 0 && ageMs < RECENT_MESSAGE_TIME_RANGE_MS) {
    return `${t(`message_time.weekday_${date.getDay()}`)}${time}`
  }

  const dateLabel = t('message_time.month_day', {
    month: date.getMonth() + 1,
    day: date.getDate(),
  })
  if (date.getFullYear() === now.getFullYear()) {
    return `${dateLabel} ${time}`
  }

  return t('message_time.year_date', {
    year: date.getFullYear(),
    date: dateLabel,
    time,
  })
}

export function MessageHoverActions({
  message,
  copyContent = message.content,
  forwardContent = copyContent,
  align,
  visible,
  onEdit,
  onFork,
}: {
  message: WorkbenchMessage
  copyContent?: string
  forwardContent?: string
  align: 'left' | 'right'
  visible: boolean
  onEdit?: () => void
  onFork?: () => Promise<void> | void
}) {
  const { t } = useConversationTranslation()
  const { copyText } = useMarkdownServices()
  const { onOutputAction } = useToolInteractionServices()
  const mainComposer = useContext(MainComposerActionContext)
  const [copyFeedback, setCopyFeedback] = useState<{
    status: 'idle' | 'copied' | 'failed'
    generation: number
  }>({ status: 'idle', generation: 0 })
  const copyRequest = useRef(0)
  const [forking, setForking] = useState(false)
  const [observedVisible, setObservedVisible] = useState(visible)
  const [focusWithin, setFocusWithin] = useState(false)
  const time = formatMessageTime(message.createdAt, t)
  const copyStatus = copyFeedback.status
  const copied = copyStatus === 'copied'
  const failed = copyStatus === 'failed'
  const copyLabel = t(
    failed
      ? 'message_actions.copy_failed'
      : copied
        ? 'message_actions.copied'
        : 'message_actions.copy_message'
  )

  if (observedVisible !== visible) {
    setObservedVisible(visible)
    if (visible && !focusWithin) {
      // Reopening invalidates pending feedback even if the hide transition was interrupted.
      setCopyFeedback(current => ({ status: 'idle', generation: current.generation + 1 }))
    }
  }

  const handleCopy = async (event: ReactMouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget
    if (event.detail > 0) {
      button.blur()
    }
    const request = ++copyRequest.current
    const generation = copyFeedback.generation
    let status: 'copied' | 'failed' = 'copied'
    try {
      await copyText(copyContent)
    } catch {
      status = 'failed'
    }
    if (
      request === copyRequest.current &&
      (visible || button.ownerDocument.activeElement === button)
    ) {
      setCopyFeedback(current =>
        current.generation === generation ? { status, generation } : current
      )
    }
    if (
      status === 'copied' &&
      message.role === 'assistant' &&
      message.status === 'done' &&
      copyContent.trim()
    ) {
      onOutputAction?.('copy', 'assistant_message')
    }
  }

  const handleActionsTransitionEnd = (event: ReactTransitionEvent<HTMLDivElement>) => {
    if (
      event.target !== event.currentTarget ||
      event.propertyName !== 'opacity' ||
      visible ||
      event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement)
    ) {
      return
    }

    setCopyFeedback(current => ({ status: 'idle', generation: current.generation + 1 }))
  }

  const copyHint = copyStatus === 'idle' ? t('message_actions.copy') : copyLabel
  const copyAction = (
    <span data-testid="copy-message-action" className="flex h-6 w-6 items-center justify-center">
      <Tooltip label={copyHint} testId="copy-message-label">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="copy-message-button"
          onClick={event => void handleCopy(event)}
          className={ACTION_CLASS}
          aria-label={copyLabel}
        >
          {copied ? (
            <Check data-testid="copy-message-success-icon" className="h-3.5 w-3.5" />
          ) : failed ? (
            <CircleAlert
              data-testid="copy-message-failure-icon"
              className="h-3.5 w-3.5 text-destructive"
            />
          ) : (
            <Copy data-testid="copy-message-icon" className="h-3.5 w-3.5" />
          )}
        </ControlButton>
      </Tooltip>
      <span role="status" className="sr-only">
        {copyStatus === 'idle' ? '' : copyLabel}
      </span>
    </span>
  )

  const quoting = mainComposer?.kind === 'quote'
  const insert = composerActionFor(mainComposer, message.role, 'markdown')
  const ComposerIcon = quoting ? Quote : CornerDownLeft
  const composerAction =
    mainComposer && insert && /\S/.test(forwardContent) ? (
      <Tooltip
        label={mainComposer.label}
        testId={quoting ? 'quote-message-label' : 'forward-to-main-composer-label'}
      >
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={quoting ? 'quote-message-button' : 'forward-to-main-composer-button'}
          onClick={() => insert(forwardContent)}
          className={ACTION_CLASS}
          aria-label={mainComposer.label}
        >
          <ComposerIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </ControlButton>
      </Tooltip>
    ) : null

  const editLabel = t(
    message.runtimeGuidance ? 'message_actions.revise_guidance' : 'message_actions.edit'
  )
  const editAction = onEdit ? (
    <span data-testid="edit-message-action" className="flex h-6 w-6 items-center justify-center">
      <Tooltip label={editLabel} testId="edit-message-label">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="edit-message-button"
          onClick={event => {
            if (event.detail > 0) {
              event.currentTarget.blur()
            }
            onEdit()
          }}
          className={ACTION_CLASS}
          aria-label={message.runtimeGuidance ? editLabel : t('message_actions.edit_message')}
        >
          <Pencil data-testid="edit-message-icon" className="h-3.5 w-3.5" />
        </ControlButton>
      </Tooltip>
    </span>
  ) : null

  const forkAction = onFork ? (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="fork-message-button"
      onClick={() => {
        if (forking) return
        setForking(true)
        void (async () => {
          try {
            await onFork()
          } catch {
            // The workbench callback owns user-visible error reporting.
          } finally {
            setForking(false)
          }
        })()
      }}
      disabled={forking}
      aria-label={t('continue_in_new_task')}
      className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-secondary disabled:pointer-events-none disabled:opacity-50"
    >
      <ForkTurnIcon />
    </ControlButton>
  ) : null

  const timeLabel = time ? (
    <span
      data-testid="message-hover-time"
      className="select-none whitespace-nowrap px-1 text-xs text-text-muted"
    >
      {time}
    </span>
  ) : null

  return (
    <div
      data-testid="message-hover-actions"
      onFocus={() => setFocusWithin(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false)
      }}
      onTransitionEnd={handleActionsTransitionEnd}
      className={[
        'flex min-h-5 select-none items-center gap-1 text-xs text-text-muted transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100',
        visible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
        quoting ? '[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100' : '',
        align === 'right' ? 'justify-end' : 'justify-start',
      ].join(' ')}
    >
      {align === 'right' ? (
        <>
          {timeLabel}
          {composerAction}
          {copyAction}
          {editAction}
        </>
      ) : (
        <>
          {editAction}
          {copyAction}
          {composerAction}
          {forkAction}
          {timeLabel}
        </>
      )}
    </div>
  )
}
