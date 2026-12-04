import type { StandInRole } from '@/api/personalStandIn'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { useTranslation } from '@/hooks/useTranslation'

export function StandInRoutineIssueDelegationSettings({
  sourceId,
  roles,
  value = [],
  disabled,
  onChange,
}: {
  sourceId: string
  roles: StandInRole[]
  value?: string[]
  disabled: boolean
  onChange(value: string[]): void
}) {
  const { t } = useTranslation('common')
  const grantLimit = 64
  const atLimit = value.length >= grantLimit
  const available = roles.filter(
    role => role.id !== sourceId && (role.enabled || value.includes(role.id))
  )
  return (
    <fieldset className="space-y-2" disabled={disabled} data-testid="stand-in-routine-delegation">
      <legend className="text-sm font-medium">{t('standIn.workspace.routine_delegation')}</legend>
      <p className="text-xs text-text-secondary">
        {t('standIn.workspace.routine_delegation_help')}
      </p>
      {atLimit && (
        <p className="text-xs text-text-secondary">
          {t('standIn.workspace.routine_delegation_limit', { count: grantLimit })}
        </p>
      )}
      {available.map(role => (
        <label
          key={role.id}
          className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted md:min-h-8"
        >
          <Checkbox
            data-testid={`stand-in-routine-delegate-${role.id}`}
            checked={value.includes(role.id)}
            disabled={disabled || (atLimit && !value.includes(role.id))}
            onCheckedChange={checked =>
              onChange(
                checked === true
                  ? atLimit
                    ? value
                    : [...new Set([...value, role.id])]
                  : value.filter(id => id !== role.id)
              )
            }
          />
          <span className="truncate">{role.name || t('standIn.personal.unnamed_assistant')}</span>
        </label>
      ))}
      {!available.length && (
        <p className="text-xs text-text-muted">{t('standIn.workspace.routine_delegation_empty')}</p>
      )}
    </fieldset>
  )
}
