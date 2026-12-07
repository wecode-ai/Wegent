import { usePlatformTaskContinuation } from "../platform-task-continuation";
import {
  CollapsibleRoot,
  CollapsibleTrigger,
  CollapsiblePanel,
} from "../controls/Collapsible";
import { Popover, PopoverContent, PopoverTrigger } from "../controls/Popover";
import { controlPopup } from "../controls/recipes";
import { useCollaborationPortalTheme } from "../theme";
import type { ProjectChatMessage } from "@wegent/chat-core";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  Clock3,
  Copy,
  ExternalLink,
  Hash,
  LoaderCircle,
  LockKeyhole,
  Square,
} from "lucide-react";
import { useState } from "react";
import type { CollaborationTranslate } from "../i18n";
import { Button as ControlButton } from "../markdown/Button";
import { activityClassNames as cn } from "./activityClassNames";
import { activityDisplayBody } from "./activityDisplayBody";
import {
  backendTaskExecution,
  resolveMessageRunStatus,
  type IssueActivityAiState,
} from "./activityMessageUtils";
import { CompositedSpinner } from "./CompositedSpinner";
import { executionDisplayStatus, isExecutionTerminal } from "./executionStatus";
import { IssueActivityContent } from "./IssueActivityContent";
import { IssueActivityMarkdown } from "./IssueActivityMarkdown";
import {
  IssueActivityAvatar,
  IssueActivityMessage,
} from "./IssueActivityPresentation";
import { formatIssueTimestamp, issueActivityTimestamp } from "./issueTimestamp";
import { managerActivityPresentation } from "./managerActivity";
import { Tooltip } from "../controls/Tooltip";

export interface ExecutionTaskSummary {
  title: string;
  stageName: string | null;
  onOpen?: () => void;
}

type TaskExecutionStatusKind =
  | "waiting_approval"
  | "queued"
  | "starting"
  | "waiting_runtime"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped"
  | "unknown"
  | "interrupted";

function taskExecutionStatusKind(status: string): TaskExecutionStatusKind {
  if (status.toLowerCase() === "interrupted") return "interrupted";
  return executionDisplayStatus(status) ?? "unknown";
}

