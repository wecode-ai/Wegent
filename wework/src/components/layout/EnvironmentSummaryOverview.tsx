import { useTranslation } from '@/hooks/useTranslation'
import { environmentErrorMessage } from '@/lib/environment-read-error'
import { copyTextToClipboard } from '@/lib/clipboard'
import { normalizeRuntimeWorkspacePath } from '@/lib/runtime-project'
import { cn } from '@/lib/utils'
import {
  findWorkbenchDevice,
  getWorkbenchDeviceDisplayName,
  getWorkbenchDeviceUnavailableDisplayName,
  isWorkbenchDeviceOnline,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { EnvironmentInfo } from '@/types/environment'
import { useDeadlineExpired } from '@wegent/collaboration/clock'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Check, CircleAlert, Cloud, Copy, FolderOpen, Laptop, Server } from 'lucide-react'
import { memo, useRef, useState } from 'react'
import { Tooltip } from '@/components/ui/tooltip'

const COPIED_PATH_DURATION_MS = 2000

function compactWorkspacePath(workspacePath: string): string {
  const segments = workspacePath
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .filter(Boolean)
  return segments.at(-1) || workspacePath
}

function normalizeWorkspacePathForComparison(workspacePath: string): string {
  const normalizedPath = normalizeRuntimeWorkspacePath(workspacePath.replace(/\\/g, '/'))
  return /^(?:[A-Za-z]:|\/\/)/.test(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath
}

export const EnvironmentSummaryOverview = memo(function EnvironmentSummaryOverview({
  devices,
  info,
  onRetry,
}: {
  devices: DeviceInfo[]
  info: EnvironmentInfo
  onRetry?: () => Promise<void>
}) {
  const { t } = useTranslation('common')
  const [copyReceipt, setCopyReceipt] = useState<{
    path: string
    status: 'copied' | 'failed'
    deadline?: number
  } | null>(null)
  const copyExpired = useDeadlineExpired(copyReceipt?.deadline)
  const feedback = copyExpired ? null : copyReceipt
  const copyRequest = useRef(0)
  const executionDeviceId = info.executionDeviceId ?? info.deviceId
  const device = executionDeviceId ? findWorkbenchDevice(devices, executionDeviceId) : undefined
  const executionLabel =
    info.executionTarget === 'cloud'
      ? t('workbench.environment_cloud_device')
      : info.executionTarget === 'remote'
        ? t('workbench.environment_remote_device', '远程设备')
        : t('workbench.environment_local', '本地')
  const executionTargetLabel = t('workbench.environment_execution_target')
  const deviceLabel = t('workbench.environment_device')
  const deviceDisplayName =
    getWorkbenchDeviceDisplayName(
      device ?? null,
      null,
      t('workbench.runtime_config_current_device_source')
    ).trim() || t('workbench.environment_device_unknown')
  const executorDisplayName =
    info.executionTarget === 'cloud' && !isWorkbenchDeviceOnline(device ?? null)
      ? getWorkbenchDeviceUnavailableDisplayName(device ?? null) || deviceDisplayName
      : deviceDisplayName
  const ExecutorIcon =
    info.executionTarget === 'cloud' ? Cloud : info.executionTarget === 'remote' ? Server : Laptop
  const deviceTitle = [deviceLabel, deviceDisplayName].filter(Boolean).join(' · ')
  const { error } = info
  const normalizedWorkspacePath = info.workspacePath
    ? normalizeWorkspacePathForComparison(info.workspacePath)
    : ''
  const workspacePathIsProjectRoot = Boolean(
    normalizedWorkspacePath &&
    info.workspaceRoots?.some(
      workspaceRoot =>
        normalizeWorkspacePathForComparison(workspaceRoot) === normalizedWorkspacePath
    )
  )
  const workspacePaths =
    info.workspacePath && !workspacePathIsProjectRoot
      ? [info.workspacePath]
      : info.workspaceRoots && info.workspaceRoots.length > 0
        ? info.workspaceRoots
        : info.workspacePath
          ? [info.workspacePath]
          : []

  async function handleCopyWorkspacePath(workspacePath: string) {
    const request = ++copyRequest.current
    try {
      await copyTextToClipboard(workspacePath)
      if (request === copyRequest.current) {
        setCopyReceipt(() => ({
          path: workspacePath,
          status: 'copied',
          deadline: Date.now() + COPIED_PATH_DURATION_MS,
        }))
      }
    } catch {
      if (request === copyRequest.current) setCopyReceipt({ path: workspacePath, status: 'failed' })
    }
  }

  return (
    <>
      <h2 className="mb-3 text-sm font-medium text-text-primary">
        {t('workbench.environment_summary_title', '环境')}
      </h2>
      <section
        data-testid="environment-device-section"
        className="flex w-full min-w-0 flex-col gap-1"
      >
        {workspacePaths.map((workspacePath, index) => {
          const copied = feedback?.path === workspacePath && feedback.status === 'copied'
          const failed = feedback?.path === workspacePath && feedback.status === 'failed'
          const failureLabel = failed ? ` · ${t('workbench.environment_copy_failed')}` : ''
          return (
            <div
              key={workspacePath}
              className="flex min-h-11 min-w-0 items-start gap-2 py-1 md:min-h-0"
              data-testid={`environment-workspace-root-row-${index}`}
            >
              <FolderOpen className="mt-0.5 h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={
                  index === 0
                    ? 'environment-workspace-path-button'
                    : `environment-workspace-root-button-${index}`
                }
                onClick={() => void handleCopyWorkspacePath(workspacePath)}
                tooltip={`${workspacePath}${failureLabel}`}
                aria-label={`${t('workbench.environment_workspace_path')} · ${workspacePath}${failureLabel}`}
                className="-mx-1.5 -my-1 flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-lg px-1.5 py-1 text-left hover:bg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus md:min-h-7"
              >
                <span className="sr-only">{t('workbench.environment_workspace_path')}</span>
                <span
                  data-testid={
                    index === 0
                      ? 'environment-workspace-path'
                      : `environment-workspace-root-${index}`
                  }
                  className="min-w-0 flex-1 truncate text-sm font-medium leading-5 text-text-primary"
                >
                  {compactWorkspacePath(workspacePath)}
                </span>
                <span
                  data-testid={
                    index === 0
                      ? 'environment-workspace-path-copy-icon'
                      : `environment-workspace-root-copy-icon-${index}`
                  }
                  className={cn(
                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center',
                    copied ? 'text-success wework:text-green-500' : 'text-text-muted'
                  )}
                  aria-hidden="true"
                >
                  {copied ? (
                    <Check
                      data-testid="environment-workspace-copy-success-icon"
                      className="h-3.5 w-3.5"
                    />
                  ) : failed ? (
                    <CircleAlert className="h-3.5 w-3.5 text-destructive" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </span>
                {(copied || failed) && (
                  <span role="status" className="sr-only">
                    {t(
                      failed ? 'workbench.environment_copy_failed' : 'workbench.environment_copied'
                    )}
                  </span>
                )}
              </ControlButton>
            </div>
          )
        })}
        <Tooltip
          label={`${executionTargetLabel} · ${executionLabel}; ${deviceTitle}`}
          onlyWhenTruncated="not-full"
        >
          <div
            data-testid="environment-execution-target-row"
            className="flex h-7 min-w-0 items-center gap-2 text-xs text-text-secondary"
          >
            <ExecutorIcon className="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
            <span className="sr-only">
              {executionTargetLabel} · {executionLabel} ·{' '}
            </span>
            <div data-testid="environment-device-button" className="min-w-0 truncate">
              <span className="sr-only">{deviceLabel}</span>
              <span data-testid="environment-device-name" className="whitespace-nowrap">
                {executorDisplayName}
              </span>
            </div>
          </div>
        </Tooltip>
      </section>
      {error && (
        <div
          data-testid="environment-read-error"
          className="mt-2 flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs"
        >
          <p role="alert" className="min-w-0 flex-1 break-words text-destructive">
            {environmentErrorMessage(error, devices, t)}
          </p>
          {onRetry && error.operation !== 'workspace' && (
            <ControlButton
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 shrink-0 md:min-h-0"
              data-testid="environment-read-retry"
              disabled={info.loading}
              onClick={() => void onRetry()}
            >
              {t(info.loading ? 'common.loading' : 'workbench.retry')}
            </ControlButton>
          )}
        </div>
      )}
    </>
  )
})
