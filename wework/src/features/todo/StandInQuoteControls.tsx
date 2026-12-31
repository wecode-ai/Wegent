import { DesktopConversationTranslation } from '@/components/chat/DesktopConversationTranslation'
import type { ChatInputHandle } from '@/components/chat/ChatInput'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import {
  MainComposerActionContext,
  MessageQuote,
  readMessageQuote,
  type QuoteInput,
} from '@wegent/collaboration/conversation'
import { focusEditorTarget } from '@wegent/collaboration/dom-events'
import { X } from 'lucide-react'
import { useMemo, type ReactNode, type RefObject } from 'react'
import type { MessageQuoteDraft } from './standInMessageQuote'

type Editor = RefObject<ChatInputHandle | null>

export function StandInQuoteActions({
  draft,
  editor,
  children,
}: {
  draft?: MessageQuoteDraft
  editor: Editor
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const quote = useStableEvent((input: QuoteInput) => {
    if (!draft) return
    draft.quote(input)
    // Let the selection popover release the transcript range before focusing the editor.
    queueMicrotask(() => focusEditorTarget(editor.current))
  }, draft)
  const label = t('standIn.quote_message')
  const selectionLabel = t('standIn.quote_selection')
  const action = useMemo(
    () => (draft ? { kind: 'quote' as const, label, selectionLabel, quote } : null),
    [draft, label, selectionLabel, quote]
  )
  return (
    <MainComposerActionContext.Provider value={action}>
      {children}
    </MainComposerActionContext.Provider>
  )
}

export function StandInQuotePreview({
  draft,
  source,
  editor,
}: {
  draft: MessageQuoteDraft
  source: ReturnType<MessageQuoteDraft['read']>
  editor: Editor
}) {
  const { t } = useTranslation('common')
  const quote = useMemo(() => typeof source === 'string' && readMessageQuote(source), [source])
  const remove = t('standIn.remove_quote')
  return (
    <div
      data-testid="assistant-message-quote-preview"
      className="flex w-full min-w-0 items-start gap-2 rounded-lg bg-muted/60 px-2 py-1 text-sm text-text-secondary"
    >
      {quote ? (
        <DesktopConversationTranslation>
          <MessageQuote key={draft.revision()} quote={quote} />
        </DesktopConversationTranslation>
      ) : typeof source !== 'string' && 'error' in source ? (
        <span role="alert" className="flex-1 text-destructive">
          {t('standIn.quote_' + source.error)}
        </span>
      ) : (
        <span role="status" className="flex-1">
          {t('standIn.quote_preparing')}
        </span>
      )}
      <IconButton
        density="compact"
        data-testid="remove-message-quote-button"
        aria-label={remove}
        tooltip={remove}
        onClick={() => {
          draft.replace()
          focusEditorTarget(editor.current)
        }}
      >
        <X aria-hidden="true" className="size-4" />
      </IconButton>
    </div>
  )
}
