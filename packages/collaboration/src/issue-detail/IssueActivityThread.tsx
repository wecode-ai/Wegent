import {
  CollapsibleRoot,
  CollapsibleTrigger,
  CollapsiblePanel,
} from "../controls/Collapsible";
import { useState, type HTMLAttributes, type ReactNode } from "react";
import type { ProjectChatMessage } from "@wegent/chat-core";
import { formatIssueTimestamp } from "./issueTimestamp";
import { IssueActivityAvatar, IssueActivityCard } from "./IssueActivityPresentation";
import { issueActivitySender } from "./activityMessageUtils";
import { publicExecutionReplyText } from "./activityDisplayBody";

export interface IssueActivityThreadModel<T> {
  root: T;
  replies: T[];
  displayReplies?: T[];
}

/** Keep discussions in place while execution cards follow their own lifecycle. */
export function groupIssueTimelineThreads(
  messages: ProjectChatMessage[],
): IssueActivityThreadModel<ProjectChatMessage>[] {
  const publishedResults = new Set<string>();
  const startsByActivity = new Map<string, ProjectChatMessage>();
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  for (const message of messages) {
    const activityId = message.metadata.collaboration_execution_activity_id;
    if (typeof activityId !== "string") continue;
    const activity = byId.get(activityId);
    const address = message.runtimeAddress;
    if (
      !activity ||
      activity === message ||
      activity.projectId !== message.projectId ||
      !message.taskId ||
      activity.taskId !== message.taskId ||
      activity.sender.type !== "agent" ||
      message.sender.type !== "agent" ||
      activity.sender.id !== message.sender.id ||
      (message.traceRef && message.traceRef !== activity.traceRef) ||
      (address &&
        (address.deviceId !== activity.runtimeAddress?.deviceId ||
          address.taskId !== activity.runtimeAddress?.taskId))
    )
      continue;
    if (message.metadata.collaboration_turn_start === true) {
      startsByActivity.set(activityId, message);
      continue;
    }
    if (
      message.metadata.collaboration_turn_output === true ||
      message.content === (publicExecutionReplyText(activity) ?? activity.content)
    ) {
      publishedResults.add(activityId);
    }
  }
  const movedActivities = new Map<string, string>();
  const startExecutions = new Map<string, ProjectChatMessage>();
  for (const [activityId, start] of startsByActivity) {
    const activity = byId.get(activityId);
    if (activity) {
      movedActivities.set(activityId, start.messageId);
      startExecutions.set(start.messageId, activity);
    }
  }
  const timeline = messages
    .filter(
      (message) =>
        !movedActivities.has(message.messageId) &&
        (message.type !== "agent_status" ||
          message.metadata.collaboration_guidance !== true),
    )
    .map((message) => {
      const execution = startExecutions.get(message.messageId);
      if (execution) {
        const address = execution.runtimeAddress;
        const sourceTraceState =
          execution.traceState === "available" &&
          (!address?.deviceId || !address.taskId)
            ? "history-unavailable"
            : execution.traceState;
        const traceState =
          message.traceState === "restricted"
            ? message.traceState
            : (sourceTraceState ?? message.traceState);
        return {
          ...message,
          // Preserve the discussion anchor and its reply target. Only the
          // linked execution can supply a run state or a task navigation ID.
          content: "",
          traceRef: execution.traceRef,
          traceState,
          runtimeAddress:
            traceState === "restricted" || traceState === "history-unavailable"
              ? null
              : address,
          status: execution.status,
          metadata: {
            ...message.metadata,
            execution_id: execution.metadata.execution_id,
            dispatch_role: execution.metadata.dispatch_role,
            activity_type: execution.metadata.activity_type,
            run_status: execution.metadata.run_status,
            workflow_task_title: execution.metadata.workflow_task_title,
          },
        };
      }
      const root = movedActivities.get(message.rootMessageId ?? "");
      const parent = movedActivities.get(message.replyToMessageId ?? "");
      // A successful comment write says nothing about the corresponding task.
      // The execution and the anchor can arrive on different pages or sockets.
      if (message.sender.type === 'agent' && message.metadata.collaboration_turn_start === true) {
        return {
          ...message,
          content: '',
          status: 'pending' as const,
          metadata: { ...message.metadata, run_status: 'unknown' },
          rootMessageId: root ?? message.rootMessageId,
          replyToMessageId: parent ?? message.replyToMessageId,
        }
      }
      const publicReply = publicExecutionReplyText(message);
      const mirrored = publishedResults.has(message.messageId);
      if (!root && !parent && !mirrored) return message;
      return {
        ...message,
        content: mirrored ? "" : message.content,
        metadata:
          mirrored && publicReply !== undefined
            ? { ...message.metadata, public_execution_reply: "" }
            : message.metadata,
        rootMessageId: root ?? message.rootMessageId,
        replyToMessageId: parent ?? message.replyToMessageId,
      };
    });
  return groupIssueActivityThreads(timeline).flatMap((thread) => {
    if (thread.root.sender.type !== "user") return [thread];
    const discussion = {
      root: thread.root,
      replies: thread.replies,
      displayReplies: [] as ProjectChatMessage[],
    };
    const cards: IssueActivityThreadModel<ProjectChatMessage>[] = [discussion];
    const parents = new Map<
      string,
      IssueActivityThreadModel<ProjectChatMessage>
    >([[thread.root.messageId, discussion]]);
    for (const message of thread.replies) {
      const parent = parents.get(message.replyToMessageId ?? "") ?? discussion;
      if (
        message.sender.type === "agent" &&
        message.metadata.execution_dispatch !== "comment_only" &&
        parent === discussion
      ) {
        const execution = {
          root: message,
          replies: [] as ProjectChatMessage[],
        };
        cards.push(execution);
        parents.set(message.messageId, execution);
      } else {
        if (parent === discussion) discussion.displayReplies.push(message);
        else parent.replies.push(message);
        parents.set(message.messageId, parent);
      }
    }
    return cards;
  });
}

