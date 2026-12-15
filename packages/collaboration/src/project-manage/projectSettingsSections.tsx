// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { ArrowLeft } from 'lucide-react'
import { useContext, type ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { ProjectSettingsSection } from './ProjectSettingsShell'
import { projectSettingsContentClassName } from './ProjectSettingsPage'
import { ProjectRosterContext } from './projectRunSettingsContext'

function TeamSettings({ children }: { children: ReactNode }) {
  const roster = useContext(ProjectRosterContext)
  return (
    <div className="px-5 pb-6 pt-6 text-sm" data-testid="collaboration-project-groups-page">
      <div className={projectSettingsContentClassName}>
        {roster && !roster.teamId && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mb-4 gap-1"
            data-testid={roster.rosterTestId}
            onClick={roster.openRoster}
          >
            <ArrowLeft aria-hidden="true" />
            {roster.rosterTitle}
          </Button>
        )}
        {children}
      </div>
    </div>
  )
}

export function projectAiSettingsGroup(translate: CollaborationTranslate) {
  return {
    id: 'environments',
    label: translate('todo.project_run_arrangements', '运行安排'),
  }
}

export function createProjectParticipantSections({
  agentsContent,
  groupsContent,
  membersContent,
  testIdPrefix,
  translate,
}: {
  agentsContent: ReactNode
  groupsContent: ReactNode
  membersContent: ReactNode
  testIdPrefix: string
  translate: CollaborationTranslate
}): ProjectSettingsSection[] {
  const group = {
    id: 'members',
    label: translate('todo.project_members', '项目成员'),
    testId: `${testIdPrefix}-members`,
  }
  // The members and agents routes share one roster. Groups own a separate
  // editor so its requests and retained drafts follow the active page.
  return [
    {
      id: 'agents',
      group,
      agentSettings: agentsContent,
      label: group.label,
      testId: `${testIdPrefix}-agents`,
      content: (
        <div className="px-5 pb-6 pt-6 text-sm" data-testid="collaboration-project-members-page">
          <div className={projectSettingsContentClassName}>
            <div data-testid="collaboration-project-agents-page">{agentsContent}</div>
            <div className="mt-6 border-t border-border pt-6">{membersContent}</div>
          </div>
        </div>
      ),
    },
    {
      id: 'groups',
      group,
      label: translate('todo.project_team_roles', '团队分工'),
      testId: `${testIdPrefix}-groups`,
      content: <TeamSettings>{groupsContent}</TeamSettings>,
    },
  ]
}
