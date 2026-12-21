import { standInRoleName, type StandInRole } from '@/api/personalStandIn'
import { Button } from '@/components/ui/button'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { useId, useState } from 'react'
import { StandInRoleDeleteDialog } from './StandInRoleDeleteDialog'
import { StandInSettingsError } from './StandInSettingsLayout'
import { usePersonalStandIn } from './usePersonalStandIn'

export function StoppedStandInRoles({
  services,
  userId,
  deviceId,
  active,
}: {
  services: WorkbenchServices
  userId: number
  deviceId: string
  active: boolean
}) {
  const { t } = useTranslation('common')
  const listId = useId()
  const [deleteTarget, setDeleteTarget] = useState<{
    role: Pick<StandInRole, 'id' | 'name'>
    name: string
  }>()
  const { saved, loading, saving, error, save, reload } = usePersonalStandIn(
    services,
    userId,
    deviceId,
    undefined,
    { active }
  )
  const roles = saved?.roles
    .filter(role => role.executionDeviceId === deviceId)
    .map((role, index) => ({
      role,
      name: standInRoleName(role, index, t('standIn.personal.unnamed_assistant')),
    }))
  const close = () => setDeleteTarget(undefined)
  return (
    <>
      {loading && <p role="status">{t('standIn.loading')}</p>}
      {!deleteTarget && (
        <StandInSettingsError
          error={error}
          retry={{ testId: 'stand-in-stopped-roles-reload', onClick: reload }}
        />
      )}
      {!!roles?.length && (
        <ul className="max-w-lg divide-y divide-border">
          {roles.map(({ role, name }) => (
            <li key={role.id} className="flex min-h-11 items-center justify-between gap-3">
              <span id={`${listId}-${role.id}`} className="min-w-0 break-words">
                {name}
              </span>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 shrink-0 md:min-h-8"
                aria-haspopup="dialog"
                aria-describedby={`${listId}-${role.id}`}
                disabled={loading || saving}
                data-testid={`stand-in-stopped-delete-${role.id}`}
                onClick={() => setDeleteTarget({ role: { id: role.id, name: role.name }, name })}
              >
                {t('standIn.personal.delete_role')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {active && deleteTarget && saved && (
        <StandInRoleDeleteDialog
          {...deleteTarget}
          saved={saved}
          saving={saving || loading}
          error={error}
          save={save}
          onClose={close}
          onDeleted={close}
        />
      )}
    </>
  )
}
