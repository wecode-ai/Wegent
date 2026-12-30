import i18n from '@/i18n'
import { getErrorMessage } from './error-message'
import { formatOperationError } from './operation-error'

// Session RPC failures currently arrive as HTTP 400 with a string detail.
// Only interpolate the requested path, never arbitrary executor output.
export function formatTerminalStartError(error: unknown, path?: string): string {
  const message = getErrorMessage(error, '')
  if (message.startsWith('Project path does not exist:'))
    return i18n.t('common:workbench.terminal_directory_missing', { path: path || '' })
  if (message.startsWith('Project path is not a directory:'))
    return i18n.t('common:workbench.terminal_not_directory', { path: path || '' })
  if (message === 'Project path is outside allowed workspace roots')
    return i18n.t('common:workbench.terminal_path_restricted')
  if (message === 'Terminal sessions are disabled on this device')
    return i18n.t('common:workbench.project_terminal_unavailable_tooltip')
  if (
    message === 'PTY is not available on this device' ||
    message === 'Terminal session transport is not supported'
  )
    return i18n.t('common:workbench.terminal_unsupported')
  if (message === 'Device not found or access denied')
    return i18n.t('common:workbench.terminal_device_access')
  if (
    message.startsWith("Device '") &&
    (message.endsWith("' is offline") || message.endsWith("' has no socket information"))
  )
    return i18n.t('common:operation_errors.device')
  if (
    message.startsWith('Session RPC failed:') ||
    message === 'Session RPC returned an invalid response' ||
    message === 'Remote workspace session service is unavailable'
  )
    return i18n.t('common:workbench.terminal_connection_failed')
  if (message === 'Failed to persist terminal session metadata')
    return i18n.t('common:workbench.terminal_session_save_failed')
  if (message.startsWith('Permission denied'))
    return i18n.t('common:operation_errors.file_permission')
  return formatOperationError(error, i18n.t('common:workbench.project_tool_start_failed'))
}
