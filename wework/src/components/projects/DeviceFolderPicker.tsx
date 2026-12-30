import { useTranslation } from '@/hooks/useTranslation'
import { isImeEnterEvent } from '@/lib/ime'
import type { DeviceInfo } from '@/types/api'
import {
  type AsyncResourceSnapshot,
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Check, ChevronLeft, Folder, FolderPlus, Loader2 } from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  directoryMatchesQuery,
  getParentPath,
  getPathSearchParts,
  joinPath,
  normalizePath,
} from './device-folder-path'
import { dockerProjectsDirectory, usesDockerProjectStorage } from './docker-project-storage'
import { DockerProjectStorageWarning } from './DockerProjectStorageWarning'

const EMPTY_DIRECTORIES: string[] = []

interface FolderNavigation {
  currentPath: string
  pathInput: string
  directoryQuery: string
  selectedPath: string
}

export type DeviceFolderPickerMode = 'select' | 'create'

export interface DeviceFolderPickerResult {
  deviceId: string
  path: string
  action: DeviceFolderPickerMode
}

interface DeviceFolderPickerProps {
  device: DeviceInfo
  mode: DeviceFolderPickerMode
  variant?: 'default' | 'remote'
  disabled?: boolean
  initialPath?: string
  deviceHome?: AsyncResourceSnapshot<string>
  confirmLabel?: string
  onGetDeviceHomeDirectory: (deviceId: string) => Promise<string>
  onListDeviceDirectories: (deviceId: string, path: string) => Promise<string[]>
  onCreateDeviceDirectory: (deviceId: string, path: string) => Promise<void>
  onConfirm: (result: DeviceFolderPickerResult) => Promise<void> | void
  onCancel: () => void
}

