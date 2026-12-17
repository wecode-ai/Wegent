// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react'
import { SearchableSelect } from '../controls/SearchableSelect'
import { createCollaborationTranslator, type CollaborationLocale } from '../i18n'
import { canAccessCollaborationProjectView } from '../permissions'
import type { CollaborationProject } from '../types'
import { platformMessages } from './platformMessages'

export function AgentMarketProjectFilter({
  projects,
  cloudOnly = false,
  locale,
  value,
  onChange,
}: {
  projects: CollaborationProject[]
  cloudOnly?: boolean
  locale: CollaborationLocale
  value: string
  onChange(id: string): void
}) {
  const t = createCollaborationTranslator(locale)
  const messages = platformMessages[locale]
  const options = useMemo(
    () => [
      {
        value: '',
        label: messages.allProjects,
        testId: 'agent-market-project-all',
      },
      ...projects
        .filter(
          project =>
            (!cloudOnly || project.project_store !== 'local') &&
            canAccessCollaborationProjectView(project, 'manage')
        )
        .map(project => ({
          group: messages.projects,
          value: project.id,
          label: project.name,
          description:
            project.project_store === 'local'
              ? messages.localSource
              : project.workspace_context?.name || messages.cloudSource,
          testId: 'agent-market-project-' + project.id,
        })),
    ],
    [projects, messages, cloudOnly]
  )
  if (options.length < 2) return null
  return (
    <SearchableSelect
      testId="agent-market-project"
      accessibleLabel={messages.projects}
      value={value}
      options={options}
      onChange={onChange}
      emptyLabel={t('todo.invite_no_match', '没有匹配的项目')}
      searchTestId="agent-market-project-search"
      groupLimit={30}
      showAllLabel={(_, count) => t('common.more', '更多') + ' (' + count + ')'}
      searchPlaceholder={t('todo.invite_choose_project', '选择项目')}
      density="compact"
      className="max-w-48"
    />
  )
}
