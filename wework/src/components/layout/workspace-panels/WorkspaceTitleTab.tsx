import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { TabsTab } from '@wegent/collaboration/controls/Tabs'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Pin, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { observeWorkspaceTab } from './revealWorkspaceTab'

/** Shared title-tab treatment for task and collaboration workspace panels. */
export function WorkspaceTitleTab({
  testId,
  active,
  pinned = false,
  label,
  title,
  icon,
  indicator,
  onMenu,
  onSelect,
  onClose,
  id,
  controls,
  value,
  closeTestId,
  closeLabel,
}: {
  testId?: string
  active: boolean
  pinned?: boolean
  label: string
  title?: string
  icon: ReactNode
  indicator?: ReactNode
  onMenu?: (position: { left: number; top: number }) => void
  onSelect(): void
  onClose?(): void
  id?: string
  controls?: string
  value?: string
  closeTestId?: string
  closeLabel?: string
}) {
  const { t } = useTranslation('common')
  const showClose = Boolean(onClose && !pinned)
  return (
    <TabsTab
      value={value ?? id ?? testId ?? label}
      render={<div ref={active ? observeWorkspaceTab : undefined} />}
      onContextMenu={
        onMenu
          ? event => {
              event.preventDefault()
              event.stopPropagation()
              onMenu({ left: event.clientX, top: event.clientY })
            }
          : undefined
      }
      onKeyDown={
        onMenu
          ? event => {
              if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
              event.preventDefault()
              event.stopPropagation()
              const rect = event.currentTarget.getBoundingClientRect()
              onMenu({ left: rect.left, top: rect.bottom })
            }
          : undefined
      }
      id={id}
      data-testid={testId}
      data-pinned={pinned ? 'true' : undefined}
      aria-controls={controls}
      className={cn(
        'border-b-0 px-0 md:min-h-7 group/tab relative flex h-11 min-w-0 max-w-[200px] only:shrink cursor-pointer items-stretch rounded-lg text-left text-xs font-medium transition-colors focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus pointer-events-auto md:h-7 [@media(pointer:coarse)]:h-11',
        active
          ? 'bg-muted text-text-primary'
          : 'text-text-secondary hover:bg-muted hover:text-text-primary'
      )}
      onClick={() => {
        if (active) onSelect()
      }}
    >
      <Tooltip label={title ?? label} side="bottom" onlyWhenTruncated="not-full">
        <ControlButton
          variant="ghost"
          size={null}
          type="button"
          tabIndex={-1}
          data-testid={testId ? `${testId}-select-button` : undefined}
          onClick={event => {
            event.stopPropagation()
            event.currentTarget.parentElement?.focus()
            onSelect()
          }}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pl-2 text-left',
            showClose ? 'pr-12 md:pr-8 [@media(pointer:coarse)]:pr-12' : 'pr-2'
          )}
        >
          {icon}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {pinned ? (
            <Pin
              data-testid={testId ? `${testId}-pinned-icon` : undefined}
              className="h-3 w-3 shrink-0 text-text-muted"
              aria-hidden="true"
            />
          ) : null}
          {indicator}
        </ControlButton>
      </Tooltip>
      {showClose && onClose && (
        <span className="pointer-events-auto absolute right-1 top-1/2 z-critical flex -translate-y-1/2 items-center opacity-100 transition-opacity md:pointer-events-none md:opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 motion-reduce:transition-none [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:opacity-100">
          <ControlButton
            variant="ghost"
            size="icon"
            type="button"
            data-testid={closeTestId ?? (testId ? `${testId}-close-button` : undefined)}
            tabIndex={active ? 0 : -1}
            onClick={event => {
              event.stopPropagation()
              onClose()
            }}
            className="flex h-11 w-11 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-text-primary/10 hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus md:h-6 md:w-6 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
            aria-label={closeLabel ?? t('workbench.close_right_workspace_panel')}
          >
            <X className="h-3 w-3" />
          </ControlButton>
        </span>
      )}
    </TabsTab>
  )
}
