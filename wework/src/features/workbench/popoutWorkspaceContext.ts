import type { ProjectExecutionMode } from '@/types/api'

export function getPopoutComposerPlaceholder(
  projectName: string | null | undefined,
  executionMode: ProjectExecutionMode
):
  | { key: 'workbench.popout_projectless_placeholder' }
  | {
      key:
        | 'workbench.popout_current_workspace_placeholder'
        | 'workbench.popout_worktree_placeholder'
      values: { project: string }
    } {
  if (!projectName) {
    return { key: 'workbench.popout_projectless_placeholder' }
  }
  return {
    key:
      executionMode === 'git_worktree'
        ? 'workbench.popout_worktree_placeholder'
        : 'workbench.popout_current_workspace_placeholder',
    values: { project: projectName },
  }
}
