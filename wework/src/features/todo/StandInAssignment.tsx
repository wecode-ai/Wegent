import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { usePortalTarget } from '@/components/topnav/workspaceTabPortalOwnership'
import { createPortal } from 'react-dom'
import { useMemo } from 'react'
import { standInRoleChoices } from './standInRoleChoices'
import type { StandInRole } from '@/api/personalStandIn'
import { useTranslation } from '@/hooks/useTranslation'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, Plus } from 'lucide-react'

/** Pick the destination here, but use its native composer and send path. */
export function StandInAssignment({
  roles,
  roleId,
  deviceId,
  chooseRole,
  onClose,
}: {
  roles: StandInRole[]
  roleId?: string
  deviceId?: string
  chooseRole(id?: string, device?: string): void
  onClose(): void
}) {
  const { t } = useTranslation('common')
  const unnamed = t('standIn.personal.unnamed_assistant')
  const { directory, choices } = useMemo(() => standInRoleChoices(roles, unnamed), [roles, unnamed])
  const options = [{ value: '@primary', label: t('standIn.personal.default_role') }, ...choices]
  const value = roleId ? JSON.stringify([roleId, deviceId]) : '@primary'
  return (
    <div
      className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-4 overflow-y-auto px-5 py-6"
      data-testid="stand-in-assignment"
    >
      <div className="mt-auto flex flex-wrap items-center gap-2">
        <span className="text-text-secondary">{t('standIn.assignment.recipient')}</span>
        <SelectField
          accessibleLabel={t('standIn.assignment.recipient')}
          testId="stand-in-assignment-recipient"
          options={options}
          value={value}
          className="max-w-64"
          onChange={key => {
            const role = directory.get(key)
            if (key === '@primary' || role) chooseRole(role?.id, role?.executionDeviceId)
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto"
          data-testid="stand-in-assignment-back"
          onClick={onClose}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          {t('standIn.assignment.back')}
        </Button>
      </div>
      <h2 className="heading-md">{t('standIn.assignment.heading')}</h2>
      <p className="text-sm text-text-secondary">{t('standIn.assignment.help')}</p>
    </div>
  )
}

export function StandInAssignmentAction({ onAssign }: { onAssign(): void }) {
  const { t } = useTranslation('common')
  const action = usePortalTarget('stand-in-sidebar-action', false)
  return action
    ? createPortal(
        <DesktopSidebarNavItem
          testId="stand-in-assign-work"
          label={t('standIn.assignment.title')}
          icon={Plus}
          onClick={onAssign}
        />,
        action
      )
    : null
}
