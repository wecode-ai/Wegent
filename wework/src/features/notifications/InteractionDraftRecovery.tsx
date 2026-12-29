import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useCopyFeedback } from '@wegent/collaboration/useCopyFeedback'
import { useState } from 'react'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'

/** A retained reply belongs only to its original question, even after settlement. */
export function InteractionDraftRecovery({ id, text }: { id: string; text: string }) {
  const interactions = useRuntimeInteractions()
  const { t } = useTranslation('common')
  const { copy, status } = useCopyFeedback(copyTextToClipboard)
  const [discardFailed, setDiscardFailed] = useState(false)
  if (!interactions) return null
  const discard = async () => {
    setDiscardFailed(!(await interactions.discardDraft(id)))
  }
  return (
    <section
      aria-label={t('interactions.unsent_reply')}
      data-testid="interaction-unsent-reply"
      className="mt-3 border-l-2 border-border pl-3"
    >
      <div className="flex flex-wrap items-center gap-x-1 text-xs text-text-secondary">
        <span className="mr-auto">{t('interactions.unsent_reply')}</span>
        <Button
          type="button"
          data-testid="interaction-copy-unsent"
          variant="ghost"
          size="sm"
          className="px-2 text-xs font-normal"
          aria-live="polite"
          onClick={() => void copy(text).catch(() => {})}
        >
          {t(
            status === 'idle'
              ? 'workbench.task_activity_copy'
              : status === 'copied'
                ? 'workbench.task_activity_copied'
                : 'workbench.task_activity_copy_failed'
          )}
        </Button>
        <Button
          type="button"
          data-testid="interaction-discard-unsent"
          variant="ghost"
          size="sm"
          className="px-2 text-xs font-normal hover:text-destructive"
          onClick={() => void discard()}
        >
          {t('interactions.discard_unsent_reply')}
        </Button>
      </div>
      <ControlTextarea
        data-testid="interaction-unsent-text"
        aria-label={t('interactions.unsent_reply')}
        readOnly
        value={text}
        rows={1}
        className="max-h-[18vh] min-h-0 w-full resize-none rounded-none border-0 bg-transparent p-0 text-base leading-6 [field-sizing:content] md:min-h-0"
      />
      {discardFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t('interactions.discard_unsent_reply_failed')}
        </p>
      )}
    </section>
  )
}
