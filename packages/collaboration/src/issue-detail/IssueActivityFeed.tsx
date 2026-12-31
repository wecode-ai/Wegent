import { ArrowLeft, ArrowDownUp, Hash, MessageSquareText } from "lucide-react";
import { createContext, useContext, useState, type ReactNode, type Ref } from 'react'
import type { CollaborationTranslate } from "../i18n";
import { activityClassNames as cn } from "./activityClassNames";
import { CompositedSpinner } from "./CompositedSpinner";
import { useIssueComposerViewport } from "./useIssueComposerViewport";
import { Button as ControlButton } from '../markdown/Button'

export function IssueCollapsedActivity({
  firstSequence,
  lastSequence,
  label,
  onExpand,
  testIdSuffix = '',
}: {
  firstSequence?: number
  lastSequence?: number
  label: string
  onExpand(): void
  testIdSuffix?: string
}) {
  return (
    <div
      className="my-3 flex items-center gap-3"
      data-testid={`issue-collapsed-activity${testIdSuffix}`}
      data-activity-collapsed-first-sequence={firstSequence}
      data-activity-collapsed-last-sequence={lastSequence}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={`issue-expand-activity${testIdSuffix}`}
        onClick={onExpand}
        className="min-h-11 shrink-0 rounded-lg border border-border px-3 text-sm text-text-secondary transition-colors hover:bg-muted hover:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/30 md:min-h-8"
      >
        {label}
      </ControlButton>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  )
}

const NewestFirst = createContext(false)

export function useNewestActivityFirst() {
  return useContext(NewestFirst)
}

export function IssueActivityItems<T>({
  items,
  children,
}: {
  items: readonly T[]
  children: (item: T) => ReactNode
}) {
  const newestFirst = useNewestActivityFirst()
  return items.map((item, index) =>
    children(newestFirst ? items[items.length - 1 - index] : item)
  )
}

