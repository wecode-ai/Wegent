import { Tooltip } from '@/components/ui/tooltip'
import { changeRequestVisualStatus } from '@/features/workbench/changeRequestStatus'
import type { ResourceObservation } from '@/features/workbench/resourceObservation'
import { useTranslation } from '@/hooks/useTranslation'
import { openExternalUrl } from '@/lib/external-links'
import { cn } from '@/lib/utils'
import type { ChangeRequest } from '@/types/environment'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { useState } from 'react'
import { ChangeRequestStatusGlyph } from './ChangeRequestStatusGlyph'
import { ResourceObservationStatus } from './ResourceObservationStatus'

interface ChangeRequestStatusSnapshot {
  changeRequest: ChangeRequest | null
  stale?: boolean
  observation?: ResourceObservation
}

export function ChangeRequestStatusIcon({
  snapshot,
  testId,
  repairing = false,
  onContinueRepair,
  className,
  popoverAlign = 'right',
  glyphSize = 'compact',
  mainIconTestId,
}: {
  snapshot: ChangeRequestStatusSnapshot | null
  testId: string
  repairing?: boolean
  onContinueRepair?: () => Promise<void> | void
  className?: string
  popoverAlign?: 'left' | 'right'
  glyphSize?: 'compact' | 'environment'
  mainIconTestId?: string
}) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const changeRequest = snapshot?.changeRequest
  const theme = useCollaborationPortalTheme()

  if (!changeRequest) return null
  const status = changeRequestVisualStatus(changeRequest)
  const label = t(`workbench.change_request_status_${status}`, status)
  const prefix = changeRequest.provider === 'gitlab' ? '!' : '#'

  return (
    <span
      className={cn('inline-flex shrink-0', className)}
      onClick={event => event.stopPropagation()}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip label={`${prefix}${changeRequest.number} · ${label}`} disabled={open}>
          <PopoverTrigger
            render={<button type="button" />}
            data-testid={testId}
            aria-label={`${prefix}${changeRequest.number} · ${label}`}
            aria-expanded={open}
            className="group/request flex h-6 w-6 items-center justify-center rounded-md keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          >
            <ChangeRequestStatusGlyph
              status={status}
              size={glyphSize}
              mainIconTestId={mainIconTestId}
            />
          </PopoverTrigger>
        </Tooltip>
        <PopoverContent
          {...theme}
          aria-label={changeRequest.title}
          align={popoverAlign === 'left' ? 'start' : 'end'}
          sideOffset={4}
          collisionPadding={8}
          data-testid={testId + '-popover'}
          className={cn(theme.className, controlPopup, 'w-64 p-3')}
        >
          <span className="block truncate text-sm font-medium text-text-primary">
            {prefix}
            {changeRequest.number} · {changeRequest.title}
          </span>
          <span className="mt-1 block text-xs text-text-secondary">{label}</span>
          {snapshot?.observation && (
            <span className="mt-1 block">
              <ResourceObservationStatus observation={snapshot.observation} />
            </span>
          )}
          {changeRequest.mergeQueueReason ? (
            <span className="mt-1 line-clamp-3 block text-xs text-text-muted">
              {changeRequest.mergeQueueReason}
            </span>
          ) : null}
          {snapshot?.stale ? (
            <span className="mt-1 block text-xs text-warning wework:text-amber-600">
              {t('workbench.change_request_status_stale', '状态可能已过期')}
            </span>
          ) : null}
          <span className="mt-3 flex items-center justify-end gap-2">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`${testId}-open`}
              onClick={() => {
                setOpen(false)
                void openExternalUrl(changeRequest.url)
              }}
              className="h-7 rounded-md px-2 text-xs text-text-secondary hover:bg-muted"
            >
              {t('workbench.change_request_open', '打开 PR')}
            </ControlButton>
            {onContinueRepair ? (
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid={`${testId}-repair`}
                disabled={repairing}
                onClick={() => {
                  setOpen(false)
                  void onContinueRepair()
                }}
                className="h-7 rounded-md bg-text-primary px-2 text-xs text-background disabled:opacity-50"
              >
                {repairing
                  ? t('workbench.change_request_repairing', 'AI 修复中')
                  : t('workbench.change_request_continue_repair', '让 AI 继续修复')}
              </ControlButton>
            ) : null}
          </span>
        </PopoverContent>
      </Popover>
    </span>
  )
}
