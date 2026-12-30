import type { TFunction } from 'i18next'
import { operationErrorReason } from './operation-error'

export function workspaceOpenerErrorMessage(
  error: unknown,
  openerLabel: string,
  t: TFunction
): string {
  const message = error instanceof Error ? error.message : String(error)
  const key = /^workspace target not found/i.test(message)
    ? 'workbench.workspace_opener_target_missing'
    : /not installed|not supported|ENOENT|no such file/i.test(message)
      ? 'workbench.workspace_opener_unavailable'
      : 'workbench.workspace_opener_launch_failed'
  return t(key, { name: openerLabel })
}

export function workspaceOpenersLoadErrorMessage(error: unknown, t: TFunction): string {
  return operationErrorReason(error) === 'timeout'
    ? t('workbench.workspace_openers_load_timeout')
    : t('workbench.workspace_openers_load_failed')
}
