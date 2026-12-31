import { ChevronDown, ChevronUp } from 'lucide-react'
import { useCallback, useState } from 'react'
import { observeChildLayout } from '../dom-events'
import { IconButton } from '../controls/IconButton'
import { useConversationTranslation } from './ConversationTranslation'
import type { QuoteAuthor } from './messageQuoteFormat'

export function MessageQuote({
  quote,
  forceExpanded,
}: {
  quote: { author: QuoteAuthor; text: string }
  forceExpanded?: boolean
}) {
  const { t } = useConversationTranslation()
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const open = forceExpanded || expanded
  const measure = useCallback(
    (element: HTMLQuoteElement | null) => {
      if (!element || open) return
      return observeChildLayout(element, () => {
        setOverflow(element.scrollHeight > element.clientHeight + 1)
      })
    },
    [open, quote.text]
  )
  const Toggle = expanded ? ChevronUp : ChevronDown
  const label = t(expanded ? 'quote.collapse' : 'quote.expand')
  return (
    <div className="flex min-w-0 flex-1 self-center items-start gap-1 text-sm leading-5 text-text-secondary">
      <blockquote
        ref={measure}
        className={[
          'min-w-0 flex-1 whitespace-pre-wrap break-words border-s-2 border-primary/50 ps-2',
          !open ? 'line-clamp-2' : forceExpanded ? '' : 'max-h-40 overflow-y-auto',
        ].join(' ')}
      >
        <span data-search-excluded className="font-medium">
          {t('quote.' + quote.author)}
        </span>
        {quote.text}
      </blockquote>
      {!forceExpanded && overflow && (
        <IconButton
          density="compact"
          data-testid="toggle-message-quote-button"
          aria-expanded={expanded}
          aria-label={label}
          tooltip={label}
          onClick={() => setExpanded(value => !value)}
        >
          <Toggle aria-hidden="true" className="size-4" />
        </IconButton>
      )}
    </div>
  )
}
