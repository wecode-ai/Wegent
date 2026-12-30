// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from 'react'
import { projectStatuses } from './board'
import type {
  CollaborationAppProps,
  CollaborationIssueDetailRenderContext,
} from './collaborationAppTypes'
import { collaborationTestIds } from './testIds'
import { IssueDescriptionLoadContext } from './issue-detail/IssueDescriptionLoad'
import { InvitedIssuePanel } from './issue-detail/InvitedIssuePanel'
import { IssueStatusProjects } from './issue-detail/ChildIssueStatus'
import { IssueDetail } from './IssueDetail'
import { canEditCollaborationIssue } from './permissions'
import type { CollaborationAssignment, CollaborationIssue, CollaborationLocation } from './types'
import type { useCollaborationAppState } from './useCollaborationAppState'
import type { CollaborationWorkspaceController } from './workspace-controller'

type DetailInput = Pick<
  CollaborationAppProps,
  'api' | 'host' | 'renderIssueDetail' | 'onCreateTask' | 'normalizePastedFiles'
> &
  Pick<ComponentProps<typeof IssueDetail>, 'messages'> &
  Pick<
    ReturnType<typeof useCollaborationAppState>,
    'issueBoard' | 'setCreateIssueDefaults' | 'setCreateIssueOpen'
  > &
  CollaborationWorkspaceController & {
    translate: import('./i18n').CollaborationTranslate
    openIssue(location: CollaborationLocation & { issueId: string }): void
    onDelete?(issue: CollaborationIssue): void
    issueOpenRequest: { issueId: string; sequence: number } | null
    replaceIssueAssignments(issueId: string, assignments: CollaborationAssignment[]): void
  }

export function renderCollaborationAppIssueDetail(input: DetailInput) {
  const { api, host, commands, state, issueBoard, messages, translate, onCreateTask } = input
  const { selectedIssue: issue, project } = state
  if (!issue || !project || issue.cloud_project_id !== project.id) return null

  const canEdit = canEditCollaborationIssue(issue)
  const context: CollaborationIssueDetailRenderContext = {
    api,
    project,
    issue,
    allIssues: state.issues,
    assignments: state.assignments,
    taskBindings: input.renderIssueDetail
      ? state.taskBindings.filter(binding => binding.issueId === issue.id)
      : [],
    defaultAssistant: host.defaultAssistant,
    commentBoard:
      issueBoard?.issueId === issue.id && issueBoard.projectId === project.id
        ? issueBoard.board
        : undefined,
    onClose() {
      commands.clearSelectedIssue()
      host.navigate({
        projectId: project.id,
        issueId: null,
        view: host.location.view,
      })
    },
    onChange: commands.replaceIssue,
    onRead: commands.confirmIssueRead,
    onOpenRelatedIssue(related) {
      if (!related.cloud_project_id || related.can_view_detail === false) return
      const sameProject = related.cloud_project_id === project.id
      if (!sameProject && related.can_view_detail !== true) return
      input.openIssue({
        projectId: related.cloud_project_id,
        issueId: related.id,
        view: sameProject ? host.location.view : 'board',
      })
    },
    onAddChild: canEdit
      ? () => {
          input.setCreateIssueDefaults({
            status: projectStatuses(project, messages, translate)[0]?.id ?? 'inbox',
            tags: [],
            draftScope: `child:${issue.id}`,
            parent: issue,
          })
          input.setCreateIssueOpen(true)
        }
      : undefined,
    onCreateTask: onCreateTask ? () => onCreateTask(project, issue) : undefined,
    onDelete: canEdit && input.onDelete ? () => input.onDelete?.(issue) : undefined,
  }
  const detail = input.renderIssueDetail ? (
    input.renderIssueDetail(context)
  ) : (
    <IssueDetail
      {...context}
      openRequestKey={
        input.issueOpenRequest?.issueId === issue.id
          ? String(input.issueOpenRequest.sequence)
          : undefined
      }
      comments={state.comments}
      executions={state.executions}
      members={state.members}
      agents={state.agents}
      messages={messages}
      translate={translate}
      normalizePastedFiles={input.normalizePastedFiles}
      onCommentsChange={comments => commands.replaceComments(issue.id, comments)}
      onAssignmentsChange={assignments => {
        commands.replaceAssignments(issue.id, assignments)
        input.replaceIssueAssignments(issue.id, assignments)
      }}
      onConflict={commands.refreshSelectedIssue}
      onError={() => commands.reportError(messages.saveFailed)}
    />
  )
  return <IssueStatusProjects projects={state.projects}>{detail}</IssueStatusProjects>
}

export function renderInvitedIssueDetail({
  api,
  host,
  state: { comments, assignments },
  commands,
  messages,
  translate,
  selectedIssue,
  descriptionLoad,
}: Pick<DetailInput, 'api' | 'host' | 'state' | 'commands' | 'messages' | 'translate'> & {
  selectedIssue: CollaborationIssue
  descriptionLoad: ComponentProps<typeof IssueDescriptionLoadContext.Provider>['value']
}) {
  return (
    <InvitedIssuePanel
      key={selectedIssue.id}
      issue={selectedIssue}
      requestedIssueId={host.location.issueId}
      onViewed={host.onInvitedIssueViewed}
      className="collaboration-app collaboration-app-project issue-drawer-workspace"
      data-testid={collaborationTestIds.root}
    >
      <IssueDescriptionLoadContext.Provider value={descriptionLoad}>
        <IssueDetail
          api={api}
          issue={selectedIssue}
          allIssues={[selectedIssue]}
          comments={comments}
          assignments={assignments}
          messages={messages}
          translate={translate}
          onClose={() => {
            commands.clearSelectedIssue()
            host.navigate({
              ...host.location,
              projectId: null,
              issueId: null,
            })
          }}
          onChange={commands.replaceIssue}
          onRead={commands.confirmIssueRead}
          onCommentsChange={next => commands.replaceComments(selectedIssue.id, next)}
          onConflict={async () => {
            await commands.loadSelectedIssue(selectedIssue.id)
          }}
          onError={() => commands.reportError(messages.loadFailed)}
        />
      </IssueDescriptionLoadContext.Provider>
    </InvitedIssuePanel>
  )
}
