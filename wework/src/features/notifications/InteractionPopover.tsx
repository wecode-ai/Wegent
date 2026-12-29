import { Popover, PopoverContent } from '@wegent/collaboration/controls/Popover'
import { X } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

/** Keep the pane inline for full context, standalone windows and narrow layouts. */
export function InteractionPopover({
  enabled,
  anchorId,
  heading,
  label,
  closed,
  onClose,
  children,
}: {
  enabled: boolean
  anchorId: string
  heading: ReactNode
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
        sideOffset={16}
        align="center"
        initialFocus={() =>
          panel.current?.querySelector<HTMLInputElement>(
            '[data-testid="interaction-reply-input"]'
          ) ?? panel.current
        }
        finalFocus="none"
        aria-label={label}
        data-testid="interaction-popover"
        className="z-system-popover flex max-h-[var(--available-height)] w-[min(520px,var(--available-width))] flex-col overflow-hidden rounded-xl bg-popover p-0 text-text-primary shadow-lg"
      >
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border pl-4 pr-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-base font-medium">
            {heading}
          </div>
          <Button
            size="icon"
            variant="ghost"
            type="button"
            data-testid="interaction-popover-close"
            className="shrink-0 text-text-secondary"
            aria-label={t('standIn.close')}
            onClick={close}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
        {children}
      </PopoverContent>
    </Popover>
  )
}
