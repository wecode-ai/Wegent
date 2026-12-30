import type { ProjectWithTasks } from '@/types/api'

export { isGitWorkspaceProject } from '@wegent/chat-core/project-classification'

export function isWorktreeEligibleProject(project: ProjectWithTasks): boolean {
  return project.config?.mode === 'workspace'
}
