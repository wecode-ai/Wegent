import { cn } from '@/lib/utils'
import { memo, type KeyboardEventHandler, type PointerEventHandler } from 'react'

interface RightPanelResizeHandleProps {
  testId: string
  ariaLabel: string
  controlsId: string
  resizing?: boolean
  width?: number
  minWidth?: number
  maxWidth?: number
  valueText?: string
  className?: string
  onPointerDown: PointerEventHandler<HTMLDivElement>
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>
  onDoubleClick?: () => void
}

export const RightPanelResizeHandle = memo(function RightPanelResizeHandle({
  testId,
  ariaLabel,
  controlsId,
  resizing = false,
  width,
  minWidth,
  maxWidth,
  valueText,
  className,
  onPointerDown,
  onKeyDown,
  onDoubleClick,
}: RightPanelResizeHandleProps) {
  return (
    <div
      data-testid={testId}
      data-resizing={resizing ? 'true' : undefined}
      role="separator"
      tabIndex={onKeyDown ? 0 : undefined}
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-controls={controlsId}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      aria-valuetext={valueText}
      className={cn(
        'relative z-critical -mx-[3px] w-1.5 shrink-0 self-stretch cursor-col-resize touch-none bg-transparent after:absolute after:bottom-0 after:left-1/2 after:top-0 after:w-px after:-translate-x-1/2 after:bg-transparent after:transition-colors after:duration-150 after:ease-out hover:after:bg-primary/40 data-[resizing=true]:after:bg-primary/50 focus-visible:outline-none keyboard:focus-visible:after:w-0.5 keyboard:focus-visible:after:bg-focus',
        'transition-none',
        className
      )}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  )
})
