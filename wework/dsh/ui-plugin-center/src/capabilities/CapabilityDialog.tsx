import type { ReactNode } from 'react'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

export const fieldClass =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-base text-text-primary outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50'

export function CapabilityDialog({
  title,
  id,
  busy,
  onClose,
  children,
}: {
  title: string
  id: string
  busy: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('capabilities')
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 px-4">
      <DialogSurface
        onClose={() => {
          if (!busy) onClose()
        }}
        render={
          <section
            role="dialog"
            data-testid={id}
            aria-labelledby={id + '-title'}
            className="m-auto max-h-[85vh] w-full max-w-[640px] overflow-y-auto rounded-xl border border-border bg-popover p-6 text-text-primary"
          />
        }
      >
        <header className="mb-5 flex items-center justify-between gap-4">
          <h2 id={`${id}-title`} className="heading-small">
            {title}
          </h2>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid={`${id}-close`}
            aria-label={t('close')}
            onClick={onClose}
          >
            <X />
          </Button>
        </header>
        {children}
      </DialogSurface>
    </div>
  )
}
