import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { useOwnedFocusTarget } from '@wegent/collaboration/dom-events'
import { useRef, type ReactElement } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

export function EditorStatusDialog({
  onClose,
  children,
}: {
  onClose(): void
  children: ReactElement
}) {
  const { t } = useTranslation('common')
  const panel = useRef<HTMLDivElement>(null)
  useOwnedFocusTarget(panel, '[data-testid="issue-editor-load-close"]')
  return (
    <DialogSurface
      inline={false}
      onClose={onClose}
      render={
        <div
          ref={panel}
          aria-label={t('todo.quick_start_issue')}
          className="z-modal flex w-fit max-w-full items-center gap-3 rounded-xl border border-border bg-popover p-4 text-text-primary shadow-lg"
        />
      }
    >
      {children}
      <Button variant="ghost" size="sm" data-testid="issue-editor-load-close" onClick={onClose}>
        {t('common.close')}
      </Button>
    </DialogSurface>
  )
}