export function IssueExecutionStatusControl({
  translate: t,
  copyText,
  taskId,
  status,
  error,
  note,
  approvalLabel,
}: {
  translate: CollaborationTranslate;
  copyText(text: string): Promise<unknown>;
  taskId: string;
  status: string;
  error?: string | null;
  note?: string | null;
  approvalLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const popoverTheme = useCollaborationPortalTheme();
  const kind = taskExecutionStatusKind(status);
  const labels: Record<TaskExecutionStatusKind, string> = {
    waiting_approval:
      approvalLabel ?? t("activity.queue_state_pending_approval"),
    queued: t("activity.queue_state_queued"),
    starting: t("activity.queue_state_starting"),
    waiting_runtime: t("activity.queue_state_waiting_runtime"),
    running: t("activity.queue_state_running"),
    cancelling: t("activity.queue_state_cancelling"),
    succeeded: t("activity.task_activity_status_succeeded"),
    failed: t("activity.task_activity_status_failed"),
    cancelled: t("activity.queue_state_cancelled"),
    skipped: t("activity.queue_state_skipped"),
    unknown: t("activity.queue_state_unknown"),
    interrupted: t("activity.task_activity_status_interrupted"),
  };
  const label = labels[kind];
  const Icon =
    kind === "succeeded"
      ? CircleCheck
      : kind === "failed"
        ? AlertCircle
        : kind === "cancelled" || kind === "skipped" || kind === "interrupted"
          ? CircleSlash
          : ["waiting_approval", "queued", "waiting_runtime"].includes(kind)
            ? Clock3
            : LoaderCircle;
  const animated = ["starting", "running", "cancelling"].includes(kind);

  const copyDetails = async () => {
    const details = [
      `${t("activity.task_activity_status_label")}: ${label}`,
      error ? `${t("activity.task_activity_error_label")}: ${error}` : null,
      note ? `${t("activity.task_activity_note_label")}: ${note}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    await copyText(details);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="task-detail-execution-status-control">
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip label={label} side="bottom" align="end">
          <PopoverTrigger
            render={
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`cloud-task-activity-execution-status-${taskId}`}
                data-status={kind}
                aria-label={label}
                aria-expanded={open}
                className="task-detail-execution-status-trigger"
              />
            }
          >
            {animated ? (
              <CompositedSpinner icon={Icon} className="h-4 w-4" />
            ) : (
              <Icon className="h-4 w-4" />
            )}
          </PopoverTrigger>
        </Tooltip>
        {open ? (
          <PopoverContent
            {...popoverTheme}
            align="end"
            sideOffset={4}
            collisionPadding={8}
            aria-label={t("activity.task_activity_status_details")}
            data-testid={`cloud-task-activity-execution-details-${taskId}`}
            className={popoverTheme.className + " " + controlPopup + " w-72"}
          >
            <span className="task-detail-execution-status-popover-head">
              <span className="task-detail-execution-status-popover-title">
                {animated ? (
                  <CompositedSpinner icon={Icon} className="h-4 w-4" />
                ) : (
                  <Icon className="h-4 w-4" />
                )}
                {label}
              </span>
              <ControlButton
                variant="unstyled"
                type="button"
                onClick={() => void copyDetails()}
                className="task-detail-execution-copy"
                aria-label={t("activity.task_activity_copy_details")}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copied
                  ? t("activity.task_activity_copied")
                  : t("activity.task_activity_copy")}
              </ControlButton>
            </span>
            {error ? (
              <span
                data-testid={`cloud-task-activity-execution-error-${taskId}`}
                className="task-detail-execution-status-detail is-error"
              >
                <span>{t("activity.task_activity_error_label")}</span>
                <span>{error}</span>
              </span>
            ) : null}
            {note ? (
              <span
                data-testid={`cloud-task-activity-execution-note-${taskId}`}
                className="task-detail-execution-status-detail"
              >
                <span>{t("activity.task_activity_note_label")}</span>
                <span>{note}</span>
              </span>
            ) : null}
            {!error && !note ? (
              <span className="task-detail-execution-status-empty">
                {t("activity.task_activity_no_status_details")}
              </span>
            ) : null}
          </PopoverContent>
        ) : null}
      </Popover>
    </span>
  );
}

export function IssueChatMessage({
  translate: t,
  onOpenUrl,
  onOpenAttachment,
  testId,
  executionTestId,
  executionAliasTestId,
  message,
  memberNames,
  mine,
  compact = false,
  plain = false,
  discussion,
  showInlineExecutionStatus = false,
  agentRole,
  eventOnly = false,
  platformTaskBindings,
  taskAiState,
  executionStatus,
  executionDeviceName,
  taskSummary,
  hideTime = false,
  onOpenExecution,
  allowBackendExecutionFallback = true,
  onStopExecution,
  stopping = false,
  flash = false,
}: {
  translate: CollaborationTranslate;
  onOpenUrl(url: string): void;
  onOpenAttachment?(id: string, filename: string): void;
  testId?: string;
  executionTestId?: string;
  executionAliasTestId?: string;
  message: ProjectChatMessage;
  memberNames?: ReadonlyMap<string, string>;
  mine: boolean;
  compact?: boolean;
  /** Render inside a parent comment card without the outer card border. */
  plain?: boolean;
  discussion?: { unread: boolean; mentioned: boolean };
  showInlineExecutionStatus?: boolean;
  agentRole?: "manager" | "member";
  eventOnly?: boolean;
  platformTaskBindings?: ReadonlyMap<
    number,
    { task_user_id: number; device_id: string }
  >;
  taskAiState?: IssueActivityAiState | null;
  /** Presentation only; never changes comment lifecycle or content. */
  executionStatus?: string;
  /** Human-readable device name for this execution. */
  executionDeviceName?: string | null;
  taskSummary?: ExecutionTaskSummary;
  hideTime?: boolean;
  onOpenExecution?: () => void;
  allowBackendExecutionFallback?: boolean;
  onStopExecution?: () => void;
  stopping?: boolean;
  /** Momentarily highlight this comment, e.g. after a notification opened it. */
  flash?: boolean;
}) {
  const focusAttributes = {
    "data-message-id": message.messageId,
    "data-flash": flash ? "true" : undefined,
  };
  const text = activityDisplayBody(message.content, "");
  const externalProgress =
    typeof message.metadata.externalProgress === "string"
      ? message.metadata.externalProgress
      : null;
  const isAgent = message.sender.type === "agent";
  const isManager = agentRole === "manager";
  const isManagerStatusComment =
    isManager && message.metadata.activity_type === "manager_status_comment";
  const ownerId =
    isAgent && message.sender.id.startsWith("stand-in:")
      ? message.actorUserId
      : undefined;
  const ownerName = ownerId
    ? message.actorDisplayName?.trim() ||
      memberNames?.get(ownerId)?.trim() ||
      `#${ownerId}`
    : undefined;
  const activityAuthor = ownerName
    ? `${ownerName} (${message.sender.name})`
    : message.sender.name;
  const isSubagent = message.metadata.kind === "task_ai_subagent";
  const runId =
    typeof message.metadata.run_id === "string"
      ? message.metadata.run_id
      : null;
  const deviceName = executionDeviceName?.trim() || null;
  const modelName =
    typeof message.metadata.model === "string" ? message.metadata.model : null;
  const runStatus =
    executionStatus ?? resolveMessageRunStatus(taskAiState, message);
  const displayStatus = executionDisplayStatus(runStatus);
  const isStreaming =
    executionStatus === undefined
      ? message.status === "streaming"
      : displayStatus === "running";
  const isSucceeded =
    executionStatus === undefined
      ? message.status === "completed"
      : displayStatus === "succeeded";
  const restrictedTrace = message.traceState === "restricted";
  const backendExecution =
    isAgent && !restrictedTrace ? backendTaskExecution(message) : null;
  const binding = platformTaskBindings?.get(Number(backendExecution?.taskId));
  const continuationUrl = usePlatformTaskContinuation(
    backendExecution?.taskId,
    binding?.task_user_id,
    binding?.device_id,
  );
  const openBackendExecution = backendExecution
    ? () => {
        onOpenUrl(backendExecution.executionUrl);
      }
    : undefined;
  const openExecution = restrictedTrace
    ? undefined
    : (onOpenExecution ??
      (allowBackendExecutionFallback ? openBackendExecution : undefined));
  const stopManagerExecution = isExecutionTerminal(runStatus)
    ? undefined
    : onStopExecution;
  const hasManagerOutput = isSucceeded && text.trim().length > 0;
  if (
    compact &&
    plain &&
    isManager &&
    !isManagerStatusComment &&
    !hasManagerOutput &&
    !message.replyToMessageId
  ) {
    const presentation = managerActivityPresentation(
      t,
      message.metadata,
      displayStatus ?? "unknown",
    );
    return (
      <div
        {...focusAttributes}
        data-testid={testId ?? `cloud-task-manager-event-${message.messageId}`}
        data-activity-sequence={message.sequenceNumber}
        className="flex gap-3 px-3 py-3"
      >
        {presentation.planning ? (
          <LoaderCircle
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-text-muted"
          />
        ) : (
          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-text-muted" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2 text-sm">
            <div className="min-w-0 flex-1">
              <span className="font-medium">{activityAuthor}</span>{" "}
              {presentation.label}
            </div>
            {openExecution || stopManagerExecution ? (
              <div className="flex shrink-0 items-center gap-3">
                {openExecution ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`cloud-task-manager-execution-${message.messageId}`}
                    className="text-xs text-text-muted hover:text-text-primary"
                    onClick={openExecution}
                  >
                    {t("activity.task_activity_view_execution")}
                  </ControlButton>
                ) : null}
                {stopManagerExecution ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`cloud-task-manager-cancel-${message.messageId}`}
                    disabled={stopping}
                    className="text-xs text-text-muted hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-45"
                    onClick={stopManagerExecution}
                  >
                    {stopping
                      ? t("activity.task_activity_stopping_workflow")
                      : t("activity.task_activity_stop_workflow")}
                  </ControlButton>
                ) : null}
              </div>
            ) : null}
          </div>
          <time
            dateTime={issueActivityTimestamp(message)}
            className="text-xs text-text-secondary"
          >
            {formatIssueTimestamp(issueActivityTimestamp(message))}
          </time>
        </div>
      </div>
    );
  }
  if (eventOnly) {
    return (
      <div
        {...focusAttributes}
        className="task-detail-run-event"
        data-testid={`task-activity-run-event-${message.messageId}`}
      >
        <Bot className="h-4 w-4 shrink-0" />
        <span className="min-w-0 truncate">{activityAuthor}</span>
        {isAgent ? (
          <div className="task-detail-thread-execution">
            <ExecutionStatusBadge
              translate={t}
              testId={executionTestId}
              aliasTestId={executionAliasTestId}
              messageId={message.messageId}
              status={runStatus}
              onOpenExecution={openExecution}
              onStopExecution={onStopExecution}
              stopping={stopping}
            />
            {deviceName || runId || modelName ? (
              <CollapsibleRoot>
                <CollapsibleTrigger
                  data-testid={`task-activity-run-details-${message.messageId}`}
                >
                  {t(
                    isSubagent
                      ? "activity.task_activity_subagent_execution"
                      : "activity.task_activity_ai_execution",
                  )}
                </CollapsibleTrigger>
                <CollapsiblePanel className="task-detail-thread-run-metadata">
                  {deviceName ? (
                    <span>{deviceName}</span>
                  ) : runId ? (
                    <span>Run {runId}</span>
                  ) : null}
                  {modelName ? <span>{modelName}</span> : null}
                </CollapsiblePanel>
              </CollapsibleRoot>
            ) : (
              <span>
                {t(
                  isSubagent
                    ? "activity.task_activity_subagent_execution"
                    : "activity.task_activity_ai_execution",
                )}
              </span>
            )}
          </div>
        ) : null}
        <time
          dateTime={message.updatedAt}
          className="task-detail-run-event-time"
        >
          {formatIssueTimestamp(message.updatedAt)}
        </time>
      </div>
    );
  }
  const messageContent =
    plain || isAgent ? (
      <IssueActivityMarkdown
        content={text}
        isStreaming={isStreaming}
        translate={t}
        onOpenAttachment={onOpenAttachment}
      />
    ) : (
      <span className="whitespace-pre-wrap break-words">{text}</span>
    );
  const body = (
    <>
      {externalProgress && !isSucceeded ? (
        <p
          className="mb-2 break-words text-sm text-text-secondary"
          role="status"
          data-testid={`external-agent-progress-${message.messageId}`}
        >
          {externalProgress}
        </p>
      ) : null}
      {text ? (
        <div
          className={cn(
            "min-w-0 text-text-primary",
            compact ? "text-sm leading-6" : "text-chat",
          )}
        >
          {plain ? (
            <IssueActivityContent
              key={message.messageId}
              messageId={message.messageId}
              expandLabel={t("activity.task_activity_expand_content")}
              collapseLabel={t("activity.task_activity_collapse_content")}
            >
              {messageContent}
            </IssueActivityContent>
          ) : (
            messageContent
          )}
        </div>
      ) : message.type === "agent_status" &&
        !backendExecution &&
        (executionStatus === undefined || isStreaming) ? (
        <span className="text-sm text-text-muted">
          {t("activity.project_chat_processing_ellipsis")}
        </span>
      ) : null}
      {isAgent && isStreaming ? (
        <div
          role="status"
          data-testid={`task-activity-working-${message.messageId}`}
          className="mt-2 flex items-center gap-2 text-xs text-text-muted"
        >
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
          {t("activity.project_chat_processing_ellipsis")}
        </div>
      ) : null}
      {isAgent && !compact && isSucceeded ? (
        <span className="mt-1 inline-flex items-center gap-1 text-xs text-text-muted">
          <Check className="h-3 w-3" /> {t("activity.project_chat_completed")}
        </span>
      ) : null}
      {isAgent && !compact && isStreaming ? (
        <span className="mt-1 inline-flex items-center gap-1 text-xs text-text-muted">
          <CompositedSpinner className="h-3 w-3" />
          {t("activity.project_chat_processing")}
        </span>
      ) : null}
      {backendExecution ? (
        <div
          data-testid={`cloud-task-activity-backend-task-${message.messageId}`}
          className="mt-2 flex min-w-0 items-center justify-between gap-3 rounded-lg bg-muted px-2.5 py-2 text-xs"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-text-secondary">
            <Hash className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("activity.task_activity_backend_task", undefined, {
                id: backendExecution.taskId,
              })}
            </span>
          </span>
          {continuationUrl ? (
            <a
              href={continuationUrl}
              data-testid={`cloud-task-activity-continue-in-wework-${message.messageId}`}
              className="inline-flex shrink-0 items-center text-blue-600 hover:underline"
            >
              {t("activity.task_activity_continue_in_wework")}
            </a>
          ) : null}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`cloud-task-activity-open-backend-task-${message.messageId}`}
            onClick={openBackendExecution}
            className="inline-flex shrink-0 items-center gap-1 text-blue-600 hover:underline"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("activity.task_activity_open_in_task_page")}
          </ControlButton>
        </div>
      ) : null}
      {isAgent && !compact && openExecution && !backendExecution ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`cloud-task-activity-open-execution-${message.messageId}`}
          onClick={openExecution}
          className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-text-primary"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t("activity.task_activity_view_execution")}
        </ControlButton>
      ) : null}
    </>
  );
  const avatar = (
    <IssueActivityAvatar
      author={activityAuthor}
      agent={isAgent}
      compact={compact}
      identity={
        discussion && !isAgent
          ? `${message.sender.type}:${message.sender.id}`
          : undefined
      }
    />
  );

  if (compact) {
    if (isAgent && !plain) {
      return (
        <article
          {...focusAttributes}
          data-testid={
            testId ?? `cloud-task-activity-message-${message.messageId}`
          }
          data-side="left"
          className="task-detail-ai-run-card"
        >
          <div className="task-detail-ai-run-header">
            {avatar}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold text-text-primary">
                  {taskSummary?.title ?? activityAuthor}
                </span>
                <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-text-muted">
                  {taskSummary?.stageName ??
                    (isSubagent
                      ? t("activity.task_activity_subagent_execution")
                      : t("activity.task_activity_ai_execution"))}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-text-muted">
                <span>
                  {formatIssueTimestamp(issueActivityTimestamp(message))}
                </span>
                {deviceName ? (
                  <span>{deviceName}</span>
                ) : runId ? (
                  <span>Run {runId.slice(0, 8)}</span>
                ) : null}
                {modelName ? <span>{modelName}</span> : null}
              </div>
            </div>
            <ExecutionStatusBadge
              translate={t}
              testId={executionTestId}
              aliasTestId={executionAliasTestId}
              messageId={message.messageId}
              status={runStatus}
              onOpenExecution={openExecution}
              onStopExecution={onStopExecution}
              stopping={stopping}
            />
          </div>
          <div className="task-detail-ai-run-body">
            {text ? (
              <div
                data-testid={`cloud-task-activity-task-summary-${message.messageId}`}
                className="task-detail-ai-run-summary"
              >
                <IssueActivityMarkdown
                  content={text}
                  isStreaming={isStreaming}
                  translate={t}
                  onOpenAttachment={onOpenAttachment}
                />
              </div>
            ) : null}
            {taskSummary?.onOpen ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`cloud-task-activity-open-task-${message.messageId}`}
                onClick={taskSummary.onOpen}
                className="task-detail-ai-run-open-task"
              >
                {t("activity.task_activity_open_task")}
                <ChevronRight className="h-3.5 w-3.5" />
              </ControlButton>
            ) : null}
          </div>
        </article>
      );
    }

    const inlineExecution = discussion && isAgent && showInlineExecutionStatus;
    return (
      <IssueActivityMessage
        {...focusAttributes}
        author={activityAuthor}
        createdAt={issueActivityTimestamp(message)}
        avatar={avatar}
        hideTime={hideTime}
        metadata={
          isAgent && showInlineExecutionStatus && !inlineExecution ? (
            isManager ? (
              <span
                className="text-xs text-text-muted"
                data-testid={`cloud-task-activity-role-${message.messageId}`}
              >
                {t("activity.task_activity_manager_role")}
              </span>
            ) : null
          ) : isSubagent ? (
            <span className="text-xs text-text-muted">
              {t("activity.task_activity_subagent_execution")}
            </span>
          ) : null
        }
        trailing={
          isAgent && showInlineExecutionStatus && !inlineExecution ? (
            <ExecutionStatusBadge
              translate={t}
              testId={executionTestId}
              aliasTestId={executionAliasTestId}
              messageId={message.messageId}
              status={runStatus}
              onOpenExecution={openExecution}
              onStopExecution={onStopExecution}
              stopping={stopping}
            />
          ) : null
        }
        marks={
          discussion?.mentioned || discussion?.unread ? (
            <>
              {discussion.mentioned ? (
                <span className="task-detail-discussion-mention">
                  {t("activity.issue_discussion_mentioned_you")}
                </span>
              ) : null}
              {discussion.unread ? (
                <span
                  className="task-detail-unread-dot"
                  aria-label={t("activity.issue_discussion_unread")}
                />
              ) : null}
            </>
          ) : null
        }
        data-mentioned={discussion?.mentioned || undefined}
        data-unread={discussion?.unread || undefined}
        data-testid={
          testId ?? `cloud-task-activity-message-${message.messageId}`
        }
        data-activity-sequence={message.sequenceNumber}
        data-side={mine ? "right" : "left"}
        className="task-detail-thread-message"
      >
        <div
          data-testid={
            taskSummary
              ? `cloud-task-activity-task-summary-${message.messageId}`
              : undefined
          }
        >
          {body}
        </div>
        {inlineExecution ? (
          <ExecutionStatusBadge
            translate={t}
            testId={executionTestId}
            aliasTestId={executionAliasTestId}
            messageId={message.messageId}
            status={runStatus}
            summaryTitle={taskSummary?.title ?? message.sender.name}
            summaryTask={taskSummary}
            restricted={restrictedTrace}
            onOpenExecution={
              restrictedTrace
                ? undefined
                : (taskSummary?.onOpen ?? openExecution)
            }
            onStopExecution={restrictedTrace ? undefined : onStopExecution}
            stopping={stopping}
          />
        ) : taskSummary ? (
          <div className="task-detail-thread-task-link">
            {taskSummary.onOpen && !restrictedTrace ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`cloud-task-activity-open-task-${message.messageId}`}
                onClick={taskSummary.onOpen}
                className="task-detail-ai-run-open-task"
              >
                <span
                  data-testid={`cloud-task-activity-task-title-${message.messageId}`}
                >
                  {taskSummary.title}
                </span>
                <ChevronRight className="h-3.5 w-3.5" />
              </ControlButton>
            ) : (
              <span
                data-testid={`cloud-task-activity-task-title-${message.messageId}`}
              >
                {taskSummary.title}
              </span>
            )}
            {taskSummary.stageName ? (
              <span>{taskSummary.stageName}</span>
            ) : null}
          </div>
        ) : null}
      </IssueActivityMessage>
    );
  }

  return (
    <article
      {...focusAttributes}
      data-testid={testId ?? `cloud-task-activity-message-${message.messageId}`}
      data-activity-sequence={message.sequenceNumber}
      data-side={mine ? "right" : "left"}
      className="overflow-hidden rounded-xl border border-border bg-background shadow-sm"
    >
      <header className="flex items-center gap-2.5 border-b border-border/70 px-4 py-3">
        {avatar}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-text-primary">
            {activityAuthor}
          </span>
          <span className="block text-xs text-text-muted">
            {isAgent
              ? t("activity.task_activity_ai_execution")
              : t("activity.task_activity_comment")}
            {isAgent && modelName ? ` · ${modelName}` : ""}
          </span>
        </span>
        {backendExecution ? (
          <ExecutionStatusBadge
            translate={t}
            testId={executionTestId}
            aliasTestId={executionAliasTestId}
            messageId={message.messageId}
            status={runStatus}
            onOpenExecution={openExecution}
          />
        ) : null}
      </header>
      <div className="px-4 py-4">{body}</div>
    </article>
  );
}

