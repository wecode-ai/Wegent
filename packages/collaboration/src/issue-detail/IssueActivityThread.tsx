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
import type { IssueActivityThreadModel } from './issueThreads'
export * from './issueThreads'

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
