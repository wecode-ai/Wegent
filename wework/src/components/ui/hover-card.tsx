import { cn } from '@/lib/utils'
import { focusableSelector, isFocusable } from '@wegent/collaboration/dom-events'
import {
  HoverCardContent,
  HoverCardTrigger,
  HoverCard as UiHoverCard,
} from '@wegent/collaboration/controls/HoverCard'
import { X } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { Button } from './button'

function edgeTabStop(container: HTMLElement, first = false) {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(focusableSelector))
  return first ? candidates.find(isFocusable) : candidates.findLast(isFocusable)
}

function canOpenPreview(trigger: HTMLElement | null) {
  if (!trigger || trigger.closest('[inert]')) return false
  // A delayed hover can fire after the modal takes focus but before the SDK
  // marks the background inert on the next paint.
  const modal = trigger.ownerDocument.activeElement?.closest('[aria-modal="true"]')
  return !modal || modal.contains(trigger)
}

interface HoverCardProps {
  children: ReactNode
  content: ReactNode
  testId: string
  interactive?: boolean
  disabled?: boolean
  openOnFocus?: boolean
  pinOnInteraction?: boolean
  pinOnInteractionSelector?: string
  pinned?: boolean
  onPinnedChange?(pinned: boolean): void
  onOpenChange?(open: boolean): void
  showClose?: boolean
  closeLabel?: string
  cardClassName?: string
  estimatedWidth?: number | null
  estimatedHeight?: number
  placement?: 'anchor' | 'viewport-right'
  viewportTop?: number
}

export function HoverCard({
  children,
  content,
  testId,
  interactive = false,
  disabled = false,
  openOnFocus = false,
  pinOnInteraction = false,
  pinOnInteractionSelector,
  pinned: controlledPinned,
  onPinnedChange,
  onOpenChange,
  showClose = false,
  closeLabel = 'Close',
  cardClassName,
  estimatedWidth = 310,
}: HoverCardProps) {
  const trigger = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  if (disabled && open) setOpen(false)
  const [internalPinned, setInternalPinned] = useState(false)
  const pinned = controlledPinned ?? internalPinned
  const updatePinned = (next: boolean) => {
    setInternalPinned(next)
    onPinnedChange?.(next)
  }
  const pinInteraction = ({ target }: { target: EventTarget }) => {
    if (
      pinOnInteraction &&
      !pinned &&
      target instanceof Element &&
      (!pinOnInteractionSelector || target.closest(pinOnInteractionSelector))
    )
      updatePinned(true)
  }
  const close = () => {
    updatePinned(false)
    setOpen(false)
    onOpenChange?.(false)
  }
  return (
    <UiHoverCard
      open={!disabled && (open || pinned)}
      disabled={disabled}
      delay={450}
      closeDelay={120}
      onOpenChange={(next, details) => {
        if (
          next &&
          (!canOpenPreview(trigger.current) || (details.reason === 'trigger-focus' && !openOnFocus))
        ) {
          details.cancel()
          return
        }
        if (
          !next &&
          openOnFocus &&
          details.reason === 'focus-out' &&
          details.event instanceof FocusEvent &&
          details.event.relatedTarget instanceof Node &&
          trigger.current?.contains(details.event.relatedTarget)
        ) {
          details.cancel()
          return
        }
        if (!next && pinned && ['trigger-hover', 'focus-out'].includes(details.reason)) {
          details.cancel()
          return
        }
        if (!next && pinned) updatePinned(false)
        setOpen(next)
        onOpenChange?.(next)
      }}
    >
      <HoverCardTrigger
        render={<div ref={trigger} />}
        tabIndex={openOnFocus ? -1 : undefined}
        data-testid={`${testId}-trigger`}
        onKeyDownCapture={event => {
          // The SDK treats the entire trigger as one Tab stop. Finish its inline actions first.
          if (!openOnFocus || !open || event.key !== 'Tab' || event.shiftKey) return
          if (event.target !== edgeTabStop(event.currentTarget)) {
            event.stopPropagation()
          }
        }}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        data-testid={testId}
        data-pinned={pinned ? 'true' : 'false'}
        side="right"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        style={{ width: estimatedWidth ?? undefined }}
        onKeyDownCapture={event => {
          if (!openOnFocus || event.key !== 'Tab' || !trigger.current) return
          if (event.target !== edgeTabStop(event.currentTarget, event.shiftKey)) return
          event.stopPropagation()
          // Inline popovers already follow the row in native Tab order. Refocusing the
          // row before the browser advances would send Tab back to the first copy button.
          if (trigger.current.nextElementSibling === event.currentTarget) return

          // Only a portalled card needs to resume traversal at its trigger.
          const last = edgeTabStop(trigger.current)
          if (event.shiftKey && last) event.preventDefault()
          const resumeAt = last ?? trigger.current
          resumeAt.focus({ preventScroll: true })
        }}
        onFocusCapture={pinInteraction}
        onClickCapture={pinInteraction}
        className={cn(
          'z-system-popover max-h-[min(360px,var(--available-height))] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-border bg-popover p-3 text-sm text-text-primary shadow-lg',
          interactive ? 'pointer-events-auto' : 'pointer-events-none',
          pinned && 'pr-10',
          cardClassName
        )}
      >
        {(showClose || pinned) && (
          <Button
            variant="ghost"
            size="icon"
            data-testid={`${testId}-close`}
            aria-label={closeLabel}
            onClick={close}
            className="absolute right-2 top-2 z-10 h-7 w-7"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </Button>
        )}
        {content}
      </HoverCardContent>
    </UiHoverCard>
  )
}
