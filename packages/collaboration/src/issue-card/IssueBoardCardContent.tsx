import { AlertTriangle, Clock } from "lucide-react";
import {
  CollaborationIssueCardContent,
  type CollaborationIssueCardProps,
} from "./CollaborationIssueCard";
import { IssueCardGoalSummary } from "./IssueCardTaskSummary";
import { issueNeedsExecutionConfiguration } from "./model";
import type { CollaborationTranslate } from "../i18n";
import { Tooltip } from "../controls/Tooltip";
import { executionDisplayStatus } from "../issue-detail/executionStatus";

export function IssueExecutionHint({
  item,
  translate: t,
}: {
  item: CollaborationIssueCardProps["item"];
  translate: CollaborationTranslate;
}) {
  if (item.execution_state === "waiting_approval") {
    return (
      <span
        data-testid={`cloud-todo-card-waiting-approval-${item.id}`}
        className="mt-2 inline-flex w-fit items-center gap-1 text-xs font-medium text-text-secondary"
      >
        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        {t("board.card.execution_awaiting_approval", "等待批准执行")}
      </span>
    );
  }
  if (
    item.status === "in_review" &&
    executionDisplayStatus(item.execution_state) === "running"
  ) {
    return (
      <span
        data-testid={`cloud-todo-card-execution-running-${item.id}`}
        className="mt-2 block text-xs font-medium text-text-secondary"
      >
        {t("board.card.execution_running", "运行中")}
      </span>
    );
  }
  if (!issueNeedsExecutionConfiguration(item)) return null;
  return (
    <span
      data-testid={`cloud-todo-card-needs-execution-config-${item.id}`}
      className="mt-2 inline-flex w-fit items-center gap-1 rounded-md bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-300"
    >
      <AlertTriangle className="h-3.5 w-3.5" />
      {t("board.card.needs_configuration", "待配置")}
    </span>
  );
}

export function IssueBoardCardContent({
  item,
  reference,
  display,
  labels,
  agentNames,
  unread,
  goal,
  translate: t,
}: Pick<
  CollaborationIssueCardProps,
  "item" | "reference" | "display" | "labels" | "agentNames" | "unread"
> & {
  goal?: { bindingId: string | number; objective: string } | null;
  translate: CollaborationTranslate;
}) {
  return (
    <>
      <CollaborationIssueCardContent
        item={item}
        unread={unread}
        reference={reference}
        display={display}
        labels={labels}
        agentNames={agentNames}
        renderAssigneeTooltip={(label, child) => (
          <Tooltip label={label} align="start" className="min-w-0 max-w-full">
            {child}
          </Tooltip>
        )}
        titleTrailing={
          goal?.objective.trim() ? (
            <IssueCardGoalSummary
              itemId={item.id}
              bindingId={goal.bindingId}
              objective={goal.objective}
              compact
              translate={t}
            />
          ) : null
        }
      />
      <IssueExecutionHint item={item} translate={t} />
    </>
  );
}
