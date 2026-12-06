import { StandInCloudConnectionPrompt } from './StandInCloudConnectionPrompt'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { BetaBadge } from '@/components/common/BetaBadge'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import type { DeviceInfo } from '@/types/api'
import type { CollaborationProject } from '@wegent/collaboration'
import { StandInIcon } from '@wegent/collaboration'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createPortal } from 'react-dom'
import {
  applyProjectToggleToSettings,
  canonicalizeProjectStandInDevice,
  createStandInPopoverSettingsResource,
  type ProjectStandInAssistant,
} from './standInPopoverSettingsResource'
import { StandInProjectSetup } from './StandInProjectSetup'

/** Project header entry to view and toggle personally owned assistants for this project. */
export function StandInPopover({
  project,
  devices = [],
  services,
  initialDeviceId,
  userId,
  onOpenPersonalSettings,
  onCreateAssistant,
}: {
  project: CollaborationProject
  devices?: DeviceInfo[]
  services?: WorkbenchServices
  initialDeviceId?: string
  userId?: number
  onOpenPersonalSettings?(roleId: string, deviceId: string): void
  onCreateAssistant?(): void
}) {
  const { t } = useTranslation('common')
  const cloud = useOptionalCloudConnection()
  const connected = cloud.isConnected && !!cloud.user
  const [open, setOpen] = useState(false)
  const [pendingToggle, setPendingToggle] = useState<{ key: string; enabled: boolean } | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLElement>(null)

  const projectRef = useMemo(
    () => ({
      id: project.id,
      store: project.project_store === 'local' ? ('local' as const) : ('cloud' as const),
    }),
    [project.id, project.project_store]
  )

  const settingsResource = useMemo(
    () =>
      services?.standInApi && userId != null
        ? createStandInPopoverSettingsResource({
            services,
            userId,
            projectRef,
            devices,
            deviceId: initialDeviceId,
          })
        : null,
    [services, userId, projectRef, devices, initialDeviceId]
  )

  const settingsSnapshot = useSyncExternalStore(
    connected && settingsResource ? settingsResource.subscribe : subscribeIdleResource,
    settingsResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )

  if (!services?.standInApi || userId == null) return null

  const snapshot = settingsSnapshot.data
  const savingId = pendingToggle?.key ?? null
  const assistants = (snapshot?.assistants ?? []).map(item =>
    pendingToggle && `${item.deviceId}:${item.id}` === pendingToggle.key
      ? { ...item, enabledForProject: pendingToggle.enabled }
      : item
  )
  const enabled = assistants.some(item => item.enabledForProject)
  const loading = settingsSnapshot.status === 'idle' || settingsSnapshot.status === 'loading'
  const rawLoadError =
    settingsSnapshot.status === 'error' ? settingsSnapshot.error : snapshot?.loadError
  const loadError = rawLoadError
    ? getStandInErrorMessage(rawLoadError, 'load_settings_failed')
    : null

  const requestClose = () => {
    if (savingId !== null) return
    setSaveError(null)
    setOpen(false)
  }

  const handleToggle = async (assistant: ProjectStandInAssistant, nextEnabled: boolean) => {
    if (!services.standInApi || savingId !== null) return
    const key = `${assistant.deviceId}:${assistant.id}`
    setPendingToggle({ key, enabled: nextEnabled })
    setSaveError(null)
    try {
      const latest = await services.standInApi.personalGet(userId, assistant.deviceId, {
        deviceSettingsOnly: true,
      })
      const reportedDevice =
        canonicalizeProjectStandInDevice(
          latest.executionDeviceId,
          snapshot?.localDeviceId ?? '',
          devices
        ) ?? latest.executionDeviceId
      if (latest.userId !== userId || reportedDevice !== assistant.deviceId) {
        throw Object.assign(new Error('Assistant device mismatch'), { code: 'permission_denied' })
      }
      const nextSettings = applyProjectToggleToSettings(latest, assistant, projectRef, nextEnabled)
      await services.standInApi.personalSave(userId, nextSettings, assistant.deviceId)
    } catch (cause) {
      reportStandInError('save_settings', cause, assistant.deviceId)
      setSaveError(getStandInErrorMessage(cause, 'save_settings_failed'))
    } finally {
      setPendingToggle(null)
    }
  }

  const handleCreate = () => {
    setSaveError(null)
    setOpen(false)
    if (onCreateAssistant) onCreateAssistant()
    else navigateTo('/stand-in?view=create')
  }

  const editor = !connected ? (
    <StandInCloudConnectionPrompt onConnect={() => navigateTo('/settings/connections')} />
  ) : (
    <StandInProjectSetup
      assistants={assistants}
      devices={devices}
      localDeviceId={snapshot?.localDeviceId ?? ''}
      loading={loading}
      savingId={savingId}
      error={saveError ?? loadError}
      onReload={() => {
        setSaveError(null)
        void settingsResource?.reload()
      }}
      onToggle={(assistant, checked) => {
        void handleToggle(assistant, checked)
      }}
      onOpenSettings={
        onOpenPersonalSettings
          ? assistant => {
              setSaveError(null)
              setOpen(false)
              onOpenPersonalSettings(assistant.id, assistant.deviceId)
            }
          : undefined
      }
      onCreate={handleCreate}
      onClose={requestClose}
    />
  )

  return (
    <>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="stand-in-open"
        aria-label={t('standIn.title')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setSaveError(null)
          setOpen(true)
          void settingsResource?.reload()
        }}
        title={t(enabled ? 'standIn.enabled' : 'standIn.title')}
        className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-3 text-sm text-text-secondary hover:bg-muted"
      >
        <StandInIcon enabled={enabled} className="size-5 shrink-0 -translate-y-0.5" />
        <span>{t('standIn.title')}</span>
        <BetaBadge testId="stand-in-project-beta" />
        {enabled && (
          <span
            data-testid="stand-in-enabled"
            className="h-1.5 w-1.5 rounded-full bg-text-primary"
          />
        )}
      </ControlButton>
      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-modal flex items-center justify-center bg-black/20 p-4"
            onMouseDown={event => {
              if (event.target === event.currentTarget) requestClose()
            }}
          >
            <DialogSurface
              onClose={requestClose}
              active={open}
              render={
                <section
                  ref={dialogRef}
                  tabIndex={-1}
                  aria-label={t('standIn.title')}
                  data-testid="stand-in-dialog"
                  className="max-h-[90dvh] w-full max-w-sm overflow-hidden rounded-2xl border border-border bg-background shadow-lg"
                />
              }
            >
              {editor}
            </DialogSurface>
          </div>,
          document.body
        )}
    </>
  )
}