export function DeviceFolderPicker({
  device,
  mode,
  variant = 'default',
  disabled = false,
  initialPath,
  deviceHome,
  confirmLabel,
  onGetDeviceHomeDirectory,
  onListDeviceDirectories,
  onCreateDeviceDirectory,
  onConfirm,
  onCancel,
}: DeviceFolderPickerProps) {
  const { t } = useTranslation('common')
  const remoteLayout = variant === 'remote'
  const pickerDisabled = disabled || !device.device_id
  const deviceId = device.device_id
  const docker = usesDockerProjectStorage(device)
  const scope = JSON.stringify([deviceId, docker, mode, initialPath])
  const [navigation, setNavigation] = useState<{ scope: string; value: FolderNavigation | null }>({
    scope,
    value: null,
  })
  const [showHiddenDirectories, setShowHiddenDirectories] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [actionError, setError] = useState<string | null>(null)
  const home = useMemo(
    () =>
      createAsyncResource(
        scope,
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          return normalizePath(await onGetDeviceHomeDirectory(deviceId))
        },
        { refreshOnSubscribe: true }
      ),
    [scope, deviceId, onGetDeviceHomeDirectory]
  )
  const ownHome = useSyncExternalStore(
    pickerDisabled || deviceHome || (initialPath && !docker)
      ? subscribeIdleResource
      : home.subscribe,
    home.getSnapshot,
    getIdleResourceSnapshot
  )
  if (navigation.scope !== scope) {
    setNavigation({ scope, value: null })
    setError(null)
  }
  const homeSnapshot = deviceHome ?? ownHome
  const homePath = homeSnapshot.data
  const defaultPath = initialPath
    ? normalizePath(initialPath)
    : docker && mode === 'create' && homePath
      ? dockerProjectsDirectory(homePath)
      : (homePath ?? '')
  const defaultNavigation: FolderNavigation = {
    currentPath: defaultPath,
    pathInput: defaultPath,
    selectedPath: defaultPath,
    directoryQuery: '',
  }
  const manualNavigation = navigation.scope === scope ? navigation.value : null
  const { currentPath, pathInput, directoryQuery, selectedPath } =
    manualNavigation ?? defaultNavigation
  const listing = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([deviceId, currentPath]),
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          const items = await onListDeviceDirectories(deviceId, currentPath)
          return [...items].sort((left, right) => left.localeCompare(right))
        },
        { refreshOnSubscribe: true }
      ),
    [deviceId, currentPath, onListDeviceDirectories]
  )
  const listEnabled = !pickerDisabled && Boolean(currentPath)
  const listSnapshot = useSyncExternalStore(
    listEnabled ? listing.subscribe : subscribeIdleResource,
    listing.getSnapshot,
    getIdleResourceSnapshot
  )
  const directories = listSnapshot.data ?? EMPTY_DIRECTORIES
  const loadingDirectories =
    listEnabled && (listSnapshot.status === 'idle' || listSnapshot.status === 'loading')
  const homeFailure = !manualNavigation && !initialPath && homeSnapshot.status === 'error'
  const directoryFailure = listSnapshot.status === 'error'
  const cause = homeFailure ? homeSnapshot.error : directoryFailure ? listSnapshot.error : undefined
  const error =
    actionError ??
    (homeFailure || directoryFailure
      ? cause instanceof Error
        ? cause.message
        : homeFailure
          ? t('workbench.project_home_directory_load_failed', '无法读取 home 目录')
          : t('workbench.project_directory_load_failed', '目录加载失败')
      : null)
  const updateNavigation = (patch: Partial<FolderNavigation>) => {
    setNavigation(current => ({
      scope,
      value: {
        ...((current.scope === scope ? current.value : null) ?? defaultNavigation),
        ...patch,
      },
    }))
  }

  const visibleDirectories = useMemo(
    () =>
      showHiddenDirectories
        ? directories
        : directories.filter(directory => !directory.startsWith('.')),
    [directories, showHiddenDirectories]
  )
  const filteredDirectories = useMemo(
    () => visibleDirectories.filter(directory => directoryMatchesQuery(directory, directoryQuery)),
    [directoryQuery, visibleDirectories]
  )

  const browsePath = (path: string) => {
    const normalized = normalizePath(path) || '/'
    updateNavigation({
      currentPath: normalized,
      pathInput: normalized,
      directoryQuery: '',
      selectedPath: normalized,
    })
    setError(null)
  }

  const confirmPathInput = () => {
    const normalized = normalizePath(pathInput) || '/'
    if (normalized === currentPath || (mode === 'create' && docker)) {
      browsePath(normalized)
      return
    }

    const { parentPath, query } = getPathSearchParts(pathInput)
    const matchingDirectories =
      parentPath === currentPath
        ? visibleDirectories.filter(directory => directoryMatchesQuery(directory, query))
        : []

    if (query && matchingDirectories.length === 1) {
      browsePath(joinPath(parentPath, matchingDirectories[0]))
      return
    }

    if (query) {
      updateNavigation({ currentPath: parentPath, directoryQuery: query, selectedPath: normalized })
      setError(null)
      return
    }

    browsePath(parentPath)
  }

  const normalizedInput = normalizePath(pathInput)
  const parentPath = docker && mode === 'create' && currentPath ? normalizedInput : currentPath
  const selection = normalizedInput !== currentPath ? normalizedInput : selectedPath || currentPath
  const targetPath =
    mode === 'select'
      ? selection
      : parentPath && folderName.trim()
        ? joinPath(parentPath, folderName.trim())
        : parentPath

  const handleConfirm = async () => {
    if (pickerDisabled || submitting) return
    setError(null)

    if (mode === 'select') {
      setSubmitting(true)
      try {
        await onConfirm({
          deviceId: device.device_id,
          path: targetPath,
          action: mode,
        })
      } catch (confirmError) {
        setError(
          confirmError instanceof Error
            ? confirmError.message
            : t('workbench.project_directory_select_failed', '项目打开失败')
        )
      } finally {
        setSubmitting(false)
      }
      return
    }

    const trimmedFolderName = folderName.trim()
    if (!trimmedFolderName || !currentPath) return
    if (trimmedFolderName.includes('/')) {
      setError(t('workbench.project_create_folder_name_error', '文件夹名称不能包含 /'))
      return
    }

    setSubmitting(true)
    try {
      await onCreateDeviceDirectory(device.device_id, targetPath)
      await onConfirm({
        deviceId: device.device_id,
        path: targetPath,
        action: mode,
      })
    } catch (createError) {
      setError(
        createError instanceof Error
          ? createError.message
          : t('workbench.project_create_folder_failed', '新建文件夹失败')
      )
    } finally {
      setSubmitting(false)
    }
  }

  const confirmDisabled =
    pickerDisabled ||
    submitting ||
    (mode === 'select' ? !selectedPath && !currentPath : !folderName.trim() || !currentPath)

  return (
    <div
      className={
        remoteLayout
          ? 'space-y-3'
          : 'rounded-lg border border-border bg-background text-text-primary'
      }
    >
      <div
        className={
          remoteLayout
            ? 'flex items-center gap-3'
            : 'flex items-center justify-between gap-3 border-b border-border px-3 py-2'
        }
      >
        {remoteLayout && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="device-folder-parent-button"
            disabled={pickerDisabled || submitting || !currentPath || currentPath === '/'}
            onClick={() => browsePath(getParentPath(currentPath))}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-40"
            aria-label={t('workbench.project_directory_parent', '返回上级目录')}
          >
            <ChevronLeft className="h-5 w-5" />
          </ControlButton>
        )}
        <label
          className={
            remoteLayout
              ? 'min-w-0 flex-1 rounded-[10px] border border-border bg-background px-3'
              : 'min-w-0 flex-1'
          }
        >
          <span className="sr-only">{t('workbench.project_directory_path', '目录地址')}</span>
          <ControlInput
            data-testid="device-folder-path-input"
            value={pathInput}
            disabled={pickerDisabled || submitting}
            onChange={event => {
              updateNavigation({ pathInput: event.target.value, selectedPath: '' })
              setError(null)
            }}
            onBlur={confirmPathInput}
            onKeyDown={event => {
              if (isImeEnterEvent(event)) return
              if (event.key === 'Enter') {
                event.preventDefault()
                confirmPathInput()
              }
            }}
            className={
              remoteLayout
                ? 'w-full border-transparent bg-transparent font-mono disabled:opacity-60'
                : 'w-full border-transparent bg-transparent font-mono focus:bg-background disabled:opacity-60'
            }
            placeholder={t('workbench.project_directory_loading', '正在加载目录...')}
          />
        </label>
        {!remoteLayout && (
          <label className="flex shrink-0 items-center gap-2 text-xs font-medium text-text-secondary">
            <Checkbox
              data-testid="device-folder-hidden-toggle"
              checked={showHiddenDirectories}
              disabled={pickerDisabled || submitting}
              onCheckedChange={checked => setShowHiddenDirectories(checked === true)}
              className="h-4 w-4 rounded border-border accent-primary disabled:opacity-50"
            />
            {t('workbench.project_show_hidden_directories', '显示隐藏目录')}
          </label>
        )}
      </div>

      {mode === 'create' && (
        <div className={'flex items-center gap-2 border-b border-border px-3 py-2'}>
          <FolderPlus className="h-4 w-4 shrink-0 text-text-secondary" />
          <ControlInput
            data-testid="device-folder-name-input"
            value={folderName}
            disabled={pickerDisabled || submitting}
            onChange={event => {
              setFolderName(event.target.value)
              setError(null)
            }}
            onKeyDown={event => {
              if (isImeEnterEvent(event)) return
              if (event.key === 'Enter') {
                event.preventDefault()
                void handleConfirm()
              }
            }}
            className={
              remoteLayout
                ? 'min-w-0 flex-1 bg-muted focus:border-text-secondary disabled:opacity-60'
                : 'min-w-0 flex-1 disabled:opacity-60'
            }
            placeholder={t('workbench.project_create_folder_placeholder', '输入文件夹名称')}
          />
        </div>
      )}

      {error && (
        <p
          data-testid="device-folder-picker-error"
          className="border-b border-border px-3 py-2 text-xs text-destructive wework:text-red-500"
        >
          {error}
        </p>
      )}

      <div
        data-testid="device-folder-directory-list"
        className={
          remoteLayout
            ? 'h-[280px] overflow-auto rounded-[10px] border border-border bg-background p-2'
            : 'max-h-[320px] overflow-auto p-2'
        }
      >
        {!remoteLayout && !pickerDisabled && currentPath && currentPath !== '/' && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="device-folder-parent-button"
            onClick={() => browsePath(getParentPath(currentPath))}
            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-text-primary hover:bg-muted"
          >
            <ChevronLeft className="h-4 w-4" />
            ..
          </ControlButton>
        )}
        {loadingDirectories && (
          <p className="px-2 py-3 text-sm text-text-secondary">
            {t('workbench.project_directory_loading', '正在加载目录...')}
          </p>
        )}
        {!loadingDirectories &&
          filteredDirectories.map(directory => {
            const childPath = joinPath(currentPath, directory)
            const selected = selectedPath === childPath
            return (
              <ControlButton
                variant="unstyled"
                key={childPath}
                type="button"
                data-testid="device-folder-entry-button"
                onClick={() => updateNavigation({ selectedPath: childPath })}
                onDoubleClick={() => browsePath(childPath)}
                className={[
                  'flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm',
                  selected ? 'bg-muted text-text-primary' : 'text-text-primary hover:bg-muted',
                ].join(' ')}
              >
                <Folder className="h-4 w-4 shrink-0 text-text-secondary" />
                <span className="min-w-0 flex-1 truncate">{directory}</span>
                {selected && <Check className="h-4 w-4 shrink-0" />}
              </ControlButton>
            )
          })}
        {!pickerDisabled && !loadingDirectories && !error && filteredDirectories.length === 0 && (
          <p className="px-2 py-8 text-center text-sm text-text-secondary">
            {t('workbench.project_directory_empty', '当前目录下没有子目录')}
          </p>
        )}
      </div>

      {docker && <DockerProjectStorageWarning home={homePath} path={targetPath} />}

      <div
        className={
          remoteLayout
            ? 'flex justify-end gap-2 px-0 pb-0 pt-1'
            : 'flex justify-end gap-2 border-t border-border px-3 py-3'
        }
      >
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="cancel-device-folder-picker-button"
          disabled={submitting}
          onClick={onCancel}
          className={
            remoteLayout
              ? 'h-9 rounded-[10px] px-4 text-sm font-medium text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50'
              : 'h-10 rounded-md border border-border px-3 text-sm font-medium text-text-primary hover:bg-muted disabled:opacity-50'
          }
        >
          {t('workbench.cancel', '取消')}
        </ControlButton>
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="confirm-device-folder-picker-button"
          disabled={confirmDisabled}
          onClick={() => void handleConfirm()}
          className={
            remoteLayout
              ? 'inline-flex h-9 items-center gap-2 rounded-[10px] bg-text-primary px-4 text-sm font-medium text-background hover:bg-text-primary/90 disabled:opacity-50'
              : 'inline-flex h-10 items-center gap-2 rounded-md bg-text-primary px-3 text-sm font-medium text-background hover:bg-text-primary/90 disabled:opacity-50'
          }
        >
          {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
          {confirmLabel ??
            (mode === 'create'
              ? t('workbench.project_create_folder_confirm', '创建')
              : t('workbench.project_directory_select_confirm', '选择'))}
        </ControlButton>
      </div>
    </div>
  )
}
