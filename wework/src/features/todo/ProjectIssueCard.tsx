import { memo, type ComponentProps } from 'react'
import {
  collaborationTestIds,
  type CollaborationIssue,
  type WorkspaceTaskBinding,
} from '@wegent/collaboration'
import type { RuntimeTaskAddress } from '@/types/api'
import type { CloudLoopItem } from '@/api/deliveries'
import { IssueChangeRequestBadges } from '@/features/change-requests/IssueChangeRequestBadges'
import { runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { findRuntimeTask } from '@/features/workbench/workbenchRuntimeHelpers'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { CloudTodoBoardCard, type CloudTodoBoardTaskBinding } from './CloudTodoBoardCard'
import { workspaceExecutionAddress } from './weworkCollaborationRuntime'
import type { WeworkSharedProjectProps } from './weworkCollaborationTypes'

type Props = Pick<
  ComponentProps<typeof CloudTodoBoardCard>,
  | 'metadata'
  | 'childrenAction'
  | 'display'
  | 'projectChatClient'
  | 'getRuntimeTranscript'
  | 'archiveLabel'
  | 'onOpenRuntimeTask'
> & {
  issue: CollaborationIssue
  projectStore: WeworkSharedProjectProps['project']['project_store']
  userId: WeworkSharedProjectProps['userId']
  runtimeWork?: WeworkSharedProjectProps['runtimeWork']
  runtimeRunningByAddress?: ReadonlyMap<string, boolean>
  taskBindings?: WorkspaceTaskBinding[]
  focused: boolean
  issueChangeRequestMonitor: ComponentProps<typeof IssueChangeRequestBadges>['monitor']
  onOpen(): void
  onDelete?(): void
}

export function ProjectIssueCard({ onOpen, onDelete, onOpenRuntimeTask, ...props }: Props) {
  const open = useStableEvent(onOpen, props.issue.id)
  const archive = useStableEvent(() => onDelete?.(), props.issue.id)
  const openTask = useStableEvent(
    (address: RuntimeTaskAddress) => onOpenRuntimeTask?.(address),
    props.issue.id
  )
  return (
    <Card
      {...props}
      onOpen={open}
      onArchive={archive}
      archiveDisabled={!onDelete}
      onOpenRuntimeTask={onOpenRuntimeTask ? openTask : undefined}
    />
  )
}

const Card = memo(function Card({
  issue,
  projectStore,
  userId,
  runtimeWork,
  runtimeRunningByAddress,
  taskBindings,
  focused,
  issueChangeRequestMonitor,
  onOpen,
  ...cardProps
}: Omit<Props, 'onDelete'> & { onArchive(): void; archiveDisabled: boolean }) {
  const boardTaskBindings = taskBindings?.map(
    binding =>
      ({
        id: binding.id,
        device_id: binding.deviceId,
        task_id: binding.taskId,
        task_title: binding.taskTitle,
        canReadNativeHistory:
          binding.taskUserId > 0 && String(binding.taskUserId) === String(userId),
        running:
          runtimeRunningByAddress?.get(
            runtimeConversationKey({
              deviceId: binding.deviceId,
              taskId: binding.taskId,
            })
          ) ?? false,
        modelSelection: binding.modelSelection,
        executionContext: binding.executionContext,
        runtimeAddress: workspaceExecutionAddress(binding, runtimeWork, issue.id, projectStore),
        runtimeTask: findRuntimeTask(runtimeWork, {
          deviceId: binding.deviceId,
          taskId: binding.taskId,
        }),
      }) as CloudTodoBoardTaskBinding
  )
  return (
    <div className="w-full" data-testid={collaborationTestIds.issue(issue.id)}>
      <CloudTodoBoardCard
        {...cardProps}
        className="project-workbench-card"
        projectStore={projectStore}
        item={
          {
            ...issue,
            project_store: projectStore,
          } as unknown as CloudLoopItem
        }
        taskBindings={boardTaskBindings}
        unread={false}
        onClick={onOpen}
        issueDetailOnly
        progressDisplay={focused ? 'focused' : 'compact'}
        renderBadges={badges => (
          <IssueChangeRequestBadges
            badges={badges}
            monitor={issueChangeRequestMonitor}
            compact
            testId={`cloud-todo-card-badges-${issue.id}`}
          />
        )}
      />
    </div>
  )
})
