import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/hooks/useTranslation'
import type { RequestUserInputOption } from '@wegent/chat-core/runtime'
import { isImeEnterEvent } from '@wegent/chat-core/ime'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { ArrowUp, ArrowUpRight, LoaderCircle, PencilLine } from 'lucide-react'
import { memo, useMemo, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import {
  canReplyToInteraction,
  interactionOriginalScheme,
  type RuntimeInteraction,
} from './runtimeInteractions'
import { useRuntimeInteractions, type RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import { openWeworkScheme } from './schemeEvents'

/** Compact reminders share the owning request; full processing belongs to its entity. */
export function RuntimeInteractionReply({
  item,
  detail = false,
  equalOptions = false,
}: {
  item: RuntimeInteraction
  detail?: boolean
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
  if (!canReplyToInteraction(item))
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
  return (
    <div
      data-testid="interaction-reply"
      className={detail ? 'flex flex-wrap items-center gap-2' : 'space-y-3'}
    >
      {options.length > 0 && (
        <ReplyOptions
          item={item}
          options={options}
          detail={detail}
          equalOptions={equalOptions}
          disabled={disabled}
          autoFocus={!detail && !custom && !draft}
          respond={respond}
        />
      )}
      {!options.length || custom || draft ? (
        <form
          className={detail ? 'flex w-full max-w-xl items-center gap-2' : 'flex items-center gap-2'}
          onSubmit={event => {
            event.preventDefault()
            if (!disabled && draft.trim()) void respond(item, draft.trim())
          }}
        >
          <ControlInput
            data-testid="interaction-reply-input"
            aria-label={t('interactions.reply')}
            placeholder={t('interactions.reply_placeholder')}
            autoFocus={!detail || custom}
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
      ) : question?.is_other || question?.isOther ? (
        <Button
          variant="unstyled"
          type="button"
          data-testid="interaction-other-answer"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-normal text-text-secondary hover:bg-muted hover:text-text-primary md:min-h-9"
          onClick={() => setCustom(true)}
        >
          {detail && <PencilLine aria-hidden="true" className="h-4 w-4" />}
          {t('interactions.add_detail')}
        </Button>
      ) : null}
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
  detail,
  equalOptions,
  disabled,
  autoFocus,
  respond,
}: {
  item: RuntimeInteraction
  options: RequestUserInputOption[]
  detail: boolean
  equalOptions: boolean
  disabled: boolean
  autoFocus: boolean
  respond: RuntimeInteractionsValue['respond']
}) {
  const { t } = useTranslation('common')
  const hint = detail ? t('interactions.quick_reply_hint') : null
  const hintProps = hint ? { tooltip: hint, 'aria-description': hint } : undefined
  return (
    <div className={detail ? 'contents' : 'flex flex-wrap gap-2'}>
      {options.map((option, index) => (
        <Button
          key={`${index}:${option.value ?? option.label}`}
          data-testid={`interaction-answer-${index}`}
          variant={detail ? 'outline' : !equalOptions && index === 0 ? 'primary' : 'secondary'}
          {...hintProps}
          className={
            detail
              ? cn(
                  'min-w-0 max-w-full justify-start whitespace-normal rounded-xl px-4 py-2.5 text-left text-base font-normal hover:border-text-secondary/40 hover:bg-muted',
                  option.description && 'w-full'
                )
              : undefined
          }
          autoFocus={autoFocus && index === 0}
          disabled={disabled}
          onClick={() => void respond(item, option.value ?? option.label!)}
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {option.label || option.value}
            {detail && option.description && (
              <span className="mt-1 block text-sm text-text-secondary">{option.description}</span>
            )}
          </span>
          {disabled && <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />}
        </Button>
      ))}
    </div>
  )
})
