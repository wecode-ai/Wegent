import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import type { LucideIcon } from 'lucide-react'
import type { ComponentProps } from 'react'

type ToolbarActionProps = Omit<
  ComponentProps<'button'>,
  'children' | 'className' | 'aria-label'
> & {
  icon: LucideIcon
  label: string
  showLabel?: boolean | 'responsive'
  tooltip?: string
  status?: string | null
}

export function StandInToolbarAction({
  icon: Icon,
  label,
  showLabel,
  tooltip = label,
  status,
  ...props
}: ToolbarActionProps) {
  return (
    <Tooltip
      label={tooltip}
      side="bottom"
      align="end"
      disabled={showLabel === true && tooltip === label}
    >
      <Button
        {...props}
        type="button"
        variant="ghost"
        size={showLabel || status ? 'sm' : 'icon'}
        className="max-w-full shrink-0 gap-1 px-2 aria-expanded:bg-muted max-md:min-w-11"
        aria-label={status ? `${label} (${status})` : label}
      >
        <Icon aria-hidden="true" />
        {showLabel === 'responsive' ? (
          <span className="max-md:hidden [@container(width<24rem)]:hidden">{label}</span>
        ) : (
          showLabel && label
        )}
        {status && <span className="whitespace-normal text-text-secondary">{status}</span>}
      </Button>
    </Tooltip>
  )
}
