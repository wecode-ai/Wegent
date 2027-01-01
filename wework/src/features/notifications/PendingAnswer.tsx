import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Check, Circle, LoaderCircle } from 'lucide-react'
import { useMemo, useSyncExternalStore } from 'react'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { useCopyFeedback } from '@wegent/collaboration/useCopyFeedback'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import {
  canReplyToInteraction,
  canRetryOwnerReply,
  type RuntimeInteraction,
} from './runtimeInteractions'

/** Picking a suggested answer never submits a business decision. */
export function PendingAnswer({ item }: { item: RuntimeInteraction }) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const { copy, status } = useCopyFeedback(copyTextToClipboard)
  const question = item.payload.questions?.[0]
  const options = useMemo(
    () => question?.options?.filter(option => option.label || option.value),
    [question?.options]
  )
  const { id } = item
  const answerChoices = interactions?.answerChoices
  const selection = useSyncExternalStore(answerChoices?.subscribe ?? subscribeIdleResource, () =>
    answerChoices?.read(id)
  )
  const candidate = selection && options?.[selection.index]
  const chosen =
    candidate &&
    selection &&
    candidate.label === selection.option.label &&
    candidate.value === selection.option.value &&
    candidate.description === selection.option.description
      ? candidate
      : undefined
  const busy = interactions?.busy.has(id) ?? false
  const choices = useMemo(
    () =>
      options?.map((option, i) => {
        const selected = chosen === option
        const Icon = selected ? Check : Circle
        return (
          <Button
            variant="outline"
            size="sm"
            type="button"
            key={i}
            data-testid={`interaction-answer-${i}`}
            aria-pressed={selected}
            className="w-full items-start justify-start whitespace-normal py-2 text-left font-normal leading-5 aria-pressed:border-text-primary aria-pressed:bg-muted"
            disabled={busy}
            onClick={() => answerChoices?.select(id, selected ? undefined : { index: i, option })}
          >
            <Icon className="mt-1 size-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {option.label || option.value}
              {option.description && (
                <span className="block text-xs text-text-secondary">{option.description}</span>
              )}
            </span>
          </Button>
        )
      }),
    [options, chosen, busy, answerChoices, id]
  )
  if (!interactions || !question) return null
  const draft = interactions.drafts[id] ?? ''
  const answer = [chosen?.value || chosen?.label, draft.trim()].filter(Boolean).join('\n')
  const writable = canReplyToInteraction(item) || canRetryOwnerReply(item)
  const allowText = !options?.length || question.is_other || question.isOther || draft
  const error = interactions.errors[id]
  return (
    <div data-testid="interaction-reply" className="flex min-w-0 flex-col gap-2">
      {choices}
      <div
        className={
          allowText
            ? 'flex items-end gap-2 rounded-xl border border-border bg-muted/40 p-1.5 focus-within:border-focus'
            : 'flex justify-end'
        }
      >
        {allowText && (
          <Textarea
            rows={2}
            disabled={busy}
            data-testid="interaction-reply-input"
            aria-label={t('interactions.reply')}
            placeholder={t(
              options?.length ? 'interactions.supplement_answer' : 'interactions.reply_placeholder'
            )}
            className="min-h-0 min-w-0 flex-1 resize-none border-0 bg-transparent p-1.5 font-normal shadow-none focus-visible:ring-0 md:min-h-0"
            value={draft}
            onChange={e => interactions.setDraft(id, e.target.value)}
          />
        )}
        <Button
          type="button"
          variant={writable ? 'primary' : 'ghost'}
          size="sm"
          className="shrink-0 px-2.5 text-xs"
          data-testid={writable ? 'interaction-reply-send' : 'interaction-copy-answer'}
          disabled={busy || !answer}
          onClick={() => {
            if (writable) void interactions.respond(item, answer)
            else void copy(answer).catch(() => {})
          }}
        >
          {busy && <LoaderCircle className="size-4 animate-spin" />}
          {t(
            writable
              ? error
                ? 'interactions.retry_send'
                : 'interactions.send_answer'
              : status === 'copied'
                ? 'workbench.task_activity_copied'
                : status !== 'idle'
                  ? 'workbench.task_activity_copy_failed'
                  : 'interactions.copy_answer'
          )}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-status-error">
          {error}
        </p>
      )}
    </div>
  )
}
