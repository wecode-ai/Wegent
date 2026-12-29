import { Button } from '@wegent/collaboration/markdown/Button'
import { Plus } from 'lucide-react'
import type { ReactNode } from 'react'

export function StandInDirectoryHeading({
  children,
  actions,
}: {
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <div className="sidebar-section-heading gap-1 pr-0.5 text-text-secondary max-md:h-11">
      <h3 className="min-w-0 flex-1 truncate">{children}</h3>
      {actions}
    </div>
  )
}

export function StandInDirectoryCreate({
  createLabel,
  createTestId,
  onCreate,
}: {
  createLabel: string
  createTestId: string
  onCreate(trigger: HTMLElement): void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 shrink-0 max-md:size-11"
      aria-label={createLabel}
      tooltip={createLabel}
      data-testid={createTestId}
      onClick={event => onCreate(event.currentTarget)}
    >
      <Plus className="size-4" aria-hidden="true" />
    </Button>
  )
}
