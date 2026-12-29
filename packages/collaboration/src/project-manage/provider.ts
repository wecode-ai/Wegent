// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ProjectManageProject } from './types'

export { repositoryProviderConfig } from '../project-create/projectProviderConfig'

export function isLocalExternalBoard(
  project: Pick<ProjectManageProject, 'project_store' | 'task_provider'>
) {
  return (
    project.project_store === 'local' &&
    ['github', 'gitlab', 'dingtalk_aitable'].includes(project.task_provider)
  )
}

export function repositoryAddress(project: ProjectManageProject): string {
  const repository =
    typeof project.provider_config.repository === 'string' ? project.provider_config.repository : ''
  const defaultDomain = project.task_provider === 'github' ? 'github.com' : 'gitlab.com'
  const domain =
    typeof project.provider_config.domain === 'string'
      ? project.provider_config.domain
      : defaultDomain
  return repository ? `https://${domain}/${repository}` : ''
}
