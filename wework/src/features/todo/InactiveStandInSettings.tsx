import type { ComponentProps } from 'react'
import { useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { standInRoleName, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import { StandInPrimaryProfile } from './StandInPrimaryProfile'
import { StandInSettingsHeader, StandInSettingsError } from './StandInSettingsLayout'
import { StandInSettingsPage, type StandInSettingsHandle } from './StandInSettingsPage'
import { usePersonalStandIn } from './usePersonalStandIn'

type Props = Pick<
  ComponentProps<typeof StandInSettingsPage>,
  'api' | 'devices' | 'projects' | 'services' | 'userId'
> & {
  deviceId: string
  localDeviceId: string
  suspended: boolean
  onClose(): void
}

function requireInactiveSettings(settings: PersonalStandInSettings) {
  if (settings.lifecycle?.status !== 'stopped' && settings.lifecycle?.status !== 'stopping') {
    throw Object.assign(new Error('The Executor has not confirmed the stop'), {
      code: 'stand_in_stop_unconfirmed',
    })
  }
  return settings
}

export function InactiveStandInSettings({
  deviceId,
  localDeviceId,
  suspended,
  onClose,
  services,
  ...props
}: Props) {
  const { t } = useTranslation('common')
  const inactiveServices = useMemo<WorkbenchServices>(() => {
    const api = services.standInApi
    if (!api) return services
    return {
      ...services,
      standInApi: {
        ...api,
        async personalGet(...args) {
          return requireInactiveSettings(await api.personalGet(...args))
        },
        async personalSave(user, draft, ...args) {
          // The Executor also checks this draft's profile version before applying it.
          return api.personalSave(user, requireInactiveSettings(draft), ...args)
        },
      },
    }
  }, [services])
  const settings = usePersonalStandIn(inactiveServices, props.userId, deviceId)
  const deviceAliases = useMemo(
    () => getUnambiguousWorkbenchDeviceAliases(props.devices),
    [props.devices]
  )
  const settingsDevice = deviceAliases.get(deviceId) ?? deviceId
  const editor = useRef<StandInSettingsHandle>(null)
  const [selected, select] = useState<string>()
  const returnToList = () => select(undefined)
  const reloadList = () => {
    settings.reload()
    returnToList()
  }
  const close = () => {
    if (editor.current) editor.current.requestLeave(onClose)
    else onClose()
  }
  return createPortal(
    <div
      className={
        suspended
          ? 'hidden'
          : 'fixed inset-0 z-modal flex items-center justify-center bg-black/20 p-4'
      }
      inert={suspended}
    >
      <DialogSurface
        onClose={close}
        active={!selected}
        suspended={suspended}
        render={
          <section
            tabIndex={-1}
            aria-label={t('standIn.settings')}
            data-testid="stand-in-inactive-settings"
            className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-background shadow-lg"
          />
        }
      >
        {selected === '@primary' ? (
          settings.draft && (
            <StandInPrimaryProfile
              ref={editor}
              api={inactiveServices.standInApi}
              services={inactiveServices}
              devices={props.devices}
              projects={props.projects}
              localDeviceId={localDeviceId}
              settings={settings.draft}
              saving={settings.saving}
              loading={settings.loading}
              error={settings.error}
              onReload={settings.reload}
              deviceReadOnly
              suspended={suspended}
              onSelectDevice={settings.setDeviceId}
              onClose={returnToList}
              onSave={async (value, stayOpen, copyTeam) => {
                const saved = await settings.save(value, {
                  kind: 'update',
                  roleId: '@primary',
                  ...(copyTeam ? { copyTeam, copyTeamPrompt: true } : {}),
                })
                if (saved && !stayOpen) returnToList()
                return saved ?? undefined
              }}
            />
          )
        ) : selected ? (
          <StandInSettingsPage
            {...props}
            services={inactiveServices}
            ref={editor}
            key={selected}
            initialDeviceId={deviceId}
            initialProfileId={selected}
            suspended={suspended}
            onCancel={reloadList}
            onSaved={reloadList}
            onDeleted={reloadList}
          />
        ) : (
          <div className="space-y-3 px-5 pb-5">
            <StandInSettingsHeader
              title={t('standIn.settings')}
              disabled={false}
              close={{ testId: 'stand-in-inactive-settings-close', onClick: onClose }}
            />
            {settings.loading && <p role="status">{t('standIn.loading')}</p>}
            <StandInSettingsError
              error={settings.error}
              retry={{ testId: 'stand-in-inactive-settings-reload', onClick: settings.reload }}
            />
            {settings.saved && (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  className="min-h-11 md:min-h-8"
                  data-testid="stand-in-inactive-edit-primary"
                  onClick={() => select('@primary')}
                >
                  {t('standIn.personal.default_role')}
                </Button>
                {settings.saved.roles
                  .filter(role => {
                    const roleDevice = role.executionDeviceId
                    return (deviceAliases.get(roleDevice) ?? roleDevice) === settingsDevice
                  })
                  .map((role, index) => (
                    <Button
                      key={role.id}
                      variant="outline"
                      className="min-h-11 md:min-h-8"
                      data-testid={`stand-in-inactive-edit-role-${role.id}`}
                      onClick={() => select(role.id)}
                    >
                      {standInRoleName(role, index, t('standIn.personal.unnamed_assistant'))}
                    </Button>
                  ))}
              </div>
            )}
          </div>
        )}
      </DialogSurface>
    </div>,
    document.body
  )
}
