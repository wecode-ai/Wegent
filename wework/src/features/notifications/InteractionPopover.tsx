import { Popover, PopoverContent } from '@wegent/collaboration/controls/Popover'
import { X } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { InteractionCloseContext } from './NotificationEntityContext'

/** Expand the same anchored surface when the user needs the original conversation or Issue. */
export function InteractionPopover({
  enabled,
  expanded,
  narrow,
  anchorId,
  heading,
  label,
  closed,
  onClose,
  children,
}: {
  enabled: boolean
  expanded: boolean
  narrow: boolean
  anchorId: string
  heading: ReactNode
  label: string
  closed: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const panel = useRef<HTMLDivElement>(null)
  if (closed) return null
  if (!enabled) return children
  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (open) return
        details.cancel()
        // The backdrop owns outside clicks. Resizing, refreshing and nested controls keep the preview.
        if (details.reason === 'escape-key' || details.reason === 'back') onClose()
      }}
    >
      <PopoverContent
        ref={panel}
        anchor={`#${CSS.escape(anchorId)}`}
        side="right"
        sideOffset={narrow ? 8 : 16}
        collisionPadding={narrow ? 8 : 52}
        align="center"
        initialFocus={() =>
          panel.current?.querySelector<HTMLInputElement>(
            '[data-testid="interaction-reply-input"]'
          ) ?? panel.current
        }
        finalFocus="none"
        aria-label={label}
        data-testid="interaction-popover"
        className={cn(
          'z-system-popover flex max-h-[var(--available-height)] max-w-[var(--available-width)] flex-col overflow-hidden rounded-xl bg-popover p-0 text-text-primary shadow-lg',
          expanded && 'interaction-comparison',
          !expanded &&
            'w-[420px] max-h-[min(82dvh,var(--available-height))] border border-border text-sm',
          narrow && expanded && 'h-[calc(var(--anchor-height)-16px)] w-[var(--available-width)]',
          !narrow && expanded && 'h-[min(84dvh,56rem)] w-[min(72rem,70vw)]'
        )}
      >
        <div
          className={
            heading
              ? 'flex min-h-11 shrink-0 items-center gap-2 border-b border-border pl-4 pr-2'
              : 'absolute right-2 top-2 z-10'
          }
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-base font-medium">
            {heading}
          </div>
          <Button
            size={narrow && heading ? 'sm' : 'icon'}
            variant="ghost"
            type="button"
            data-testid={narrow ? 'interactions-back-to-list' : 'interaction-popover-close'}
            className={cn(
              'shrink-0 text-text-secondary',
              narrow && heading ? 'min-h-11 gap-1' : !heading && 'md:size-7'
            )}
            aria-label={narrow ? t('interactions.back_to_list') : t('standIn.close')}
            onClick={onClose}
          >
            {narrow && heading ? t('interactions.back_to_list') : <X aria-hidden="true" />}
          </Button>
        </div>
        <InteractionCloseContext value={onClose}>{children}</InteractionCloseContext>
      </PopoverContent>
    </Popover>
  )
}
