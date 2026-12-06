import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import { StandInIcon } from '@wegent/collaboration'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Plus, Settings, UserRound, X } from 'lucide-react'
import type { ProjectStandInAssistant } from './standInPopoverSettingsResource'

/** Lightweight project modal: toggle any account assistant for this project or open full management. */
export function StandInProjectSetup({
  assistants,
  devices,
  localDeviceId,
  loading,
  savingId,
  error,
  onReload,
  onToggle,
  onOpenSettings,
  onCreate,
  onClose,
}: {
  assistants: ProjectStandInAssistant[]
  devices: DeviceInfo[]
  localDeviceId: string
  loading: boolean
  savingId: string | null
  error: string | null
  onReload(): void
  onToggle(assistant: ProjectStandInAssistant, enabled: boolean): void
  onOpenSettings?(assistant: ProjectStandInAssistant): void
  onCreate(): void
  onClose(): void
}) {
  const { t } = useTranslation('common')
  const distinctDevices = new Set(assistants.map(item => item.deviceId).filter(Boolean))
  const showAllDevices =
    distinctDevices.size > 1 ||
    assistants.some(item => item.deviceId && localDeviceId && item.deviceId !== localDeviceId)

  const deviceLabel = (deviceId: string) => {
    if (!deviceId) return ''
    if (deviceId === localDeviceId) return t('standIn.personal.local')
    return findWorkbenchDevice(devices, deviceId)?.name || deviceId
  }

  let unnamedIndex = 0

  return (
    <div className="flex flex-col text-sm text-text-primary" data-testid="stand-in-project-setup">
      <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-base font-medium text-text-primary">
          {t('standIn.personal.project_title')}
        </h2>
        <IconButton
          type="button"
          density="compact"
          data-testid="stand-in-close"
          aria-label={t('standIn.close')}
          disabled={savingId !== null}
          onClick={onClose}
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </IconButton>
      </header>
      <div className="max-h-[60dvh] overflow-y-auto px-2 py-1">
        {loading && !assistants.length ? (
          <p role="status" className="px-3 py-6 text-text-secondary">
            {t('standIn.loading')}
          </p>
        ) : assistants.length > 0 ? (
          <ul className="divide-y divide-border/50">
            {assistants.map(assistant => {
              const roleNumber = !assistant.isPrimary && !assistant.name.trim() ? ++unnamedIndex : 0
              const label = assistant.isPrimary
                ? t('standIn.personal.default_role')
                : assistant.name.trim() ||
                  `${t('standIn.personal.unnamed_assistant')}${roleNumber > 1 ? ` ${roleNumber}` : ''}`
              const testIdSuffix =
                assistants.filter(item => item.id === assistant.id).length > 1
                  ? `${assistant.id}-${assistant.deviceId}`
                  : assistant.id
              const busy = savingId !== null
              const toggleDisabled =
                busy || !assistant.reachable || assistant.localProjectUnavailable
              const statusNote = assistant.stopped
                ? t('standIn.instance.stopped')
                : !assistant.reachable
                  ? t('standIn.workspace.details_device_offline')
                  : assistant.localProjectUnavailable
                    ? t('standIn.personal.local_project_only')
                    : ''
              const meta = [showAllDevices ? deviceLabel(assistant.deviceId) : '', statusNote]
                .filter(Boolean)
                .join(' · ')
              const key = `${assistant.deviceId}:${assistant.id}`
              return (
                <li
                  key={key}
                  data-testid={`stand-in-project-assistant-${testIdSuffix}`}
                  className="flex min-h-11 items-center gap-3 rounded-lg px-2 py-2"
                >
                  {assistant.isPrimary ? (
                    <UserRound
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0 text-text-secondary"
                    />
                  ) : (
                    <StandInIcon
                      enabled={assistant.enabledForProject}
                      className="h-4 w-4 shrink-0 text-text-secondary"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-text-primary">{label}</span>
                    {meta && <span className="block truncate text-xs text-text-muted">{meta}</span>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {onOpenSettings && (
                      <Tooltip label={t('standIn.personal.open_personal_settings')} side="top">
                        <IconButton
                          type="button"
                          density="compact"
                          data-testid={`stand-in-project-settings-${testIdSuffix}`}
                          aria-label={t('standIn.personal.open_personal_settings')}
                          disabled={busy}
                          onClick={() => onOpenSettings(assistant)}
                        >
                          <Settings aria-hidden="true" className="h-4 w-4" />
                        </IconButton>
                      </Tooltip>
                    )}
                    <Switch
                      data-testid={`stand-in-project-toggle-${testIdSuffix}`}
                      aria-label={label}
                      checked={assistant.enabledForProject}
                      disabled={toggleDisabled}
                      onCheckedChange={checked => onToggle(assistant, checked)}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        ) : error ? null : (
          <p role="status" className="px-3 py-6 text-text-secondary">
            {t('standIn.personal.no_project_stand_ins')}
          </p>
        )}
        {error && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 px-3 py-2 text-error"
          >
            <span className="min-w-0 flex-1 break-words text-xs">{error}</span>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="stand-in-reload"
              disabled={savingId !== null}
              onClick={onReload}
              className="min-h-8 shrink-0 px-2 text-xs underline"
            >
              {t('standIn.reload')}
            </ControlButton>
          </div>
        )}
      </div>
      <footer className="flex items-center justify-between border-t border-border px-2 py-2">
        <ControlButton
          variant="ghost"
          size="sm"
          type="button"
          data-testid="stand-in-project-create"
          disabled={savingId !== null}
          onClick={onCreate}
          className="inline-flex min-h-11 items-center gap-1.5 text-text-secondary hover:text-text-primary md:min-h-8"
        >
          <Plus aria-hidden="true" className="h-4 w-4" />
          {t('standIn.personal.create_title')}
        </ControlButton>
      </footer>
    </div>
  )
}