/** Desktop activity layout; hosts supply records, execution controls and composers. */
export function IssueActivityFeed({
  mode = "linear",
  testId,
  listTestId,
  listRef,
  onOrderChange,
  translate: t,
  count,
  loading,
  emptyDescription,
  error,
  tools,
  history,
  discussion = false,
  threadBack,
  discussionTotal = count,
  discussionUnread = 0,
  onMarkDiscussionRead,
  markingDiscussionRead = false,
  showWhenEmpty = false,
  beforeComposer,
  composer,
  children,
}: {
  mode?: "linear" | "rail" | "document";
  testId: string;
  listTestId: string;
  listRef?: Ref<HTMLDivElement>;
  onOrderChange?(): void
  translate: CollaborationTranslate;
  count: number;
  loading: boolean;
  emptyDescription: string;
  error?: string | null;
  tools?: ReactNode;
  history?(readRef?: Ref<HTMLDivElement>): ReactNode;
  discussion?: boolean;
  threadBack?: { ref?: Ref<HTMLButtonElement>; onClick(): void }
  discussionTotal?: number;
  discussionUnread?: number;
  onMarkDiscussionRead?: () => void;
  markingDiscussionRead?: boolean;
  showWhenEmpty?: boolean;
  beforeComposer?: ReactNode;
  composer: ReactNode;
  children: ReactNode;
}) {
  const [activityNewestFirst, setNewestFirst] = useState(true)
  const newestFirst = discussion ? !threadBack : activityNewestFirst
  const rail = mode === "rail";
  const linear = mode === "linear";
  const compact = rail || linear;
  const hideDiscussion =
    discussion && discussionTotal === 0 && !showWhenEmpty && !loading && !error;
  const composerRef = useIssueComposerViewport(linear);
  const composerFooter = (
    <footer
      ref={composerRef}
      className={cn(
        rail && "shrink-0 border-t border-border bg-background px-[18px] py-3",
        linear && "task-detail-comment-bar",
        !compact && "pt-2",
      )}
    >
      {beforeComposer}
      {composer}
    </footer>
  );
  const feed = (
      <section
        hidden={hideDiscussion}
        data-testid={testId}
        data-discussion={discussion || undefined}
        className={cn(
          rail && "flex h-full min-h-0 flex-col max-md:block",
          linear && "task-detail-comments",
          !compact && "mt-8 border-t border-border pt-6",
        )}
      >
        <header
          className={cn(
            "flex min-h-8 items-center gap-3",
            rail && "shrink-0 bg-muted/40 px-[18px] pb-[10px] pt-[14px]",
            linear && "task-detail-comments-head",
          )}
        >
          <span
            className={cn(
              "flex h-7 w-7 items-center justify-center rounded-lg bg-muted text-text-secondary",
              compact && "hidden",
            )}
          >
            <Hash className="h-4 w-4" />
          </span>
          {threadBack ? (
            <ControlButton
              variant="unstyled"
              type="button"
              className="inline-flex min-h-7 items-center gap-1 rounded-md text-sm font-medium text-text-primary hover:bg-muted max-md:min-h-11"
              data-testid="issue-discussion-back"
              ref={threadBack.ref}
              onClick={threadBack.onClick}
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
              {t('activity.issue_discussion_back')}
            </ControlButton>
          ) : (
            <span className="min-w-0">
              <span
                className={cn(
                  "block font-semibold text-text-primary",
                  compact ? "text-base" : "text-sm",
                )}
              >
                {t(discussion ? "activity.issue_discussion" : "activity.task_activity_title")}
              </span>
            </span>
          )}
          {compact && (discussion ? discussionTotal : count) > 0 ? (
            <span className="text-sm tabular-nums text-text-secondary">
              {t("activity.task_activity_count", undefined, {
                count: discussion ? discussionTotal : count,
              })}
            </span>
          ) : null}
          {discussion && discussionTotal > 0 ? (
            <span className="shrink-0 border-s border-border ps-2 text-xs text-text-muted">
              {t(newestFirst ? 'activity.task_activity_newest_first' : 'activity.task_activity_chronological')}
            </span>
          ) : null}
          {discussion && discussionUnread > 0 ? (
            <span className="shrink-0 text-xs text-focus">
              {t("activity.issue_discussion_unread_count", undefined, { count: discussionUnread })}
            </span>
          ) : null}
          {discussion && discussionUnread > 0 && onMarkDiscussionRead ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-discussion-mark-read"
              disabled={markingDiscussionRead}
              onClick={onMarkDiscussionRead}
              className="inline-flex min-h-7 shrink-0 items-center rounded-md px-1.5 text-xs text-text-secondary transition-colors hover:bg-muted hover:text-text-primary disabled:opacity-50 max-md:min-h-11"
            >
              {t("activity.issue_discussion_mark_read")}
            </ControlButton>
          ) : null}
          <span className="flex-1" />
          {!discussion ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-activity-sort"
              onClick={() => {
                setNewestFirst(current => !current)
                onOrderChange?.()
              }}
              className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary max-md:min-h-11"
            >
              <ArrowDownUp aria-hidden="true" className="h-3.5 w-3.5" />
              {t(newestFirst ? 'activity.task_activity_newest_first' : 'activity.task_activity_chronological')}
            </ControlButton>
          ) : null}
          <div className="task-detail-activity-tools">{tools}</div>
        </header>
        <div
          ref={hideDiscussion ? undefined : listRef}
          data-testid={listTestId}
          data-newest-first={newestFirst}
          className={cn(
            rail && "min-h-0 flex-1 overflow-y-auto px-[18px] pb-4 pt-0.5",
            linear && "task-detail-comments-list",
            !compact && "min-h-48 py-3",
          )}
        >
          {error ? <p role="alert">{error}</p> : null}
          {loading && discussion ? (
            <div role="status" className="space-y-5">
              <span className="sr-only">{t("activity.project_chat_loading")}</span>
              {[0, 1].map(row => (
                <div key={row} className="flex items-start gap-2.5">
                  <div className="desktop-issue-skeleton size-6 rounded-full" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="desktop-issue-skeleton h-3 w-24" />
                    <div className="desktop-issue-skeleton h-4 w-10/12" />
                  </div>
                </div>
              ))}
            </div>
          ) : loading ? (
            <div
              role="status"
              className="flex min-h-48 items-center justify-center text-sm text-text-secondary"
            >
              <CompositedSpinner className="mr-2 h-4 w-4" />
              {t("activity.project_chat_loading")}
            </div>
          ) : count === 0 && discussion ? (
            <p className="py-6 text-center text-sm text-text-secondary">{t("activity.issue_discussion_no_match")}</p>
          ) : count === 0 ? (
            <div className="flex min-h-48 flex-col items-center justify-center text-center">
              <MessageSquareText className="h-8 w-8 text-text-secondary" />
              <p className="mt-3 text-sm font-medium text-text-primary">
                {t("activity.task_activity_empty")}
              </p>
              <p className="mt-1 max-w-sm text-xs leading-5 text-text-secondary">
                {emptyDescription}
              </p>
            </div>
          ) : (
            <NewestFirst.Provider value={newestFirst}>{children}</NewestFirst.Provider>
          )}
        </div>
        {!linear ? composerFooter : null}
      </section>
  )
  return (
    <>
      {feed}
      {history?.(hideDiscussion ? listRef : undefined)}
      {linear ? composerFooter : null}
    </>
  );
}
