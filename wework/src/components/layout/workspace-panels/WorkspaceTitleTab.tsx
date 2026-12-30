import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { TabsTab } from '@wegent/collaboration/controls/Tabs'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Pin, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { observeWorkspaceTab } from './revealWorkspaceTab'
import styles from './WorkspaceTitleTab.module.css'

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
  const close = pinned ? undefined : onClose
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
        'border-b-0 px-0 md:min-h-7 relative flex h-11 max-w-[200px] only:shrink cursor-pointer items-stretch rounded-lg text-left text-xs font-medium transition-colors focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus pointer-events-auto md:h-7 [@media(pointer:coarse)]:h-11',
        close ? styles.closable : 'min-w-0',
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
            styles.select,
            'flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left'
          )}
        >
          <span
            className={cn(
              styles.icon,
              'flex size-4 shrink-0 items-center justify-center transition-opacity motion-reduce:transition-none'
            )}
          >
            {icon}
          </span>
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
      {close && (
        <span
          className={cn(
            styles.close,
            'absolute top-1/2 z-critical flex -translate-y-1/2 items-center transition-opacity motion-reduce:transition-none'
          )}
        >
          <ControlButton
            variant="ghost"
            size="icon"
            type="button"
            data-testid={closeTestId ?? (testId ? `${testId}-close-button` : undefined)}
            tabIndex={active ? 0 : -1}
            onClick={event => {
              event.stopPropagation()
              close()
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
