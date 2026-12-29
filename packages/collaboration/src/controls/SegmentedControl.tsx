import {
  SegmentedControlItem,
  SegmentedControl as UiSegmentedControl,
} from '@ui-sdk/react/segmented-control'
import type { ReactNode, Ref } from 'react'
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
  indicatorRef,
  loop,
  disabled,
  onChange,
  className,
}: {
  label: string
  value: T
  options: readonly SegmentOption<T>[]
  indicatorRef?: Ref<HTMLSpanElement>
  loop?: boolean
  disabled?: boolean
  onChange(value: T): void
  className?: string
}) {
  let selectedIndex = -1
  const items = options.map((option, index) => {
    if (option.value === value) selectedIndex = index
    return (
      <Tooltip key={option.value} label={option.title ?? ''} onlyWhenTruncated="not-full">
        <SegmentedControlItem
          value={option.value}
          disabled={option.disabled}
          data-testid={option.testId}
          className="flex min-h-11 min-w-11 items-center justify-center rounded-[9px] px-1 text-sm font-medium text-text-secondary outline-none transition-colors hover:bg-text-primary/5 hover:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 data-[checked]:text-text-primary data-[checked]:hover:bg-transparent data-[disabled]:opacity-40 motion-reduce:transition-none md:min-h-8"
        >
          <span className="truncate">{option.label}</span>
        </SegmentedControlItem>
      </Tooltip>
    )
  })
  return (
    <UiSegmentedControl
      aria-label={label}
      value={value}
      loop={loop}
      disabled={disabled}
      onValueChange={next => {
        if (next !== null) onChange(next)
      }}
      className={cn(
        'relative isolate grid w-full shrink-0 auto-cols-fr grid-flow-col gap-0 rounded-xl border-0 bg-text-primary/5 p-[3px] md:w-[300px] dark:bg-black/20',
        className
      )}
    >
      {selectedIndex >= 0 && (
        <span aria-hidden className="pointer-events-none absolute inset-[3px] -z-10">
          <span
            ref={indicatorRef}
            className="block h-full rounded-[9px] bg-background shadow-sm ring-1 ring-black/[0.08] transition-[transform,translate] duration-300 ease-[cubic-bezier(0.32,0,0.2,1)] motion-reduce:transition-none dark:bg-white/[0.14] dark:ring-white/10"
            style={{
              width: `${100 / options.length}%`,
              transform: `translateX(${selectedIndex * 100}%)`,
            }}
          />
        </span>
      )}
      {items}
    </UiSegmentedControl>
  )
}
