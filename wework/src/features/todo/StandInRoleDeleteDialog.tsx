import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import type { usePersonalStandIn } from './usePersonalStandIn'

export function StandInRoleDeleteDialog({
  open = true,
  role,
  name,
  saved,
  saving,
  error,
  save,
  onClose,
  onDeleted,
}: Pick<ReturnType<typeof usePersonalStandIn>, 'saving' | 'error' | 'save'> & {
  open?: boolean
  role: StandInRole
  name?: string
  saved: PersonalStandInSettings
  onClose(): void
  onDeleted(): void
}) {
  const { t } = useTranslation('common')
  return (
    <ConfirmDialog
      open={open}
      destructive
      pending={saving}
      title={t('standIn.personal.delete_role')}
      description={
        <>
          {t(
            saved.cloudDefinitionRevision
              ? 'standIn.account.delete_role_help'
              : 'standIn.personal.delete_role_help',
            { name: name ?? (role.name || t('standIn.personal.unnamed_assistant')) }
          )}
          {error && (
            <span role="alert" className="mt-2 block text-error">
              {error}
            </span>
          )}
        </>
      }
      cancelLabel={t('standIn.cancel')}
      confirmLabel={t('standIn.personal.confirm_delete_role')}
      cancelTestId="stand-in-role-delete-cancel"
      confirmTestId="stand-in-role-delete-confirm"
      onClose={onClose}
      onConfirm={async () => {
        const result = await save(
          { ...saved, roles: saved.roles.filter(row => row.id !== role.id) },
          { kind: 'delete', roleId: role.id }
        )
        if (result) onDeleted()
      }}
    />
  )
}
