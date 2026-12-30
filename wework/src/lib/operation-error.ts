import i18n from '@/i18n'
import { getErrorMessage } from './error-message'

const reasonByCode = new Map([
  ['authentication_required', 'sign_in'],
  ['connector_auth_required', 'authorize'],
  ['permission_denied', 'permission'],
  ['device_offline', 'device'],
  ['executor-offline', 'device'],
  ['executor-not-found', 'device_missing'],
  ['remote-app-side-source-unsupported', 'remote_app_side_source'],
  ['ambiguous-executor-identity', 'device_missing'],
  ['device_disconnected', 'device'],
  ['executor_disconnected', 'device'],
  ['protocol_mismatch', 'update'],
  ['background_queue_timeout', 'queue_timeout'],
  ['host_timeout', 'timeout'],
  ['transport_timeout', 'timeout'],
  ['request_timeout', 'timeout'],
  ['runtime_rpc_timeout', 'timeout'],
  ['runtime_rpc_response_too_large', 'response_too_large'],
  ['app_ipc_response_too_large', 'response_too_large'],
  ['RUNNER_MODEL_UNAVAILABLE', 'model'],
  ['stale_suggestion', 'stale_suggestion'],
  ['background_terminals_clean_failed', 'stop_cleanup_pending'],
  ['command_recovery_required', 'command_recovery_required'],
  ['missing_request_user_input', 'question_expired'],
  ['stale_request_user_input', 'question_expired'],
  ['closed_request_user_input', 'question_expired'],
  ['runtime_task_save_failed', 'storage'],
  ['worktree_ref_not_found', 'worktree_ref'],
  ['worktree_invalid_ref', 'worktree_ref'],
  ['worktree_source_not_git', 'worktree_source'],
  ['worktree_source_missing', 'worktree_source'],
  ['worktree_source_invalid', 'worktree_source'],
  ['worktree_source_changed', 'worktree_source'],
  ['worktree_root_unwritable', 'file_permission'],
  ['worktree_git_common_dir_unwritable', 'file_permission'],
  ['worktree_prepare_failed', 'worktree_prepare'],
  ['worktree_target_conflict', 'worktree_prepare'],
  ['worktree_subpath_missing', 'worktree_prepare'],
  ['worktree_subpath_invalid', 'worktree_prepare'],
  ['ENOSPC', 'disk_space'],
  ['EROFS', 'file_permission'],
  ['EACCES', 'file_permission'],
  ['EPERM', 'file_permission'],
  ['ETIMEDOUT', 'timeout'],
  ['attachment_legacy_format', 'attachment_legacy_format'],
  ['attachment_unsupported', 'attachment_unsupported'],
  ['attachment_too_large', 'attachment_too_large'],
  ['attachment_encrypted', 'attachment_encrypted'],
  ['attachment_unreadable', 'attachment_unreadable'],
  ['attachment_over_limit', 'attachment_over_limit'],
  ['attachment_empty', 'attachment_empty'],
  ['attachment_local_file', 'attachment_local_file'],
  ['attachment_connection', 'attachment_connection'],
  ['attachment_server', 'attachment_server'],
])

const reasonByStatus = new Map([
  [401, 'sign_in'],
  [403, 'permission'],
  [408, 'timeout'],
  [429, 'rate_limit'],
  [502, 'service'],
  [503, 'service'],
  [504, 'timeout'],
])

export function operationErrorReason(error: unknown): string | undefined {
  const { code, errorCode, status, name } = (error && typeof error === 'object' ? error : {}) as {
    code?: unknown
    errorCode?: unknown
    status?: unknown
    name?: unknown
  }
  return (
    (typeof errorCode === 'string' ? reasonByCode.get(errorCode) : undefined) ??
    (typeof code === 'string' ? reasonByCode.get(code) : undefined) ??
    (typeof status === 'number' ? reasonByStatus.get(status) : undefined) ??
    (name === 'TimeoutError' ? 'timeout' : undefined) ??
    reasonByCode.get(getErrorMessage(error, '').slice(0, 64).split(':', 1)[0])
  )
}

/** Translate transport failures at the presentation boundary. The caller supplies
 * the localized recovery message for its operation when the cause is unknown. */
export function formatOperationError(
  error: unknown,
  fallback: string,
  translate: (key: string, values?: Record<string, string>) => string = (key, values) =>
    i18n.t(key, values)
): string {
  const reason = operationErrorReason(error)
  const messageValues = (error as { messageValues?: Record<string, string> } | null)?.messageValues
  return reason ? translate(`common:operation_errors.${reason}`, messageValues) : fallback
}
