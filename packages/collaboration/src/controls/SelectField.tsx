import { useState, type ReactNode } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import type { ControlDensity, SelectionTriggerAppearance } from './recipes'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from './SelectParts'
import { Tooltip } from './Tooltip'

export interface SelectFieldOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
  description?: string
  disabled?: boolean
  testId?: string
}

export interface SelectFieldProps<T extends string> {
  value: T
  options: readonly SelectFieldOption<T>[]
  onChange(value: T): void
  testId: string
  menuTestId?: string
  accessibleLabel: string
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  className?: string
  density?: ControlDensity
  appearance?: SelectionTriggerAppearance
  hideChevron?: boolean
  tooltip?: string
  triggerContent?: ReactNode
  footer?: ReactNode
}

export function SelectField<T extends string>({
  value,
  options,
  onChange,
  testId,
  menuTestId,
  accessibleLabel,
  placeholder,
  disabled,
  invalid,
  className,
  density,
  appearance,
  hideChevron,
  tooltip,
  triggerContent,
  footer,
}: SelectFieldProps<T>) {
  const [open, setOpen] = useState(false)
  const trigger = (
    <SelectTrigger
      density={density}
      appearance={appearance}
      hideChevron={hideChevron}
      data-testid={testId}
      data-value={value}
      aria-label={accessibleLabel}
      aria-invalid={invalid || undefined}
      className={cn(invalid && 'border-destructive', className)}
    >
      {triggerContent ?? (value ? undefined : placeholder)}
    </SelectTrigger>
  )
  return (
    <SelectRoot
      value={value}
      items={[...options]}
      disabled={disabled}
      onOpenChange={setOpen}
      onValueChange={next => {
        if (next !== null) onChange(next)
      }}
    >
      {tooltip && !disabled ? (
        <Tooltip label={tooltip} disabled={open} side="bottom">
          {trigger}
        </Tooltip>
      ) : (
        trigger
      )}
      <SelectContent data-testid={menuTestId ?? testId + '-menu'} data-embedded-browser-occlusion>
        {options.map(option => (
          <SelectItem
            key={option.value}
            value={option.value}
            label={option.label}
            disabled={option.disabled}
            data-testid={option.testId ?? `${testId}-option-${option.value}`}
          >
            <span className="flex min-w-0 items-center gap-2">
              {option.icon}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{option.label}</span>
                {option.description && (
                  <span className="block truncate text-xs text-text-secondary">
                    {option.description}
                  </span>
                )}
              </span>
            </span>
          </SelectItem>
        ))}
        {footer && <div className="mt-1 border-t border-border pt-1">{footer}</div>}
      </SelectContent>
    </SelectRoot>
  )
}
