import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import type { LucideIcon } from 'lucide-react'
import type { ComponentProps } from 'react'
import { RefreshButton } from '@/components/common/RefreshButton'
import { useTranslation } from '@/hooks/useTranslation'

type Props = Omit<ComponentProps<typeof RefreshButton>, 'className' | 'label'> & {
  bulk?: {
    testId: string
    label: string
    hint?: string
    icon: LucideIcon
    disabled: boolean
    onClick: () => void
  }
}

export function NotificationActions({ bulk, ...refresh }: Props) {
  const { t } = useTranslation('common')
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      {bulk && (
        <>
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid={bulk.testId}
            aria-label={bulk.label}
            tooltip={bulk.hint ? `${bulk.label} · ${bulk.hint}` : bulk.label}
            disabled={bulk.disabled}
            onClick={bulk.onClick}
            className="min-w-11 gap-1.5 border-text-primary/20 px-2 hover:border-text-primary/35 md:min-w-8 [@container(width<280px)]:px-0"
          >
            <bulk.icon aria-hidden="true" className="[@container(280px<=width<320px)]:hidden" />
            <span className="[@container(width<280px)]:sr-only">{bulk.label}</span>
          </ControlButton>
          <span aria-hidden="true" className="h-4 w-px bg-text-primary/20" />
        </>
      )}
      <RefreshButton
        {...refresh}
        label={t('notifications.refresh')}
        className="flex size-11 items-center justify-center rounded-lg text-text-primary hover:bg-muted md:size-8"
      />
    </div>
  )
}
