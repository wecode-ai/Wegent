import type { TFunction } from 'i18next'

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

export function workspaceOpenerShortcutErrorMessage(
  error: string | undefined,
  t: TFunction
): string | undefined {
  if (!error) return undefined
  return error === 'shortcut_discovery_failed'
    ? t('workbench.workspace_openers_shortcut_discovery_failed')
    : error
}
