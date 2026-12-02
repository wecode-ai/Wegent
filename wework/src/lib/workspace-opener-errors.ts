import type { TFunction } from 'i18next'

export function workspaceOpenerErrorMessage(
  error: unknown,
  openerLabel: string,
  t: TFunction
): string {
  const message = error instanceof Error ? error.message : String(error)
  const key = /rex cli was not found/i.test(message)
    ? 'workbench.workspace_opener_rex_cli_missing'
    : /rex server is not available/i.test(message)
      ? 'workbench.workspace_opener_rex_server_unavailable'
      : /workspace target not found/i.test(message)
        ? 'workbench.workspace_opener_target_missing'
        : /rex session activation failed|rex app client is not connected|not accepting actions|remote control/i.test(
              message
            )
          ? 'workbench.workspace_opener_rex_activation_failed'
          : /not installed|not supported|ENOENT|no such file/i.test(message)
            ? 'workbench.workspace_opener_unavailable'
            : 'workbench.workspace_opener_launch_failed'
  return t(key, { name: openerLabel })
}