function ExecutionStatusBadge({
  translate: t,
  testId,
  aliasTestId,
  messageId,
  status,
  summaryTitle,
  summaryTask,
  restricted,
  onOpenExecution,
  onStopExecution,
  stopping = false,
}: {
  translate: CollaborationTranslate;
  testId?: string;
  aliasTestId?: string;
  messageId: string;
  status: string;
  summaryTitle?: string;
  summaryTask?: ExecutionTaskSummary;
  restricted?: boolean;
  onOpenExecution?: () => void;
  onStopExecution?: () => void;
  stopping?: boolean;
}) {
  const kind = taskExecutionStatusKind(status);
  const terminal = [
    "succeeded",
    "failed",
    "cancelled",
    "skipped",
    "interrupted",
  ].includes(kind);
  const labels: Record<TaskExecutionStatusKind, string> = {
    waiting_approval: t("activity.queue_state_pending_approval"),
    queued: t("activity.queue_state_queued"),
    starting: t("activity.queue_state_starting"),
    waiting_runtime: t("activity.queue_state_waiting_runtime"),
    running: t("activity.queue_state_running"),
    cancelling: t("activity.queue_state_cancelling"),
    succeeded: t("activity.project_chat_completed"),
    failed: t("activity.task_activity_status_failed"),
    cancelled: t("activity.queue_state_cancelled"),
    skipped: t("activity.queue_state_skipped"),
    unknown: t("activity.queue_state_unknown"),
    interrupted: t("activity.task_activity_status_interrupted"),
  };
  const StatusIcon =
    kind === "succeeded"
      ? Check
      : kind === "failed"
        ? AlertCircle
        : kind === "cancelled" || kind === "skipped" || kind === "interrupted"
          ? CircleSlash
          : ["waiting_approval", "queued", "waiting_runtime"].includes(kind)
            ? Clock3
            : LoaderCircle;
  const animated = ["starting", "running", "cancelling"].includes(kind);
  const statusContent = (
    <>
      {animated ? (
        <CompositedSpinner icon={StatusIcon} className="h-3 w-3" />
      ) : (
        <StatusIcon className="h-3 w-3" />
      )}
      {labels[kind]}
    </>
  );

  return (
    <span
      className={cn(
        "task-detail-execution-pill",
        !onOpenExecution && "is-static",
        summaryTitle && "task-detail-discussion-execution",
      )}
      data-testid={aliasTestId}
      data-status={kind}
      onClick={(event) => {
        if (event.target === event.currentTarget) onOpenExecution?.();
      }}
    >
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={
          testId ?? `cloud-task-activity-execution-badge-${messageId}`
        }
        data-status={kind}
        aria-label={
          summaryTitle && onOpenExecution
            ? `${t("activity.issue_execution_view")} · ${summaryTitle} · ${labels[kind]}`
            : labels[kind]
        }
        disabled={!onOpenExecution}
        onClick={onOpenExecution}
        className="task-detail-execution-main"
      >
        {summaryTitle ? (
          <>
            <span
              className="task-detail-discussion-execution-dot"
              aria-hidden="true"
            />
            <span
              className="truncate font-medium"
              title={summaryTitle}
              data-testid={
                summaryTask
                  ? `cloud-task-activity-task-title-${messageId}`
                  : undefined
              }
            >
              {summaryTitle}
            </span>
            <span className="task-detail-discussion-execution-status">
              {labels[kind]}
              {summaryTask?.stageName ? ` · ${summaryTask.stageName}` : null}
            </span>
            {onOpenExecution ? (
              <span
                className="task-detail-discussion-execution-action"
                data-testid={
                  summaryTask?.onOpen
                    ? `cloud-task-activity-open-task-${messageId}`
                    : undefined
                }
              >
                {t("activity.issue_execution_view")}{" "}
                <ChevronRight size={14} aria-hidden="true" />
              </span>
            ) : restricted ? (
              <span className="task-detail-discussion-execution-action">
                <LockKeyhole size={12} aria-hidden="true" />{" "}
                {t("activity.issue_execution_restricted")}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="task-detail-execution-status">
              {statusContent}
            </span>
            <span className="task-detail-execution-hover">
              <ExternalLink className="h-3.5 w-3.5" />
              {t("activity.task_activity_view_execution")}
            </span>
          </>
        )}
      </ControlButton>
      {onStopExecution && !terminal ? (
        <ControlButton
          variant="unstyled"
          type="button"
          disabled={stopping}
          title={t("activity.task_activity_stop_execution")}
          data-testid={`cloud-task-activity-stop-${messageId}`}
          aria-label={t("activity.task_activity_stop_execution")}
          className="task-detail-execution-stop"
          onClick={(event) => {
            event.stopPropagation();
            onStopExecution();
          }}
        >
          {stopping ? (
            <CompositedSpinner className="h-3 w-3" />
          ) : (
            <Square className="h-3 w-3" />
          )}
        </ControlButton>
      ) : null}
    </span>
  );
}
