import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { tracePermissionDialog } from './browserPermissionDiagnostics'

export function BrowserChoice<T extends string>({
  value,
  options,
  label,
  testId,
  disabled,
  onChange,
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  label: string
  testId: string
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <SelectRoot
      value={value}
      disabled={disabled}
      onOpenChange={
        import.meta.env.VITE_WEWORK_E2E === 'true' && testId.startsWith('browser-rule-')
          ? (open, details) =>
              tracePermissionDialog('choice-request', { open, reason: details.reason })
          : undefined
      }
      onValueChange={v => {
        const selected = options.find(option => option.value === v)
        if (selected) onChange(selected.value)
      }}
    >
      <SelectTrigger aria-label={label} data-testid={testId} className="min-w-28" />
      <SelectContent>
        {options.map(option => (
          <SelectItem
            key={option.value}
            data-testid={testId + '-' + option.value}
            value={option.value}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectRoot>
  )
}
