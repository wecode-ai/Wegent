import { formatOperationError } from '@/lib/operation-error'
import { AddDevicePanel } from '@/components/devices/AddDevicePanel'
import { deviceOnboardingScope } from '@/components/devices/useDeviceOnboarding'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotAvailable } from '@/features/dsh-runtime/useDshSlotAvailable'
import { useTranslation } from '@/hooks/useTranslation'
import {
  canUseForProjectCreation,
  canUseForRemoteProjectCreation,
  isCloudDevice,
  isRemoteDevice,
  WEWORK_MIN_EXECUTOR_VERSION,
} from '@/lib/device-capabilities'
import { openNativeProjectDirectoryPickers } from '@/lib/native-directory-picker'
import { cn } from '@/lib/utils'
import type { CloneGitRepositoryInput, DeviceInfo } from '@/types/api'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { DialogLaunch, DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import {
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronLeft, FolderOpen, FolderPlus, GitBranch, Globe2, X } from 'lucide-react'
import {
  Activity,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { basename } from './device-folder-path'
import { DeviceFolderPicker } from './DeviceFolderPicker'
import { LocalProjectCreateDialog } from './LocalProjectCreateDialog'
import { ProjectLocationDialog } from './ProjectLocationDialog'
import { StandaloneGitProjectForm } from './StandaloneGitProjectForm'
import {
  type ProjectLocation,
  getRemoteDeviceLabel,
  getRemoteDeviceOptionLabel,
  getStandaloneDeviceOptions,
  getUsableStandaloneDevices,
  isLocalDevice,
  isRemoteProjectDevice,
} from './standaloneProjectDevices'
import { useStandaloneProjectDeviceSelection } from './useStandaloneProjectDeviceSelection'

export { StandaloneBlankProjectDialog } from './StandaloneBlankProjectDialog'

export type StandaloneWorkspaceDialogMode = 'create' | ProjectLocation
export type StandaloneRemoteDialogIntent = 'project' | 'cloud-work' | 'add-device'
export type RemoteProjectSource = 'existing' | 'blank' | 'git'

type FolderDialogProps = Parameters<typeof StandaloneFolderProjectDialogContent>[0]
type ProjectDialogProps = Omit<FolderDialogProps, 'mode' | 'onBack' | 'suspended'> & {
  mode: StandaloneWorkspaceDialogMode
}

export function StandaloneFolderProjectDialog({ mode, ...props }: ProjectDialogProps) {
  const connection = useOptionalCloudConnection()
  if (!props.open) return null
  const scope = deviceOnboardingScope(connection)
  return mode === 'create' ? (
    <ProjectCreateWizard key={scope} {...props} />
  ) : (
    <StandaloneFolderProjectDialogContent key={scope} mode={mode} {...props} />
  )
}

function ProjectCreateWizard(props: Omit<ProjectDialogProps, 'mode'>) {
  const [step, setStep] = useState<'location' | 'cloud' | 'returning' | 'local'>('location')
  return (
    <DialogLaunch>
      {(step === 'location' || step === 'returning') && (
        <ProjectLocationDialog
          returning={step === 'returning'}
          onLocal={() => setStep('local')}
          onCloud={() => setStep('cloud')}
          onClose={props.onClose}
        />
      )}
      {(step === 'cloud' || step === 'returning') && (
        <StandaloneFolderProjectDialogContent
          {...props}
          mode="remote"
          suspended={step === 'returning'}
          onBack={() => setStep('returning')}
        />
      )}
      {step === 'local' && <StandaloneFolderProjectDialogContent {...props} mode="existing" />}
    </DialogLaunch>
  )
}

function StandaloneFolderProjectDialogContent({
  open,
  mode,
  onBack,
  suspended,
  remoteIntent = 'project',
  fixedDeviceId,
  chooseProjectSource = false,
  layer = 'modal',
  devices,
  preferredDeviceId,
  onClose,
  onGetDeviceHomeDirectory,
  onListDeviceDirectories,
  onCreateDeviceDirectory,
  onCloneGitRepository,
  onOpenStandaloneWorkspace,
  onRefreshDevices,
  preferNativeLocalPicker = true,
}: {
  open: boolean
  mode: ProjectLocation
  onBack?: () => void
  suspended?: boolean
  remoteIntent?: StandaloneRemoteDialogIntent
  fixedDeviceId?: string
  chooseProjectSource?: boolean
  layer?: 'modal' | 'system-popover'
  preferNativeLocalPicker?: boolean
  devices: DeviceInfo[]
  preferredDeviceId?: string | null
  onClose: () => void
  onGetDeviceHomeDirectory: (deviceId: string) => Promise<string>
  onListDeviceDirectories: (deviceId: string, path: string) => Promise<string[]>
  onCreateDeviceDirectory: (deviceId: string, path: string) => Promise<void>
  onCloneGitRepository?: (deviceId: string, input: CloneGitRepositoryInput) => Promise<void>
  onOpenStandaloneWorkspace?: (
    deviceId: string,
    workspacePath: string,
    label?: string,
    projectRoots?: string[]
  ) => Promise<void> | void
  onRefreshDevices?: () => Promise<void>
}) {
  const { t } = useTranslation('common')
  const workspaceMenuExtensionsAvailable = useDshSlotAvailable(
    WEWORK_DSH_SLOTS.workspaceMenuSection
  )
  const cloudConnection = useOptionalCloudConnection()
  const deviceSelectId = useId()
  const [pendingDevice, setPendingDevice] = useState<{
    device: DeviceInfo
    catalog: DeviceInfo[]
  } | null>(null)
  const [onboardingBusy, setOnboardingBusy] = useState(false)
  const [cloudDeviceCreating, setCloudDeviceCreating] = useState(false)
  const [addingProjectDevice, setAddingProjectDevice] = useState(false)
  const [onboardingPending, setOnboardingPending] = useState(false)
  const handleOnboardingBusyChange = useCallback((busy: boolean) => {
    setOnboardingBusy(busy)
    if (busy) setAddingProjectDevice(true)
  }, [])
  // Discovery bridges the current catalog until the workbench publishes its next result.
  if (pendingDevice && pendingDevice.catalog !== devices) {
    setPendingDevice(null)
  }
  const availableDevices = useMemo(() => {
    if (!pendingDevice || pendingDevice.catalog !== devices) return devices
    return [
      ...devices.filter(device => device.device_id !== pendingDevice.device.device_id),
      pendingDevice.device,
    ]
  }, [devices, pendingDevice])
  const [selectedLocalRoots, setSelectedLocalRoots] = useState<string[]>([])
  const [selectedLocalDeviceId, setSelectedLocalDeviceId] = useState('')
  const [remoteProjectSource, setRemoteProjectSource] = useState<RemoteProjectSource | null>(null)
  const [projectSubmitting, setProjectSubmitting] = useState(false)
  const remoteDeviceSelectRef = useRef<HTMLButtonElement>(null)
  const remoteDeviceOptions = useMemo(
    () =>
      mode === 'remote' && !fixedDeviceId
        ? getStandaloneDeviceOptions(availableDevices, mode).sort((left, right) =>
            getRemoteDeviceLabel(left).localeCompare(getRemoteDeviceLabel(right))
          )
        : [],
    [availableDevices, fixedDeviceId, mode]
  )
  const selectableDevices = useMemo(() => {
    if (!fixedDeviceId) {
      if (mode === 'remote') return remoteDeviceOptions.filter(canUseForRemoteProjectCreation)
      return getUsableStandaloneDevices(availableDevices, mode)
    }
    const fixedDevice = availableDevices.find(device => device.device_id === fixedDeviceId)
    if (!fixedDevice) return []
    const usable = isRemoteProjectDevice(fixedDevice)
      ? canUseForRemoteProjectCreation(fixedDevice)
      : canUseForProjectCreation(fixedDevice)
    return usable ? [fixedDevice] : []
  }, [availableDevices, fixedDeviceId, mode, remoteDeviceOptions])
  const cloudDeviceOptions = remoteDeviceOptions.filter(isCloudDevice)
  const remoteDockerDeviceOptions = remoteDeviceOptions.filter(isRemoteDevice)
  const { activeDevice, setActiveDeviceId } = useStandaloneProjectDeviceSelection({
    open,
    devices: selectableDevices,
    fixedDeviceId,
    preferredDeviceId,
  })
  const addingRemoteDevice = mode === 'remote' && remoteIntent === 'add-device'
  const choosingProjectSource =
    (mode === 'remote' || chooseProjectSource) &&
    remoteIntent === 'project' &&
    remoteProjectSource === null
  const showDeviceOnboarding =
    mode === 'remote' &&
    (addingRemoteDevice ||
      addingProjectDevice ||
      (!activeDevice && remoteProjectSource !== 'git') ||
      onboardingPending)
  const usesRemoteFolderPicker =
    chooseProjectSource ||
    mode === 'remote' ||
    (mode === 'existing' && activeDevice !== null && isRemoteProjectDevice(activeDevice))
  const closeDialog = useCallback(() => {
    if (onboardingBusy) return
    setPendingDevice(null)
    setAddingProjectDevice(false)
    setOnboardingPending(false)
    setSelectedLocalRoots([])
    setSelectedLocalDeviceId('')
    setActiveDeviceId(null)
    setRemoteProjectSource(null)
    setProjectSubmitting(false)
    onClose()
  }, [onClose, onboardingBusy, setActiveDeviceId])

  const title = chooseProjectSource
    ? t('workbench.add_project_to_device_title', '添加代码项目')
    : usesRemoteFolderPicker
      ? remoteIntent === 'add-device'
        ? t('workbench.add_device_dialog_title')
        : remoteIntent === 'cloud-work'
          ? t('workbench.cloud_work_title', '云端工作')
          : t('workbench.create_project_title')
      : t('workbench.use_existing_folder_title', '使用现有文件夹')
  const description = chooseProjectSource
    ? t(
        'workbench.add_project_to_device_desc',
        '选择项目来源和设备上的目录，保存后将绑定到当前机器人。'
      )
    : usesRemoteFolderPicker
      ? remoteIntent === 'add-device'
        ? t('workbench.add_device_dialog_description')
        : showDeviceOnboarding
          ? t('workbench.remote_project_add_device_desc')
          : remoteIntent === 'cloud-work'
            ? t('workbench.cloud_work_desc')
            : workspaceMenuExtensionsAvailable
              ? t('workbench.add_remote_project_desc')
              : t('workbench.add_remote_project_desc_without_git')
      : t('workbench.use_existing_folder_desc', '选择本地设备上的一个文件夹。')
  const shouldUseNativeLocalPicker =
    open &&
    mode === 'existing' &&
    !chooseProjectSource &&
    activeDevice !== null &&
    isLocalDevice(activeDevice) &&
    preferNativeLocalPicker &&
    selectedLocalRoots.length === 0
  const nativePickerDeviceId = activeDevice?.device_id ?? null

  const [nativePicker] = useState(createNativeProjectPickerSession)
  const subscribeNativePicker = useCallback(
    (listener: () => void) =>
      shouldUseNativeLocalPicker && nativePickerDeviceId
        ? nativePicker.subscribe(listener, nativePickerDeviceId, closeDialog)
        : () => {},
    [closeDialog, nativePicker, nativePickerDeviceId, shouldUseNativeLocalPicker]
  )
  const nativeSelection = useSyncExternalStore(subscribeNativePicker, nativePicker.getSnapshot)
  const projectRoots = nativeSelection.data?.roots.length
    ? nativeSelection.data.roots
    : selectedLocalRoots
  const projectDeviceId = nativeSelection.data?.roots.length
    ? nativeSelection.data.deviceId
    : selectedLocalDeviceId
  const nativePickerError =
    nativeSelection.status === 'error'
      ? formatOperationError(nativeSelection.error, t('workbench.project_directory_select_failed'))
      : null

  if (!open) return null
  if (projectRoots.length > 0) {
    const selectedDevice = devices.find(device => device.device_id === projectDeviceId) ?? null
    return (
      <LocalProjectCreateDialog
        open
        device={selectedDevice}
        initialRoots={projectRoots}
        onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
        onListDeviceDirectories={onListDeviceDirectories}
        onCreateDeviceDirectory={onCreateDeviceDirectory}
        onClose={closeDialog}
        onCreate={async ({ deviceId, name, roots }) => {
          await onOpenStandaloneWorkspace?.(deviceId, roots[0], name, roots)
        }}
      />
    )
  }
  if (shouldUseNativeLocalPicker) {
    if (!nativePickerError) return null
    return createPortal(
      <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 px-4">
        <DialogSurface
          onClose={() => {
            if (open && !projectSubmitting) closeDialog()
          }}
          render={
            <div
              data-testid="standalone-folder-native-error-dialog"
              className="w-full max-w-[420px] rounded-2xl border border-border bg-surface p-5 text-text-primary shadow-2xl"
            />
          }
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold">
                {t('workbench.use_existing_folder_title', '使用现有文件夹')}
              </h2>
              <p className="mt-2 text-sm leading-5 text-destructive wework:text-red-500">
                {nativePickerError}
              </p>
            </div>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="close-standalone-folder-native-error-dialog"
              onClick={closeDialog}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted"
              aria-label={t('workbench.close_dialog', '关闭')}
            >
              <X className="h-5 w-5" />
            </ControlButton>
          </div>
          <div className="mt-5 flex justify-end">
            <ControlButton
              variant="outline"
              size="sm"
              type="button"
              data-testid="cancel-standalone-folder-native-error-button"
              onClick={closeDialog}
              className="h-10 rounded-xl border border-border px-5 text-sm font-medium text-text-primary hover:bg-muted"
            >
              {t('workbench.cancel', '取消')}
            </ControlButton>
          </div>
        </DialogSurface>
      </div>,
      document.body
    )
  }
  return createPortal(
    <div
      data-testid="standalone-folder-project-dialog-overlay"
      hidden={suspended}
      onClick={event => {
        if (!projectSubmitting && event.target === event.currentTarget) closeDialog()
      }}
      className={cn(
        'fixed inset-0 items-center justify-center bg-black/35 px-4',
        suspended ? 'hidden' : 'flex',
        layer === 'system-popover' ? 'z-system-popover' : 'z-modal'
      )}
    >
      <DialogSurface
        suspended={suspended}
        onClose={() => {
          if (open && !projectSubmitting) closeDialog()
        }}
        render={
          <div
            data-testid="standalone-folder-project-dialog"
            className={[
              'max-h-[92vh] w-full overflow-y-auto border border-border bg-popover shadow-2xl text-text-primary',
              showDeviceOnboarding
                ? 'max-w-[800px] rounded-[20px] p-5'
                : usesRemoteFolderPicker
                  ? 'max-w-[520px] rounded-[24px] p-5'
                  : 'max-w-[760px] rounded-2xl p-6',
            ].join(' ')}
          />
        }
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            {onBack && (
              <ControlButton
                type="button"
                variant="unstyled"
                data-testid="project-create-location-back"
                disabled={projectSubmitting || onboardingBusy}
                onClick={onBack}
                className="mb-2 inline-flex h-11 items-center gap-1 rounded-md text-sm text-text-secondary hover:text-text-primary disabled:opacity-50 sm:h-8"
              >
                <ChevronLeft aria-hidden="true" className="size-4" />
                {t('workbench.back_to_project_location')}
              </ControlButton>
            )}
            <h2 className={usesRemoteFolderPicker ? 'heading-base' : 'heading-lg'}>
              {title}
              {usesRemoteFolderPicker && remoteIntent === 'project' && !chooseProjectSource && (
                <span className="ml-2 text-sm font-normal text-text-secondary">
                  {t('workbench.cloud_project')}
                </span>
              )}
            </h2>
            <p
              className={
                usesRemoteFolderPicker
                  ? 'mt-2 max-w-[440px] text-sm leading-5 text-text-secondary'
                  : 'mt-2 max-w-[560px] text-sm leading-6 text-text-secondary'
              }
            >
              {description}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="close-standalone-folder-project-dialog"
            disabled={projectSubmitting || onboardingBusy}
            onClick={closeDialog}
            className={[
              'flex shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted',
              usesRemoteFolderPicker ? 'h-8 min-w-[32px]' : 'h-10 min-w-[40px]',
            ].join(' ')}
            aria-label={t('workbench.close_dialog', '关闭')}
          >
            <X className="h-5 w-5" />
          </ControlButton>
        </div>
        {usesRemoteFolderPicker &&
          remoteDeviceOptions.length > 0 &&
          !addingRemoteDevice &&
          !addingProjectDevice &&
          !onboardingPending && (
            <div className="mt-5 block">
              <span className="flex items-center justify-between gap-3 text-sm font-medium text-text-primary">
                <label htmlFor={deviceSelectId}>{t('workbench.project_location_device')}</label>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="remote-project-add-device"
                  disabled={projectSubmitting}
                  onClick={() => setAddingProjectDevice(true)}
                  className="h-8 rounded-md px-2 text-sm text-text-secondary hover:bg-muted"
                >
                  {t('workbench.add_device_dialog_title')}
                </ControlButton>
              </span>
              <span className="mt-2 flex h-10 items-center gap-2.5 rounded-[10px] border border-border bg-background px-3">
                <Globe2 className="h-4 w-4 text-primary" />
                <SelectRoot
                  disabled={projectSubmitting}
                  value={normalizeSelectValue(activeDevice?.device_id ?? '')}
                  onValueChange={selectedValue => {
                    if (selectedValue !== null) return setActiveDeviceId(selectedValue)
                  }}
                >
                  <SelectTrigger
                    appearance="plain"
                    id={deviceSelectId}
                    ref={remoteDeviceSelectRef}
                    data-testid="standalone-remote-device-select"
                    className="wework-native-select min-w-0 flex-1"
                  />
                  <SelectContent>
                    {!activeDevice && (
                      <SelectItem value="" disabled>
                        {t('workbench.no_remote_project_device', '暂无可用远程或云设备')}
                      </SelectItem>
                    )}
                    {cloudDeviceOptions.length > 0 && (
                      <SelectGroup>
                        <SelectGroupLabel>
                          {t('workbench.remote_host_cloud_group', '云设备')}
                        </SelectGroupLabel>
                        {cloudDeviceOptions.map(device => (
                          <SelectItem
                            key={device.device_id}
                            value={String(device.device_id)}
                            disabled={!canUseForRemoteProjectCreation(device)}
                            data-testid={`standalone-remote-device-option-${device.device_id}`}
                          >
                            {getRemoteDeviceOptionLabel(
                              device,
                              t('workbench.remote_host_cloud_group', '云设备'),
                              t('workbench.project_device_offline', '（离线）'),
                              t(
                                'workbench.cloud_host_version_required',
                                `需要 v${WEWORK_MIN_EXECUTOR_VERSION} 或以上`,
                                { version: WEWORK_MIN_EXECUTOR_VERSION }
                              )
                            )}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    )}
                    {remoteDockerDeviceOptions.length > 0 && (
                      <SelectGroup>
                        <SelectGroupLabel>
                          {t('workbench.remote_host_docker_group', '远程 Docker 设备')}
                        </SelectGroupLabel>
                        {remoteDockerDeviceOptions.map(device => (
                          <SelectItem
                            key={device.device_id}
                            value={String(device.device_id)}
                            disabled={!canUseForRemoteProjectCreation(device)}
                            data-testid={`standalone-remote-device-option-${device.device_id}`}
                          >
                            {getRemoteDeviceOptionLabel(
                              device,
                              t('workbench.remote_host_docker_group', '远程 Docker 设备'),
                              t('workbench.project_device_offline', '（离线）'),
                              t(
                                'workbench.remote_host_upgrade_required',
                                `需升级到 v${WEWORK_MIN_EXECUTOR_VERSION}`,
                                { version: WEWORK_MIN_EXECUTOR_VERSION }
                              )
                            )}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    )}
                  </SelectContent>
                </SelectRoot>
              </span>
              {remoteDeviceOptions.some(device => !canUseForRemoteProjectCreation(device)) && (
                <span
                  data-testid="standalone-remote-device-unavailable-hint"
                  className="mt-2 block text-xs leading-5 text-text-secondary"
                >
                  {t(
                    'workbench.remote_host_unavailable_hint',
                    '离线或版本不匹配的远程设备会显示在列表中，但暂时不能选择。'
                  )}
                </span>
              )}
            </div>
          )}
        {remoteProjectSource === 'git' && !addingRemoteDevice && (
          <div className="mt-5" hidden={showDeviceOnboarding}>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="remote-project-source-back"
              disabled={projectSubmitting}
              onClick={() => setRemoteProjectSource(null)}
              className="inline-flex h-11 items-center gap-1 text-sm text-text-secondary hover:text-text-primary disabled:opacity-50 sm:h-8"
            >
              <ChevronLeft className="h-4 w-4" />
              {t('workbench.remote_project_source_change', '更改项目来源')}
            </ControlButton>
            <StandaloneGitProjectForm
              device={activeDevice}
              onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
              onListDeviceDirectories={onListDeviceDirectories}
              onCreateDeviceDirectory={onCreateDeviceDirectory}
              onCloneGitRepository={onCloneGitRepository}
              onOpenStandaloneWorkspace={onOpenStandaloneWorkspace}
              onRefreshDevices={onRefreshDevices}
              onReselectDevice={async () => {
                await onRefreshDevices?.()
                remoteDeviceSelectRef.current?.focus()
              }}
              onSubmittingChange={setProjectSubmitting}
              onClose={closeDialog}
            />
          </div>
        )}
        {showDeviceOnboarding || (!activeDevice && remoteProjectSource !== 'git') ? (
          showDeviceOnboarding ? (
            <div data-testid="standalone-folder-no-device" className="mt-5">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3 className="text-sm font-medium">{t('workbench.add_device_dialog_title')}</h3>
                {activeDevice && !addingRemoteDevice && (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="remote-project-cancel-add-device"
                    disabled={onboardingBusy}
                    onClick={() => {
                      setAddingProjectDevice(false)
                      setOnboardingPending(false)
                    }}
                    className="h-8 rounded-md px-2 text-sm text-text-secondary hover:bg-muted disabled:opacity-50"
                  >
                    {t('workbench.back_to_project')}
                  </ControlButton>
                )}
              </div>
              <Activity mode={suspended ? 'hidden' : 'visible'}>
                <AddDevicePanel
                  cloudConnection={cloudConnection}
                  hasCloudDevice={cloudDeviceCreating || availableDevices.some(isCloudDevice)}
                  onCreatingChange={setCloudDeviceCreating}
                  onBusyChange={handleOnboardingBusyChange}
                  onPendingChange={setOnboardingPending}
                  onConnected={async (_, device) => {
                    setAddingProjectDevice(false)
                    setOnboardingPending(false)
                    const listedDevice = devices.find(item => item.device_id === device.device_id)
                    setPendingDevice(
                      listedDevice && canUseForRemoteProjectCreation(listedDevice)
                        ? null
                        : { device, catalog: devices }
                    )
                    setActiveDeviceId(device.device_id)
                    if (addingRemoteDevice) closeDialog()
                    await onRefreshDevices?.()
                  }}
                />
              </Activity>
            </div>
          ) : (
            <p
              data-testid="standalone-folder-no-device"
              className="mt-7 rounded-[16px] border border-border px-4 py-5 text-text-secondary"
            >
              {usesRemoteFolderPicker
                ? t('workbench.no_remote_project_device', '暂无可用远程或云设备')
                : t('workbench.no_local_project_device', '暂无可用本地设备')}
            </p>
          )
        ) : choosingProjectSource ? (
          <div data-testid="remote-project-source-options" className="mt-5 space-y-2">
            {(
              [
                {
                  source: 'existing',
                  icon: FolderOpen,
                  title: t('workbench.remote_project_source_existing', '打开已有目录'),
                  description: t(
                    'workbench.remote_project_source_existing_desc',
                    '选择设备上已经存在的项目目录。'
                  ),
                },
                {
                  source: 'blank',
                  icon: FolderPlus,
                  title: t('workbench.remote_project_source_blank', '新建空项目'),
                  description: t(
                    'workbench.remote_project_source_blank_desc',
                    '选择父目录并创建新的项目文件夹。'
                  ),
                },
                ...(workspaceMenuExtensionsAvailable
                  ? [
                      {
                        source: 'git' as const,
                        icon: GitBranch,
                        title: t('workbench.remote_project_source_git', '从 Git 仓库克隆'),
                        description: t(
                          'workbench.remote_project_source_git_desc',
                          '输入仓库地址，在当前设备上克隆并打开。'
                        ),
                      },
                    ]
                  : []),
              ] as const
            ).map(option => {
              const Icon = option.icon
              return (
                <ControlButton
                  variant="outline"
                  size="sm"
                  key={option.source}
                  type="button"
                  data-testid={`remote-project-source-${option.source}`}
                  onClick={() => {
                    if (activeDevice) setActiveDeviceId(activeDevice.device_id)
                    setRemoteProjectSource(option.source)
                  }}
                  className="flex w-full items-start justify-start gap-3 rounded-xl border border-border bg-background p-3 text-left whitespace-normal hover:bg-muted focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-text-primary">
                    <Icon aria-hidden="true" />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-text-primary">
                      {option.title}
                    </span>
                    <span className="mt-1 block text-sm leading-5 text-text-secondary">
                      {option.description}
                    </span>
                  </span>
                </ControlButton>
              )
            })}
          </div>
        ) : remoteProjectSource === 'git' ? null : activeDevice ? (
          <div className="mt-5">
            {(mode === 'remote' || chooseProjectSource) && remoteIntent === 'project' && (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="remote-project-source-back"
                disabled={projectSubmitting}
                onClick={() => setRemoteProjectSource(null)}
                className="mb-3 inline-flex h-8 items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
              >
                <ChevronLeft className="h-4 w-4" />
                {t('workbench.remote_project_source_change', '更改项目来源')}
              </ControlButton>
            )}
            {usesRemoteFolderPicker && (
              <h3 className="mb-2 text-sm font-medium text-text-primary">
                {t('workbench.project_directory_path', '文件夹路径')}
              </h3>
            )}
            <DeviceFolderPicker
              key={activeDevice.device_id}
              onSubmittingChange={setProjectSubmitting}
              device={activeDevice}
              mode={remoteProjectSource === 'blank' ? 'create' : 'select'}
              variant={usesRemoteFolderPicker ? 'remote' : 'default'}
              confirmLabel={
                usesRemoteFolderPicker
                  ? remoteProjectSource === 'blank'
                    ? t('workbench.remote_project_blank_submit', '创建并添加')
                    : t('workbench.project_add_confirm', '添加项目')
                  : undefined
              }
              onGetDeviceHomeDirectory={onGetDeviceHomeDirectory}
              onListDeviceDirectories={onListDeviceDirectories}
              onCreateDeviceDirectory={onCreateDeviceDirectory}
              onCancel={closeDialog}
              onConfirm={async result => {
                if (usesRemoteFolderPicker) {
                  await onOpenStandaloneWorkspace?.(
                    result.deviceId,
                    result.path,
                    basename(result.path)
                  )
                  closeDialog()
                  return
                }
                setSelectedLocalDeviceId(result.deviceId)
                setSelectedLocalRoots([result.path])
              }}
            />
            {usesRemoteFolderPicker && (
              <p className="mt-4 text-sm leading-5 text-text-secondary">
                {t(
                  'workbench.remote_project_directory_note',
                  '此远程文件夹将作为单独项目显示在侧边栏中。'
                )}
              </p>
            )}
          </div>
        ) : null}
      </DialogSurface>
    </div>,
    document.body
  )
}

/** One dialog owns one native request; observer leases can transfer its result and cancellation. */
function createNativeProjectPickerSession() {
  type Observer = { notify(): void; deviceId: string; onCancel(): void }
  const observers = new Set<Observer>()
  let stop: (() => void) | undefined
  let request: Promise<{ deviceId: string; roots: string[] }> | undefined
  const currentObserver = () => [...observers].at(-1)
  const selection = createAsyncResource(
    'standalone-project-directory',
    async signal => {
      // Resolve ownership at dispatch, after same-commit observer transfers have finished.
      await Promise.resolve()
      signal.throwIfAborted()
      const owner = currentObserver()
      if (!owner) throw new DOMException('Project picker is detached', 'AbortError')
      // Native dialogs cannot be aborted: retain their request across subscription changes.
      request ??= openNativeProjectDirectoryPickers().then(roots => ({
        deviceId: owner.deviceId,
        roots,
      }))
      return request
    },
    {
      success: result => {
        if (!result.roots.length) currentObserver()?.onCancel()
      },
      failure: error => {
        if (observers.size) console.error('[Wework project] native picker failed', error)
      },
    }
  )
  return {
    getSnapshot: selection.getSnapshot,
    subscribe(notify: () => void, deviceId: string, onCancel: () => void) {
      const observer = { notify, deviceId, onCancel }
      observers.add(observer)
      stop ??= selection.subscribe(() => {
        for (const active of observers) active.notify()
      })
      return () => {
        observers.delete(observer)
        queueMicrotask(() => {
          if (observers.size) return
          stop?.()
          stop = undefined
        })
      }
    },
  }
}
