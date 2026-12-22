import {
  SegmentedControlItem,
  SegmentedControl as UiSegmentedControl,
} from '@ui-sdk/react/segmented-control'
import type { ReactNode } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Tooltip } from './Tooltip'

export interface SegmentOption<T extends string> {
  value: T
  label: ReactNode
  testId: string
  title?: string
  disabled?: boolean
}

export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
  className,
  appearance = 'default',
}: {
  label: string
  value: T
  options: readonly SegmentOption<T>[]
  disabled?: boolean
  onChange(value: T): void
  className?: string
  appearance?: 'default' | 'sliding'
}) {
  const sliding = appearance === 'sliding'
  const selectedIndex = sliding ? options.findIndex(option => option.value === value) : -1
  const itemClassName = cn(
    'flex min-h-11 min-w-11 flex-1 items-center justify-center text-sm font-medium text-text-secondary outline-none hover:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 data-[checked]:text-text-primary data-[disabled]:opacity-40 md:min-h-8',
    sliding
      ? 'rounded-[9px] px-1 transition-colors hover:bg-text-primary/5 data-[checked]:hover:bg-transparent motion-reduce:transition-none'
      : 'rounded-md px-2 data-[checked]:bg-background data-[checked]:shadow-sm'
  )
  return (
    <UiSegmentedControl
      aria-label={label}
      value={value}
      disabled={disabled}
      onValueChange={next => {
        if (next !== null) onChange(next)
      }}
      className={cn(
        'flex w-full shrink-0 md:w-[300px]',
        sliding
          ? 'relative isolate gap-0 rounded-xl border-0 bg-text-primary/5 p-[3px] dark:bg-black/20'
          : 'gap-0.5 rounded-lg border border-border bg-muted p-0.5',
        className
      )}
    >
      {selectedIndex >= 0 && (
        <span aria-hidden className="pointer-events-none absolute inset-[3px] -z-10">
          <span
            className="block h-full rounded-[9px] bg-background shadow-sm ring-1 ring-black/[0.08] transition-transform duration-300 ease-[cubic-bezier(0.32,0,0.2,1)] motion-reduce:transition-none dark:bg-white/[0.14] dark:ring-white/10"
            style={{
              width: `${100 / options.length}%`,
              transform: `translateX(${selectedIndex * 100}%)`,
            }}
          />
        </span>
      )}
      {options.map(option => (
        <Tooltip key={option.value} label={option.title ?? ''} onlyWhenTruncated="not-full">
          <SegmentedControlItem
            value={option.value}
            disabled={option.disabled}
            data-testid={option.testId}
            className={itemClassName}
          >
            <span className="truncate">{option.label}</span>
          </SegmentedControlItem>
        </Tooltip>
      ))}
    </UiSegmentedControl>
  )
}
