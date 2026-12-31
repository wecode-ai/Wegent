import type { StandInExecutorApi } from '@/api/standIn'
import { StandInCreateTeam } from './StandInCreateTeam'
import type { Ref } from 'react'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { standInRoleName, type StandInRole } from '@/api/personalStandIn'
import { useTranslation } from '@/hooks/useTranslation'

export function StandInRoleNameField({
  saving,
  role,
  roleNameError,
  roleNameInput,
  creating,
  index,
  onChange,
  teamApi,
  userId,
}: {
  saving: boolean
  role: StandInRole
  roleNameError: boolean
  roleNameInput: Ref<HTMLInputElement>
  creating: boolean
  index: number
  onChange(value: StandInRole): void
  teamApi?: StandInExecutorApi
  userId: number
}) {
  const { t } = useTranslation('common')
  return (
    <>
      {teamApi && role.executionDeviceId && (
        <StandInCreateTeam
          api={teamApi}
          userId={userId}
          deviceId={role.executionDeviceId}
          teamRef={role.teamRef}
          disabled={saving}
          onSelect={team =>
            onChange({
              ...role,
              teamRef: team?.id ?? null,
              prompt: team ? '' : role.prompt,
              name: role.name.trim() || team?.name || '',
            })
          }
        />
      )}
      <label className="grid gap-2">
        <span className="text-text-secondary">{t('standIn.personal.role_name')}</span>
        <ControlInput
          ref={roleNameInput}
          autoFocus={creating}
          data-testid="stand-in-role-name"
          value={role.name}
          disabled={saving}
          aria-invalid={roleNameError}
          aria-describedby={roleNameError ? 'stand-in-role-name-error' : undefined}
          onChange={event => {
            onChange({ ...role, name: event.target.value })
          }}
          className="min-h-11 placeholder:text-text-secondary md:min-h-9"
          placeholder={
            creating
              ? t('standIn.personal.role_name_placeholder')
              : standInRoleName(role, index, t('standIn.personal.unnamed_assistant'))
          }
        />
        {roleNameError && (
          <span id="stand-in-role-name-error" role="alert" className="text-xs text-error">
            {t('standIn.personal.role_name_required')}
          </span>
        )}
      </label>
    </>
  )
}
