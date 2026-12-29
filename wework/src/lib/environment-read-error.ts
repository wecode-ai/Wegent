import type { TFunction } from 'i18next'
import type { DeviceInfo } from '@/types/api'
import type { EnvironmentReadError } from '@/types/environment'
import { getErrorMessage } from './error-message'
import { operationErrorReason } from './operation-error'
import {
  findWorkbenchDevice,
  getExecutorOfflineDeviceId,
  getWorkbenchDeviceUnavailableDisplayName,
} from './workbench-device'

/** Keep raw command output and transport diagnostics out of the summary snapshot. */
export function environmentReadError(
  operation: EnvironmentReadError['operation'],
  error: unknown
): EnvironmentReadError {
  return {
    operation,
    reason: operationErrorReason(error),
    offlineDeviceId: getExecutorOfflineDeviceId(getErrorMessage(error, '')),
  }
}

export function environmentErrorMessage(
  error: EnvironmentReadError,
  devices: DeviceInfo[],
  t: TFunction
): string {
  if (error.offlineDeviceId) {
    const device = findWorkbenchDevice(devices, error.offlineDeviceId)
    return t('workbench.conversation_device_offline_notice', {
      device:
        getWorkbenchDeviceUnavailableDisplayName(device ?? null) || t('workbench.current_device'),
    })
  }
  const reason =
    error.reason === 'timeout'
      ? t('workbench.environment_read_timeout')
      : error.reason
        ? t(`operation_errors.${error.reason}`)
        : t('workbench.environment_read_check_workspace')
  return t(`workbench.environment_read_${error.operation}_failed`, { reason })
}
