import { useState } from 'react'
import type { InitiativeMode, InitiativePolicy } from '@wegent/collaboration/automation'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useTranslation } from '@/hooks/useTranslation'

const modes: InitiativeMode[] = ['reactive', 'suggest', 'autonomous']

export function InitiativeSettings({
  scope,
  value,
  disabled,
  onChange,
}: {
  scope: 'project' | 'assistant'
  value: InitiativePolicy
  disabled?: boolean
  onChange(value: InitiativePolicy): void
}) {
  const { t } = useTranslation('initiative')
  const id = `${scope}-initiative`
  const automatic = value.mode === 'autonomous'
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className={scope === 'project' ? 'sr-only' : 'mb-2 font-medium'}>{t('mode')}</legend>
      <SegmentedControl
        label={t('mode')}
        className="md:w-full"
        disabled={disabled}
        value={value.mode}
        options={modes.map(mode => ({
          value: mode,
          label: t(mode),
          testId: `${id}-mode-${mode}`,
        }))}
        onChange={mode => onChange({ ...value, mode })}
      />
      <p className="text-xs text-text-secondary">{t(`${scope}.${value.mode}`)}</p>
      {value.mode !== 'reactive' && (
        <>
          <NumberSetting
            label={t('interval')}
            testId={`${id}-interval`}
            value={value.reviewIntervalMinutes}
            max={4294967295}
            onChange={reviewIntervalMinutes => onChange({ ...value, reviewIntervalMinutes })}
          />
          {automatic && (
            <NumberSetting
              label={t('limit')}
              testId={`${id}-limit`}
              value={value.maxConcurrentWork}
              max={65535}
              onChange={maxConcurrentWork => onChange({ ...value, maxConcurrentWork })}
            />
          )}
          {scope === 'project' && (
            <label className="flex items-center justify-between gap-3">
              {t('existing')}
              <Switch
                data-testid={`${id}-existing`}
                checked={value.includeExistingIssues}
                disabled={disabled}
                onCheckedChange={includeExistingIssues =>
                  onChange({ ...value, includeExistingIssues })
                }
              />
            </label>
          )}
          {scope === 'project' && automatic && (
            <label className="flex items-center justify-between gap-3">
              {t('create')}
              <Switch
                data-testid={`${id}-create`}
                checked={value.allowCreateIssue}
                disabled={disabled}
                onCheckedChange={allowCreateIssue => onChange({ ...value, allowCreateIssue })}
              />
            </label>
          )}
        </>
      )}
    </fieldset>
  )
}

function NumberSetting({
  label,
  testId,
  value,
  max,
  onChange,
}: {
  label: string
  testId: string
  value: number
  max: number
  onChange(value: number): void
}) {
  const [invalid, setInvalid] = useState<string>()
  const { t } = useTranslation('initiative')
  return (
    <label className="flex flex-wrap items-center justify-between gap-2">
      {label}
      <TextField
        data-testid={testId}
        className="min-h-11 w-28 md:min-h-8"
        type="number"
        min={1}
        max={max}
        value={invalid ?? value}
        aria-invalid={invalid !== undefined}
        onChange={event => {
          const input = event.currentTarget
          const valid = input.validity.valid && Number.isInteger(input.valueAsNumber)
          setInvalid(valid ? undefined : input.value)
          if (valid) onChange(input.valueAsNumber)
        }}
        onBlur={() => setInvalid(undefined)}
      />
      {invalid !== undefined && (
        <span role="alert" className="w-full text-xs text-error">
          {t('range', { max, value })}
        </span>
      )}
    </label>
  )
}
