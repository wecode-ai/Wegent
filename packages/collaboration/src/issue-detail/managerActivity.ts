import type { CollaborationTranslate } from "../i18n";
import {
  executionDisplayStatus,
  type ExecutionDisplayStatus,
} from "./executionStatus";
import { taskExecutionStatusLabel } from "./taskBindingPresentation";

export interface ManagerAssignment {
  assigneeName: string;
  taskTitle: string;
  workflowStageId: string | null;
}

/** Linking an execution to a public discussion must not turn it into a dispatch receipt. */
export function isManagerDiscussionAnchor(metadata: Record<string, unknown>): boolean {
  return (
    metadata.collaboration_turn_start === true ||
    metadata.activity_type === 'manager_status_comment'
  )
}

export function managerAssignments(
  metadata: Record<string, unknown>,
): ManagerAssignment[] {
  if (!Array.isArray(metadata.dispatch_assignments)) return [];
  return metadata.dispatch_assignments.flatMap((assignment) => {
    if (typeof assignment !== "object" || assignment === null) return [];
    const values = assignment as Record<string, unknown>;
    const assigneeName = values.agent_name ?? values.human_user_name;
    const taskTitle = values.task_title;
    if (
      typeof assigneeName !== "string" ||
      !assigneeName.trim() ||
      typeof taskTitle !== "string" ||
      !taskTitle.trim()
    ) {
      return [];
    }
    const workflowStageId =
      typeof values.workflow_stage_id === "string" &&
      values.workflow_stage_id.trim()
        ? values.workflow_stage_id.trim()
        : null;
    return [
      {
        assigneeName: assigneeName.trim(),
        taskTitle: taskTitle.trim(),
        workflowStageId,
      },
    ];
  });
}

export function managerActivityPresentation(
  translate: CollaborationTranslate,
  metadata: Record<string, unknown>,
  state: ExecutionDisplayStatus | "completed",
): { label: string; planning: boolean } {
  if (state === "failed") {
    return {
      label: translate("activity.task_activity_manager_failed"),
      planning: false,
    };
  }
  if (state === "cancelled") {
    return {
      label: translate("activity.task_activity_manager_cancelled"),
      planning: false,
    };
  }
  const display = executionDisplayStatus(state) ?? "unknown";
  if (display === 'unknown') {
    return { label: translate('activity.queue_state_unknown'), planning: false }
  }
  if (display !== "running" && display !== "succeeded") {
    return {
      label: taskExecutionStatusLabel(display, translate),
      planning: false,
    };
  }
  const assignments = managerAssignments(metadata);
  if (assignments.length) {
    return {
      label: assignments
        .map(({ assigneeName, taskTitle }) =>
          translate("activity.task_activity_manager_dispatched", undefined, {
            task: taskTitle,
            assignee: assigneeName,
          }),
        )
        .join(translate("activity.task_activity_manager_assignment_separator")),
      planning: false,
    };
  }
  if (
    display === "succeeded" &&
    metadata.dispatch_role === "manager" &&
    !metadata.activity_type
  ) {
    return {
      label: translate("activity.task_activity_manager_initial_plan_completed"),
      planning: false,
    };
  }
  return {
    label: translate(
      display === "succeeded"
        ? "activity.task_activity_manager_planned"
        : "activity.task_activity_manager_planning",
    ),
    planning: display === "running",
  };
}
