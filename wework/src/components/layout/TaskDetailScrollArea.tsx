import { useId, type CSSProperties, type ReactNode, type RefObject } from 'react'
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
} from '@wegent/collaboration/controls/ScrollArea'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { WorkbenchScrollbar } from './WorkbenchScrollbar'

interface TaskDetailScrollAreaProps {
  children: ReactNode
  defaultEmbeddedBrowserLabel: string
  frameClassName?: string
  frameStyle?: CSSProperties
  findSurfaceRef?: RefObject<HTMLDivElement | null>
  hasConversation: boolean
  layoutResizing?: boolean
  overlay?: ReactNode
  scrollbarRef: RefObject<HTMLDivElement | null>
  showPageTopBar: boolean
  viewportRef: RefObject<HTMLDivElement | null>
  viewportWidth?: number | null
}

export function TaskDetailScrollArea({
  children,
  defaultEmbeddedBrowserLabel,
  frameClassName,
  frameStyle,
  findSurfaceRef,
  hasConversation,
  layoutResizing = false,
  overlay,
  scrollbarRef,
  showPageTopBar,
  viewportRef,
  viewportWidth = null,
}: TaskDetailScrollAreaProps) {
  const viewportId = useId()
  const { t } = useTranslation('common')
  const lockViewportWidth = hasConversation && viewportWidth !== null && viewportWidth > 0
  return (
    <ScrollArea
      ref={findSurfaceRef}
      type="auto"
      data-testid="desktop-workbench-scroll-frame"
      data-conversation-find-surface={hasConversation ? '' : undefined}
      className={frameClassName}
      style={frameStyle}
    >
      <ScrollAreaViewport
        id={viewportId}
        ref={viewportRef}
        data-testid="desktop-workbench-content"
        data-scroll-origin="top"
        data-layout-resizing={layoutResizing ? 'true' : undefined}
        tabIndex={hasConversation ? 0 : undefined}
        data-embedded-browser-label={defaultEmbeddedBrowserLabel}
        style={{
          // The frame owns both dimensions. Growing transcript content only
          // changes the scroll range, never the pane's intrinsic size.
          contain: 'size',
          overflowX: 'hidden',
          overflowY: hasConversation ? 'auto' : 'hidden',
          ...(lockViewportWidth ? { width: `${viewportWidth}px` } : undefined),
        }}
        className={cn(
          'relative h-full min-h-0 scrollbar-none [overflow-anchor:none]',
          lockViewportWidth ? 'shrink-0' : 'min-w-0 flex-1',
          showPageTopBar && 'pt-11'
        )}
      >
        <ScrollAreaContent
          // The viewport has a single content box. Let it grow with the transcript
          // so the scrollbar observes its actual height, including while reading.
          className={cn(
            'relative flex min-w-0 p-0',
            hasConversation ? 'min-h-full flex-col' : 'h-full'
          )}
        >
          {children}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      {hasConversation ? (
        <WorkbenchScrollbar
          ref={scrollbarRef}
          orientation="vertical"
          testId="desktop-workbench-scrollbar"
          thumbTestId="desktop-workbench-scrollbar-thumb"
          keyboard={{ label: t('workbench.conversation_scrollbar'), viewportId, viewportRef }}
          className="absolute bottom-[3px] right-[3px] top-[3px] z-critical w-2 p-0"
        />
      ) : null}
      {overlay}
    </ScrollArea>
  )
}
