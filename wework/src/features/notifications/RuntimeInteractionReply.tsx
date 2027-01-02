import { PendingAnswer } from './PendingAnswer'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { RequestUserInputOption } from '@wegent/chat-core/runtime'
import { isImeEnterEvent } from '@wegent/chat-core/ime'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { ArrowUp, ArrowUpRight, LoaderCircle } from 'lucide-react'
import { memo, useMemo, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import {
  canRetryOwnerReply,
  canReplyToInteraction,
  interactionOriginalScheme,
  type RuntimeInteraction,
  hasMultipleQuestions,
} from './runtimeInteractions'
import { useRuntimeInteractions, type RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import { openWeworkScheme } from './schemeEvents'

/** Compact reminders share the owning request; full processing belongs to its entity. */
export function RuntimeInteractionReply({
  item,
  equalOptions = false,
}: {
  item: RuntimeInteraction
  equalOptions?: boolean
}) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const [custom, setCustom] = useState(false)
  const question = item.payload.questions?.[0]
  const options = useMemo(
    () => question?.options?.filter(option => option.label || option.value) ?? [],
    [question?.options]
  )
  if (!interactions) return null
  const { drafts, setDraft, respond, errors, busy } = interactions
  const disabled = busy.has(item.id)
  const draft = drafts[item.id] ?? ''
  if (!canRetryOwnerReply(item) && !canReplyToInteraction(item))
    return (
      <Button
        data-testid="interaction-open-original-action"
        variant="primary"
        onClick={() => openWeworkScheme(interactionOriginalScheme(item))}
      >
        {t('interactions.open_original')}
        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
      </Button>
    )
  if (hasMultipleQuestions(item)) return <PendingAnswer item={item} />
  const showInput = !options.length || custom || Boolean(draft)
  const otherAnswer = !showInput && (question?.is_other || question?.isOther) && (
    <Button
      variant="ghost"
      size="sm"
      type="button"
      data-testid="interaction-other-answer"
      className="gap-1 px-2 font-normal text-text-secondary"
      onClick={() => setCustom(true)}
    >
      {t('interactions.add_detail')}
    </Button>
  )
  return (
    <div data-testid="interaction-reply" className="space-y-3">
      {options.length > 0 && (
        <ReplyOptions
          item={item}
          options={options}
          equalOptions={equalOptions}
          disabled={disabled}
          autoFocus={!custom && !draft}
          respond={respond}
        />
      )}
      {otherAnswer}
      {showInput && (
        <form
          className="flex w-full items-center gap-2"
          onSubmit={event => {
            event.preventDefault()
            if (!disabled && draft.trim()) void respond(item, draft.trim())
          }}
        >
          <ControlInput
            data-testid="interaction-reply-input"
            aria-label={t('interactions.reply')}
            placeholder={t('interactions.reply_placeholder')}
            autoFocus
            value={draft}
            disabled={disabled}
            onChange={(event: ChangeEvent<HTMLInputElement>) =>
              setDraft(item.id, event.target.value)
            }
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
              if (isImeEnterEvent(event.nativeEvent)) event.preventDefault()
            }}
            className="min-h-11 min-w-0 flex-1 bg-transparent text-base md:min-h-9"
          />

          <Button
            type="submit"
            variant="primary"
            size="icon"
            className="h-11 w-11 shrink-0 md:h-8 md:w-8"
            data-testid="interaction-reply-send"
            aria-label={t('interactions.send')}
            disabled={disabled || !draft.trim()}
          >
            {disabled ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUp className="h-4 w-4" />
            )}
          </Button>
        </form>
      )}
      {errors[item.id] && (
        <p role="alert" className="w-full text-sm text-status-error">
          {errors[item.id]}
        </p>
      )}
    </div>
  )
}

const ReplyOptions = memo(function ReplyOptions({
  item,
  options,
  equalOptions,
  disabled,
  autoFocus,
  respond,
}: {
  item: RuntimeInteraction
  options: RequestUserInputOption[]
  equalOptions: boolean
  disabled: boolean
  autoFocus: boolean
  respond: RuntimeInteractionsValue['respond']
}) {
  const [attempted, setAttempted] = useState<number>()
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((option, index) => (
        <Button
          key={`${index}:${option.value ?? option.label}`}
          data-testid={`interaction-answer-${index}`}
          variant={!equalOptions && index === 0 ? 'primary' : 'secondary'}
          autoFocus={autoFocus && index === 0}
          disabled={disabled}
          aria-pressed={attempted === index}
          onClick={() => {
            setAttempted(index)
            void respond(item, option.value ?? option.label!)
          }}
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{option.label || option.value}</span>
          {disabled && attempted === index && (
            <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />
          )}
        </Button>
      ))}
    </div>
  )
})
