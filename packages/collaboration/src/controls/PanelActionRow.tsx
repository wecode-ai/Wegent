import { forwardRef } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Button, type ButtonProps } from '../markdown/Button'
import { panelActionRowLayout } from './recipes'

export type PanelActionRowProps = Omit<ButtonProps, 'variant' | 'size' | 'asChild' | 'type'>

/** A single action aligned with the content of a padded panel. */
export const PanelActionRow = forwardRef<HTMLButtonElement, PanelActionRowProps>(
  function PanelActionRow({ className, ...props }, ref) {
    return (
      <Button
        {...props}
        ref={ref}
        type="button"
        variant="unstyled"
        className={cn(
          'flex h-9 min-w-0 items-center gap-3 rounded-md text-left text-sm text-text-primary hover:bg-hover keyboard:focus-visible:ring-inset',
          className,
          panelActionRowLayout
        )}
      />
    )
  }
)