/** Resolve roots before replies so snapshot/event arrival order cannot split a thread. */
export function groupIssueActivityThreads<
  T extends {
    messageId: string;
    rootMessageId?: string | null;
    sequenceNumber: number;
  },
>(messages: T[]): IssueActivityThreadModel<T>[] {
  const ordered = [...messages].sort(
    (a, b) => a.sequenceNumber - b.sequenceNumber,
  );
  const roots = new Map<string, IssueActivityThreadModel<T>>();
  for (const message of ordered) {
    if (!message.rootMessageId || message.rootMessageId === message.messageId) {
      roots.set(message.messageId, { root: message, replies: [] });
    }
  }
  for (const message of ordered) {
    if (!message.rootMessageId || message.rootMessageId === message.messageId)
      continue;
    const thread = roots.get(message.rootMessageId);
    if (thread) thread.replies.push(message);
    else roots.set(message.rootMessageId, { root: message, replies: [] });
  }
  return [...roots.values()].sort(
    (a, b) => a.root.sequenceNumber - b.root.sequenceNumber,
  );
}

export function IssueActivityThread({
  thread,
  renderMessage,
  rootActions,
  composer,
  variant = "card",
  events,
  eventLabel,
  eventTestId,
  repliesTestId,
  replyDisclosure,
  cardAttributes,
}: {
  thread: IssueActivityThreadModel<ProjectChatMessage>;
  renderMessage(message: ProjectChatMessage, root: boolean): ReactNode;
  rootActions?: ReactNode;
  composer?: ReactNode;
  variant?: "card" | "timeline";
  events?: ReactNode;
  eventLabel?: string;
  eventTestId?: string;
  repliesTestId?: string;
  replyDisclosure?: { label: string; reveal?: boolean; revealRevision?: number; onOpen?: () => void };
  cardAttributes?: HTMLAttributes<HTMLElement> & {
    "data-testid"?: string;
    "data-activity-at"?: string;
  };
}) {
  const replies = thread.displayReplies ?? thread.replies;
  const rootId = thread.root.messageId;
  const reveal = Boolean(replyDisclosure?.reveal);
  const revision = replyDisclosure?.revealRevision;
  const [previousReveal, setPreviousReveal] = useState({ reveal, revision });
  const [repliesOpen, setRepliesOpen] = useState(reveal || revision !== undefined);
  if (previousReveal.reveal !== reveal || previousReveal.revision !== revision) {
    setPreviousReveal({ reveal, revision });
    if (
      (reveal && !previousReveal.reveal) ||
      (revision !== undefined && revision !== previousReveal.revision)
    ) {
      setRepliesOpen(true);
    }
  }
  const replyRows =
    replies.length > 0 ? (
      <div
        className="task-detail-comment-replies"
        data-testid={repliesTestId ?? `cloud-task-activity-replies-${rootId}`}
      >
        {replies.map((reply) => renderMessage(reply, false))}
      </div>
    ) : null;
  return (
    <div
      className={
        variant === "timeline"
          ? "task-detail-thread is-timeline"
          : "task-detail-thread"
      }
    >
      <IssueActivityCard
        data-testid={`cloud-task-activity-card-${rootId}`}
        data-has-replies={replies.length > 0 ? "true" : undefined}
        {...cardAttributes}
      >
        <div className="task-detail-comment-root">
          {renderMessage(thread.root, true)}
          {rootActions}
        </div>
        {replyDisclosure && replies.length > 0 ? (
          <CollapsibleRoot
            open={repliesOpen}
            onOpenChange={(open) => {
              setRepliesOpen(open);
              if (open) replyDisclosure.onOpen?.();
            }}
          >
            <CollapsibleTrigger
              className="desktop-issue-reply-trigger [&>.collapsible-chevron]:hidden"
              data-testid={`issue-thread-show-replies-${rootId}`}
              data-activity-collapsed-first-sequence={
                repliesOpen ? undefined : replies[0].sequenceNumber
              }
              data-activity-collapsed-last-sequence={
                repliesOpen ? undefined : replies[replies.length - 1].sequenceNumber
              }
            >
              <span className="desktop-issue-reply-avatars" aria-hidden="true">
                {[
                  ...new Map(
                    replies.slice(-4).map((reply) => {
                      const author = issueActivitySender(reply, "");
                      return [author.key, { ...author, agent: reply.sender.type === "agent" }] as const;
                    }),
                  ).values(),
                ].map((sender) => (
                  <IssueActivityAvatar
                    key={sender.key}
                    author={sender.label}
                    agent={sender.agent}
                  />
                ))}
              </span>
              <span>{replyDisclosure.label}</span>
              <time dateTime={replies[replies.length - 1].createdAt}>
                {formatIssueTimestamp(replies[replies.length - 1].createdAt)}
              </time>
            </CollapsibleTrigger>
            <CollapsiblePanel>{replyRows}</CollapsiblePanel>
          </CollapsibleRoot>
        ) : replyRows}
        {composer}
      </IssueActivityCard>
      {events ? (
        <CollapsibleRoot className="task-detail-run-events" defaultOpen>
          <CollapsibleTrigger data-testid={eventTestId}>
            {eventLabel}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div>{events}</div>
          </CollapsiblePanel>
        </CollapsibleRoot>
      ) : null}
    </div>
  );
}
