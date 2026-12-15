// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import type { ProjectSettingsSection } from './ProjectSettingsShell'
import { projectSettingsContentClassName } from './ProjectSettingsPage'

export function projectAiSettingsGroup(translate: CollaborationTranslate) {
  return {
    id: 'environments',
    label: translate('todo.project_run_arrangements', '运行安排'),
  }
}

export function createProjectParticipantSections({
  agentsContent,
  membersContent,
  testIdPrefix,
  translate,
}: {
  agentsContent: ReactNode
  membersContent: ReactNode
  testIdPrefix: string
  translate: CollaborationTranslate
}): ProjectSettingsSection[] {
  const group = {
    id: 'members',
    label: translate('todo.project_members', '项目成员'),
    testId: `${testIdPrefix}-members`,
  }
  return [
    {
      id: 'agents',
      group,
      label: group.label,
      testId: `${testIdPrefix}-agents`,
      content: (
        <div className="px-5 pb-6 pt-6 text-sm" data-testid="collaboration-project-members-page">
          <div className={projectSettingsContentClassName}>
            <div data-testid="collaboration-project-agents-page">{agentsContent}</div>
            <div className="mt-8">{membersContent}</div>
          </div>
        </div>
      ),
    },
  ]
}
