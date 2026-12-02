import { memo, type KeyboardEvent, type PointerEventHandler } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { MIN_SIDEBAR_WIDTH, resizeDesktopSidebar, useSidebarMaxWidth } from './useResizableSidebar'

const KEYBOARD_RESIZE_STEP = 16

export const DesktopSidebarResizeHandle = memo(function DesktopSidebarResizeHandle({
  width,
  sidebarId,
  testId,
  onResizeStart,
  className,
}: {
  width: number
  sidebarId: string
  testId: string
  onResizeStart: PointerEventHandler<HTMLElement>
  className?: string
}) {
  const { t } = useTranslation('common')
  const maximum = useSidebarMaxWidth()
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const widths: Record<string, number> = {
      ArrowLeft: width - KEYBOARD_RESIZE_STEP,
      ArrowRight: width + KEYBOARD_RESIZE_STEP,
      Home: MIN_SIDEBAR_WIDTH,
      End: maximum,
    }
    if (!Object.hasOwn(widths, event.key)) return
    const nextWidth = widths[event.key]
    event.preventDefault()
    resizeDesktopSidebar(nextWidth)
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-controls={sidebarId}
      aria-label={t('workbench.resize_sidebar', '调整侧边栏宽度')}
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={maximum}
      aria-valuenow={width}
      aria-valuetext={t('workbench.sidebar_width_pixels', { width })}
      data-testid={testId}
      onPointerDown={onResizeStart}
      onKeyDown={onKeyDown}
      className={cn(
        'absolute right-[-14px] top-0 z-[80] h-full w-[18px] cursor-col-resize touch-none bg-transparent after:absolute after:left-1 after:top-0 after:h-full after:w-px after:bg-transparent after:transition-colors after:duration-150 hover:after:bg-primary/35 focus-visible:outline-none keyboard:focus-visible:after:w-0.5 keyboard:focus-visible:after:bg-focus',
        className
      )}
    />
  )
})
