// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import type { ProjectSettingsSection } from './ProjectSettingsShell'
import {
  projectSettingsContentClassName,
  projectSettingsPageClassName,
} from './ProjectSettingsPage'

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
        <div
          className={projectSettingsPageClassName}
          style={{ width: '100%', maxWidth: 'none' }}
          data-testid="collaboration-project-members-page"
        >
          <div className={projectSettingsContentClassName}>
            <h1 className="mb-2 text-lg font-semibold text-text-primary">{group.label}</h1>
            <div data-testid="collaboration-project-agents-page">{agentsContent}</div>
            <div className="mt-6">{membersContent}</div>
          </div>
        </div>
      ),
    },
  ]
}
