import type { TFunction } from 'i18next'

export function workspaceOpenerErrorMessage(
  error: unknown,
  openerLabel: string,
  t: TFunction
): string {
  const message = error instanceof Error ? error.message : String(error)
  const key = /^rex cli was not found/i.test(message)
    ? 'workbench.workspace_opener_rex_cli_missing'
    : /^rex server is not available/i.test(message)
      ? 'workbench.workspace_opener_rex_server_unavailable'
      : /^workspace target not found/i.test(message)
        ? 'workbench.workspace_opener_target_missing'
        : /^rex app client is ambiguous/i.test(message)
          ? 'workbench.workspace_opener_rex_client_ambiguous'
          : /^rex session activation failed|^rex app client is not connected|^rex app client discovery failed|not accepting actions|remote control/i.test(
                message
              )
            ? 'workbench.workspace_opener_rex_activation_failed'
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
