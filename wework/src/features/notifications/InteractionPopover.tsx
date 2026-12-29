import { Popover, PopoverContent } from '@wegent/collaboration/controls/Popover'
import { X } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

/** Keep the pane inline for full context, standalone windows and narrow layouts. */
export function InteractionPopover({
  enabled,
  anchorId,
  label,
  closed,
  onClose,
  children,
}: {
  enabled: boolean
  anchorId: string
  label: string
  closed: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const panel = useRef<HTMLDivElement>(null)
  if (!enabled) return children
  if (closed) return null
  const close = () => {
    onClose()
    document.getElementById(anchorId)?.focus({ preventScroll: true })
  }
  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (open) return
        details.cancel()
        // Rows select their own item on click. Leave tab switches and nested controls in charge of focus.
        if (details.reason === 'focus-out' || details.reason === 'window-blur') return
        if (details.reason === 'outside-press') {
          const target = details.event?.target
          if (
            target instanceof Element &&
            target.closest('.interaction-queue [data-interaction-id]')
          )
            return
          onClose()
          return
        }
        close()
      }}
    >
      <PopoverContent
        ref={panel}
        anchor={`#${CSS.escape(anchorId)}`}
        side="right"
        align="center"
        initialFocus={() =>
          panel.current?.querySelector<HTMLInputElement>(
            '[data-testid="interaction-reply-input"]'
          ) ?? panel.current
        }
        finalFocus="none"
        aria-label={label}
        data-testid="interaction-popover"
        className="interaction-popover z-system-popover flex max-h-[var(--available-height)] w-[min(600px,var(--available-width))] flex-col overflow-y-auto overscroll-contain rounded-xl bg-popover text-text-primary shadow-lg"
      >
        <Button
          size="icon"
          variant="ghost"
          type="button"
          data-testid="interaction-popover-close"
          className="absolute right-2 top-2 z-10 size-7 text-text-secondary"
          aria-label={t('standIn.close')}
          onClick={close}
        >
          <X aria-hidden="true" />
        </Button>
        {children}
      </PopoverContent>
    </Popover>
  )
}
