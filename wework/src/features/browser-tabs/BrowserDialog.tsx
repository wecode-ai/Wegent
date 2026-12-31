import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { permissionDialogEvents } from './browserPermissionDiagnostics'

export function BrowserDialog({
  id,
  title,
  onClose,
  children,
}: {
  id: string
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  return createPortal(
    <div
      {...(import.meta.env.VITE_WEWORK_E2E === 'true' && id === 'browser-permissions-dialog'
        ? permissionDialogEvents
        : undefined)}
      data-embedded-browser-occlusion
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 p-4"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <DialogSurface
        onClose={onClose}
        render={
          <div
            aria-labelledby={id + '-title'}
            data-testid={id}
            className="max-h-full w-full max-w-md overflow-y-auto rounded-2xl border border-border bg-popover p-5 text-text-primary shadow-xl"
          />
        }
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 id={id + '-title'} className="min-w-0 truncate text-base font-semibold">
            {title}
          </h2>
          <Button
            variant="ghost"
            size="icon"
            data-testid={id + '-close'}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        </div>
        {children}
      </DialogSurface>
    </div>,
    document.body
  )
}
