// @vitest-environment jsdom
import { act } from "react";
import { setupEditorTestRoot } from "../test/setupEditorTestRoot";
import { describe, expect, it, vi } from "vitest";
import type { ProjectChatClient, ProjectChatMessage } from "@wegent/chat-core";
import { createCollaborationTranslator } from "../i18n";
import {
  groupIssueActivityThreads,
  IssueActivityThread,
  groupIssueTimelineThreads,
} from "./IssueActivityThread";
import { IssueQuestions, type IssueQuestion } from './IssueQuestions'
import { issueDiscussionCards } from './issueDiscussionCards'
import { collapsedIssueActivity, indexDiscussionExecutions, issueActivityTimeline } from './issueActivityTimeline'
import { IssueProjectChatThread } from "./IssueProjectChatThread";
import { IssueActivityMarkdown } from "./IssueActivityMarkdown";
import { IssueChatMessage } from "./IssueChatMessage";
import {
  backendTaskExecution,
  resolveMessageRunStatus,
} from "./activityMessageUtils";
import {
  mergeIssueChatMessages,
  useIssueProjectChat,
} from "./useIssueProjectChat";

const translate = createCollaborationTranslator("zh-CN");
const message: ProjectChatMessage = {
  messageId: "root",
  projectId: "project",
  taskId: "issue",
  sequenceNumber: 1,
  sender: { type: "agent", id: "bot", name: "Codex" },
  type: "text",
  content: "Run `pwd`\n\n3. **Check** the output\n4. Done",
  metadata: { run_status: "succeeded" },
  status: "completed",
  createdAt: "2026-09-17T00:00:00Z",
  updatedAt: "2026-09-17T00:00:00Z",
};

describe("shared Issue threads", () => {
  const view = setupEditorTestRoot();

  it('preserves focus on the assignment control when a question changes groups', () => {
    const render = (recipient: number | null) => view.renderSync(
      <IssueQuestions locale="en" viewerId={7} onAnswer={vi.fn()} onLocate={vi.fn()}
        renderAssignment={() => <button>Assign</button>}
        requests={[{
          id: 'q', project_id: 'project', issue_id: 'issue', root_comment_id: 'root',
          runtime_device_id: 'device', runtime_task_id: 'task', item_id: 'native',
          question: 'Choose a scope', recipient_user_id: recipient, recipient_name: null,
          blocks_progress: true, status: 'pending', version: 1,
          created_at: message.createdAt, updated_at: message.createdAt,
        }]} />,
    )
    render(null)
    const control = Array.from(view.container.querySelectorAll('button')).find(el => el.textContent === 'Assign')!
    control.focus()
    render(7)
    expect(view.container.textContent).toContain('Needs my input')
    expect(document.activeElement).toBe(control)
    render(9)
    expect(document.activeElement).toBe(control)
  })

  it('retains choices and notes through collapse and submits them once to the owning thread', async () => {
    const question: IssueQuestion = {
      coordination: true, id: 'q', root_comment_id: 'root', question: 'What to test?',
      questions: [{ id: 'q', question: 'What to test?', question_context: 'Technical plan', multi_select: true,
        options: [{ label: 'Auth', value: 'auth_scope' }, { label: 'Limits' }] }],
      recipient_user_id: 7, can_reply: true, blocks_progress: true,
      created_at: message.createdAt, status: 'pending', version: 1,
    }
    const answer = vi.fn(async () => {})
    view.renderSync(
      <IssueQuestions requests={[question]} locale="en"
        onAnswer={answer} onLocate={() => {}} />,
    )
    const click = (id: string) => act(() =>
      view.container.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!.click())
    const context = view.queryByTestId('issue-question-context-q')!
    expect(context.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('legend')!.textContent).toContain('What to test?')
    click('issue-question-context-q')
    expect(context.getAttribute('aria-expanded')).toBe('true')
    expect(view.container.textContent).toContain('Technical plan')
    click('request-user-input-option-q-0')
    click('request-user-input-option-q-1')
    const input = view.container.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Staging only')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click('issue-question-toggle-q')
    click('issue-question-toggle-q')
    const submit = view.queryByTestId<HTMLButtonElement>('request-user-input-submit-button')!
    await act(async () => {
      submit.click()
      submit.click()
    })
    expect(answer).toHaveBeenCalledTimes(1)
    expect(answer).toHaveBeenCalledWith(question, 'auth_scope\nLimits\nStaging only')
    expect(submit.disabled).toBe(true)
  })

  it.each([
    ["pending_approval", "等待审批"],
    ["queued", "排队中"],
    ["waiting_runtime", "等待设备或模型配置"],
    ["cancelled", "已停止任务规划"],
  ])(
    "shows the actual manager execution state %s without a planning spinner",
    (status, label) => {
      view.renderSync(
        <IssueChatMessage
          message={message}
          compact
          plain
          agentRole="manager"
          executionStatus={status}
          translate={translate}
          onStopExecution={() => {}}
          onOpenAttachment={() => {}}
          onOpenUrl={() => {}}
        />,
      );
      expect(view.container.textContent).toContain(label);
      expect(view.container.textContent).not.toContain("正在规划任务");
      expect(view.container.querySelector(".animate-spin")).toBeNull();
      expect(Boolean(view.queryByTestId('cloud-task-manager-cancel-root'))).toBe(
        status !== 'cancelled'
      );
    },
  );

  it.each(["available", "restricted"] as const)(
    "shows the public Issue result with %s native history",
    (traceState) => {
      const open = vi.fn();
      const reply = {
        ...message,
        traceState,
        runtimeAddress: { deviceId: "execution-device", taskId: "execution-task" },
        content: "",
        metadata: { public_execution_reply: "Published Issue result" },
      };
      view.renderSync(
        <IssueProjectChatThread
          thread={{ root: reply, replies: [] }}
          canComment={false}
          send={vi.fn()}
          translate={translate}
          executionsById={new Map()}
          requireNativeHistoryGrant
          onOpenExecution={open}
        />,
      );
      expect(view.container.textContent).toContain("Published Issue result");
      const badge = view.queryByTestId<HTMLButtonElement>(
        'cloud-task-activity-execution-badge-root'
      )!;
      expect(badge.disabled).toBe(traceState === "restricted");
      act(() => badge.click());
      expect(open).toHaveBeenCalledTimes(traceState === "available" ? 1 : 0);
    },
  );

  it('renders replies independently and removes a deleted parent from the quote', () => {
    const parent = { ...message, content: 'Original comment' }
    const reply = {
      ...message,
      messageId: 'reply',
      sequenceNumber: 2,
      rootMessageId: parent.messageId,
      replyToMessageId: parent.messageId,
      content: 'Response',
    }
    const render = (items: ProjectChatMessage[]) =>
      view.renderSync(
        <>
          {issueDiscussionCards(items, '').cards.map(thread => (
            <IssueActivityThread
              key={thread.root.messageId}
              thread={thread}
              renderMessage={entry => <span>{entry.content}</span>}
            />
          ))}
        </>,
      )
    render([reply, parent])
    const response = () => view.queryByTestId('cloud-task-activity-card-reply')
    expect(response()?.querySelector('blockquote')?.textContent).toContain('Original comment')
    expect(view.queryByTestId('cloud-task-activity-card-root')?.textContent).not.toContain(
      'Response'
    )
    render([reply])
    expect(response()?.textContent).toBe('Response')
    expect(response()?.querySelector('blockquote')).toBeNull()
  })

  it("groups shuffled events under the actual root and keeps replies chronological", () => {
    const reply = {
      ...message,
      messageId: "reply",
      rootMessageId: "root",
      sequenceNumber: 2,
    };
    const latest = { ...message, messageId: "latest", sequenceNumber: 3 };
    expect(groupIssueActivityThreads([reply, latest, message])).toEqual([
      { root: message, replies: [reply] },
      { root: latest, replies: [] },
    ]);
  });

  it('retains redacted progress sequences and quotes the task for a human assignment', () => {
    const progress = { ...message, type: 'agent_status' as const, content: '', metadata: {} }
    const assignment = { ...message, messageId: 'work', sequenceNumber: 2, content: '',
      metadata: { activity_type: 'manager_assignment', dispatch_assignments: [
        { assignee_type: 'human', human_user_name: 'Ada', task_title: 'Check result' },
      ] } }
    const reply = { ...message, messageId: 'ack', rootMessageId: 'work', replyToMessageId: 'work',
      sequenceNumber: 3, sender: { type: 'user' as const, name: 'Ada', id: 'ada' } }
    const { cards } = issueDiscussionCards([reply, progress, assignment], '')
    expect(cards.map(card => card.root.messageId)).toEqual(['root', 'work', 'ack'])
    expect(cards[2].quote?.text).toBe('Check result')
  })

  it('keeps a running native task reachable before its first response and after completion', () => {
    const running = { ...message, runtimeAddress: { deviceId: 'device', taskId: 'run' }, status: 'streaming' as const, content: '' }
    const sharedMember: ProjectChatMessage = {
      ...message,
      traceState: 'restricted',
      metadata: { dispatch_role: 'member', run_status: 'completed' },
    }
    for (const run of [running, { ...message, runtimeAddress: running.runtimeAddress }, sharedMember]) {
      const { cards, executions } = issueDiscussionCards([run], '')
      expect(cards).toEqual([])
      expect(executions.map(card => card.root)).toEqual([run])
    }
  })

  it('orders individual comments by creation, quoting only visible parents and ignoring automatic receipts', () => {
    const post = { ...message, sender: { type: 'user' as const, id: 'me', name: 'Ada' }, content: 'Retry' }
    const start = { ...message, messageId: 'start', content: 'Started', sequenceNumber: 2,
      metadata: { collaboration_turn_start: true } }
    const update = { ...message, metadata: { execution_dispatch: 'comment_only' }, messageId: 'update', sequenceNumber: 3, content: 'Offline',
      createdAt: '2026-09-17T00:01:00Z', updatedAt: '2026-09-17T00:05:00Z' }
    const result = { ...post, messageId: 'reply', sequenceNumber: 4, content: 'Passed',
      rootMessageId: post.messageId, replyToMessageId: post.messageId, createdAt: '2026-09-17T00:02:00Z' }
    const receipt = { ...message, messageId: 'receipt', sequenceNumber: 5,
      metadata: { activity_type: 'manager_assignment', dispatch_assignments: [{ assignee_type: 'agent' }] } }
    const empty = { ...message, messageId: 'empty', content: '', sequenceNumber: 6 }
    const { cards, executions } = issueDiscussionCards([result, receipt, empty, update, start, post], '')
    expect(executions.map(card => card.root)).toEqual([receipt])
    const timeline = issueActivityTimeline({ cards, enabled: true, statusHistory: [], assignmentHistory: [] })
    expect(timeline.map(row => row.kind === 'comment' && row.card.root.messageId)).toEqual(['root', 'update', 'reply'])
    expect(cards.find(card => card.root === result)?.quote).toEqual({ targetId: 'root', author: 'Ada', text: 'Retry' })
    expect(issueDiscussionCards([result], '').cards[0].quote).toBeUndefined()
  })

  it("places comment-triggered execution separately and keeps replies with their addressed card", () => {
    const discussion: ProjectChatMessage = {
      ...message,
      messageId: "discussion",
      sender: { type: "user", id: "user", name: "User" },
    };
    const execution: ProjectChatMessage = {
      ...message,
      messageId: "execution",
      rootMessageId: discussion.messageId,
      replyToMessageId: discussion.messageId,
      sequenceNumber: 2,
    };
    const reply = {
      ...discussion,
      messageId: "reply",
      rootMessageId: discussion.messageId,
      replyToMessageId: execution.messageId,
      sequenceNumber: 3,
    };
    const continuation = {
      ...execution,
      messageId: "continuation",
      replyToMessageId: reply.messageId,
      sequenceNumber: 4,
    };
    expect(
      groupIssueTimelineThreads([continuation, reply, execution, discussion]),
    ).toEqual([
      {
        root: discussion,
        replies: [execution, reply, continuation],
        displayReplies: [],
      },
      { root: execution, replies: [reply, continuation] },
    ]);
    expect(groupIssueActivityThreads([discussion, execution])).toEqual([
      { root: discussion, replies: [execution] },
    ]);
    view.renderSync(
      <>
        {groupIssueTimelineThreads([discussion, execution]).map((thread) => (
          <IssueProjectChatThread
            key={thread.root.messageId}
            thread={thread}
            canComment={false}
            send={vi.fn()}
            translate={translate}
            executionsById={new Map()}
          />
        ))}
      </>,
    );
    const discussionCard = view.queryByTestId('collaboration-chat-card-discussion')!;
    expect(
      discussionCard.querySelector(
        '[data-testid="collaboration-chat-message-execution"]',
      ),
    ).toBeNull();
    expect(discussionCard.querySelector(".task-detail-run-events")).toBeNull();
    expect(view.queryAllByTestId('collaboration-chat-message-execution')).toHaveLength(1);
  });

  it('keeps multiple runs with their answer through filtering and folded notification jumps', () => {
    const timeline = (messages: ProjectChatMessage[]) => issueActivityTimeline({
      cards: messages.map(root => ({ root, replies: [] })),
      enabled: true, statusHistory: [], assignmentHistory: [],
    })
    const comments = timeline(Array.from({ length: 30 }, (_, index) => ({
      ...message, messageId: String(index), sequenceNumber: index + 1,
      replyToMessageId: index === 9 ? 'unlinked' : undefined,
    })))
    const runs = timeline([
      { ...message, messageId: 'second', content: '', triggerMessageId: '8', sequenceNumber: 33 },
      { ...message, messageId: 'first', content: '', triggerMessageId: '8', sequenceNumber: 32 },
      { ...message, messageId: 'unlinked', content: 'Independent answer', triggerMessageId: '8', sequenceNumber: 31 },
    ])
    const merge = indexDiscussionExecutions(comments, runs)
    const all = merge(comments, false)
    expect(all).toHaveLength(31)
    expect(all.at(-1)).toMatchObject({ card: { root: { messageId: 'unlinked' } } })
    const filtered = merge([comments[8]], true)
    expect(filtered).toMatchObject([{ card: { executions: [
      { card: { root: { messageId: 'first' } } },
      { card: { root: { messageId: 'second' } } },
    ] } }])
    const jump = collapsedIssueActivity(all, false, 'second')
    expect(jump.some(row => row.kind === 'activity' && row.activity === all[8])).toBe(true)
  })

  it.each([
    { activity_type: "member_execution" },
    { dispatch_role: "member", execution_id: 17 },
    { dispatch_role: "manager", execution_id: 18 },
  ])("opens the authorized task from its public start for %j", (identity) => {
    const runtimeAddress = { deviceId: "executor", taskId: "member-task" };
    const execution: ProjectChatMessage = {
      ...message,
      runtimeAddress,
      traceState: "available",
      traceRef: "member-trace",
      metadata: {
        ...identity,
        workflow_task_title: "Task",
      },
    };
    const start: ProjectChatMessage = {
      ...message,
      messageId: "start",
      sequenceNumber: 2,
      content: "开始处理",
      traceState: "history-unavailable",
      metadata: {
        execution_dispatch: "comment_only",
        collaboration_turn_start: true,
        collaboration_execution_activity_id: execution.messageId,
      },
    };
    const result: ProjectChatMessage = {
      ...message,
      messageId: "result",
      sequenceNumber: 3,
      rootMessageId: start.messageId,
      replyToMessageId: start.messageId,
    };
    const open = vi.fn()
    const show = (messages: ProjectChatMessage[]) =>
      view.renderSync(
        <IssueProjectChatThread
          thread={groupIssueTimelineThreads(messages)[0]}
          canComment={false}
          send={vi.fn()}
          translate={translate}
          executionsById={new Map()}
          requireNativeHistoryGrant
          onOpenExecution={open}
        />,
      )
    show([start])
    expect(view.container.textContent).toContain('状态待核实')
    expect(view.container.textContent).not.toContain('已完成')
    const threads = groupIssueTimelineThreads([result, start, execution]);
    expect(threads).toHaveLength(1);
    expect(threads[0].root).toMatchObject({
      messageId: start.messageId,
      runtimeAddress,
      traceState: "available",
      traceRef: "member-trace",
      content: "",
      metadata: { ...identity, workflow_task_title: "Task" },
    });
    expect(threads[0].replies).toEqual([result]);
    const { cards: discussion, executions } = issueDiscussionCards([result, start, execution], '')
    const timeline = (cards: typeof discussion) =>
      issueActivityTimeline({ cards, enabled: true, statusHistory: [], assignmentHistory: [] })
    const comments = timeline(discussion)
    const merge = indexDiscussionExecutions(comments, timeline(executions))
    const rows = merge(comments, false)
    expect(rows.map(row => row.kind === 'comment' && row.card.root.messageId)).toEqual(['result'])
    expect(rows[0]).toMatchObject({ card: { executions: [{ card: { root: { messageId: 'start', runtimeAddress } } }] } })
    expect(merge([], true)).toEqual([])
    expect(merge(comments, false)).toBe(rows)
    expect(discussion.map(card => card.root.messageId)).toEqual([result.messageId])
    expect(discussion[0].replyContext?.replies[0].runtimeAddress).toEqual(runtimeAddress)
    expect(discussion[0].quote).toBeUndefined()

    // A manual continuation shares the dispatch but starts its own discussion.
    const followup = { ...start, messageId: 'followup', sequenceNumber: 4 }
    for (const rows of [[start, followup], [followup, start]]) {
      const [original, next] = groupIssueTimelineThreads([execution, result, ...rows])
      expect(original.root.runtimeAddress).toEqual(runtimeAddress)
      expect(original.replies).toEqual([result])
      expect(next.root.messageId).toBe(followup.messageId)
      expect(next.root.metadata.run_status).toBe('unknown')
    }

    const turn = (row: ProjectChatMessage, status: string) => ({
      ...row, metadata: { ...row.metadata, collaboration_turn_status: status },
    })
    const failed = turn(start, 'failed')
    const done = turn(followup, 'completed')
    const cancelled = turn({ ...start, messageId: 'cancel', sequenceNumber: 5 }, 'cancelled')
    for (const rows of [[failed, done, cancelled], [cancelled, done, failed]]) {
      const history = groupIssueTimelineThreads([execution, ...rows, result])
      expect(history.map(card => card.root.status)).toEqual(['failed', 'completed', 'cancelled'])
      expect(history.map(card => card.root.runtimeAddress)).toEqual(Array(3).fill(runtimeAddress))
      expect(history[0].replies).toEqual([result])
    }
    expect(issueDiscussionCards([done], '').executions.map(card => card.root.status)).toEqual(['completed'])
    show([done])
    expect(view.container.textContent).toContain('已完成')
    show([turn(start, 'running'), execution])
    expect(view.container.textContent).toContain('执行中')
    show([result, start, execution])
    expect(view.container.textContent).toContain('已完成')
    expect(view.container.textContent).not.toContain('状态待核实')
    const badge = view.queryByTestId<HTMLButtonElement>(
      'cloud-task-activity-execution-badge-start'
    )!;
    expect(view.container.textContent).not.toContain("开始处理");
    expect(badge.disabled).toBe(false);
    act(() => badge.click());
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ address: runtimeAddress }),
    );
  });

  it.each([
    ["restricted execution", { traceState: "restricted" }, {}],
    ["restricted start", {}, { traceState: "restricted" }],
    ["another project", { projectId: "other" }, {}],
    ["another Issue", { taskId: "other" }, {}],
    ["another agent", { sender: { ...message.sender, id: "other" } }, {}],
    ["another trace", {}, { traceRef: "other" }],
    ["missing execution address", { runtimeAddress: null }, {}],
    [
      "another execution device",
      {},
      { runtimeAddress: { deviceId: "other", taskId: "member-task" } },
    ],
  ] as const)(
    "keeps the public start closed for %s",
    (_case, executionFields, startFields) => {
      const execution: ProjectChatMessage = {
        ...message,
        traceState: "available",
        traceRef: "member-trace",
        runtimeAddress: { deviceId: "executor", taskId: "member-task" },
        metadata: {
          activity_type: "member_execution",
          workflow_task_title: "Task",
        },
        ...executionFields,
      };
      const start: ProjectChatMessage = {
        ...message,
        messageId: "start",
        sequenceNumber: 2,
        traceState: "history-unavailable",
        runtimeAddress: null,
        metadata: {
          execution_dispatch: "comment_only",
          collaboration_turn_start: true,
          collaboration_execution_activity_id: execution.messageId,
        },
        ...startFields,
      };
      const card = groupIssueTimelineThreads([execution, start]).find(
        (thread) => thread.root.messageId === start.messageId,
      )!;
      expect(card.root.traceState).not.toBe("available");
      expect(card.root.runtimeAddress).toEqual(start.runtimeAddress);
    },
  );

  it("suppresses a clipped task preview only for the same verified delivery", () => {
    const preview = "🔍".repeat(500)
    const activity = {
      ...message,
      content: preview + "…",
      metadata: { dispatch_role: "member" },
    }
    const result = {
      ...message,
      messageId: "output",
      content: preview + "verified",
      metadata: { collaboration_execution_activity_id: message.messageId, collaboration_turn_output: true },
    }
    const user = { ...result, messageId: "human", sender: { ...result.sender, type: "user" as const } }
    const roots = (rows: ProjectChatMessage[]) => groupIssueTimelineThreads(rows).map(row => row.root.content)
    expect(roots([activity, result, user])).toEqual(["", result.content, user.content])
    expect(roots([activity, user])).toEqual([activity.content, user.content])
  })

  it("renders a linked public execution summary only in the dedicated Issue comment", () => {
    const summary = "Both discussion threads were answered.";
    const execution: ProjectChatMessage = {
      ...message,
      content: "Compatibility execution text",
      metadata: { public_execution_reply: summary },
    };
    const publicComment: ProjectChatMessage = {
      ...message,
      messageId: "published-summary",
      sequenceNumber: 2,
      content: summary,
      metadata: {
        execution_dispatch: "comment_only",
        collaboration_execution_activity_id: execution.messageId,
      },
    };
    const distinctComment: ProjectChatMessage = {
      ...publicComment,
      messageId: "distinct-comment",
      sequenceNumber: 3,
      content: "Additional context in the same Issue.",
    };
    const threads = groupIssueTimelineThreads([
      execution,
      publicComment,
      distinctComment,
    ]);
    view.renderSync(
      <>
        {threads.map((thread) => (
          <IssueProjectChatThread
            key={thread.root.messageId}
            thread={thread}
            canComment={false}
            send={vi.fn()}
            translate={translate}
            executionsById={new Map()}
          />
        ))}
      </>,
    );

    expect(view.container.textContent?.split(summary)).toHaveLength(2);
    expect(
      view.container.querySelector('[data-message-id="published-summary"]')
        ?.textContent,
    ).toContain(summary);
    expect(view.container.textContent).toContain(distinctComment.content);
    expect(view.container.textContent).not.toContain(execution.content);
  });

  it("renders Markdown, bot avatar, reply row and distinct execution event status", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{ root: message, replies: [] }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );
    const card = view.container.querySelector(".task-detail-comment-card")!;
    expect(card.querySelector("code")?.textContent).toBe("pwd");
    expect(card.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect(card.querySelector("strong")?.textContent).toBe("Check");
    expect(
      card.querySelector(".task-detail-thread-message-header .bg-text-primary"),
    ).not.toBeNull();
    expect(
      card.querySelector(
        ".task-detail-thread-message-aside [data-testid='cloud-task-activity-execution-badge-root']",
      ),
    ).not.toBeNull();
    expect(
      card.querySelector(".task-detail-comment-inline-composer"),
    ).not.toBeNull();
    expect(card.querySelector(".task-detail-run-events")).toBeNull();
    expect(view.queryAllByTestId('cloud-task-activity-execution-badge-root')).toHaveLength(1);
    expect(
      view.queryByTestId('cloud-task-activity-execution-badge-root')?.textContent,
    ).toContain("已完成");
    expect(
      view.queryByTestId('task-activity-run-execution-badge-root')?.textContent,
    ).toContain("已完成");
  });

  it("keeps execution status and timestamp in the trailing header area", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message,
            updatedAt: new Date(2026, 8, 17, 8).toISOString(),
          },
          replies: [],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
        taskSummaryForMessage={() => ({
          title: "检查协作任务的工作树配置",
          stageName: "实现",
        })}
      />,
    );

    const header = view.container.querySelector(
      ".task-detail-thread-message-header",
    );
    expect(
      header?.querySelector(".task-detail-thread-message-author")?.textContent,
    ).toBe("Codex");
    const aside = header?.querySelector(".task-detail-thread-message-aside");
    expect(aside?.textContent).toContain("已完成");
    expect(
      aside?.querySelector(".task-detail-thread-message-time")?.textContent,
    ).toBe("09-17 08:00");
  });

  it('uses only the matching Issue execution when the queue page is absent', () => {
    const show = (executionId: number) => view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message, content: '', status: 'pending',
            metadata: { dispatch_role: 'manager', execution_id: 697, run_status: 'starting' },
          }, replies: [],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
        currentExecution={{ execution_id: executionId, execution_state: 'unknown' }}
      />,
    )
    show(697)
    expect(view.container.textContent).toContain('状态待核实')
    show(698)
    expect(view.container.textContent).not.toContain('状态待核实')
  })

  it("preserves the activity identity for a compact manager dispatch event", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message,
            content: "",
            metadata: {
              dispatch_role: "manager",
              dispatch_assignments: [
                {
                  task_title: "采集运行证据",
                  agent_name: "诊断智能体",
                },
                {
                  task_title: "独立复核结论",
                  human_user_name: "复核成员",
                },
              ],
              run_status: "running",
            },
            status: "streaming",
          },
          replies: [],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );

    const event = view.queryByTestId('collaboration-chat-message-root');
    expect(event?.textContent).toContain(
      "Codex 将「采集运行证据」分配给诊断智能体",
    );
    expect(event?.textContent).not.toContain("Codex 负责人");
    expect(event?.textContent).toContain("将「独立复核结论」分配给复核成员");
    expect(view.container.querySelector(".task-detail-ai-run-card")).toBeNull();
    expect(view.queryByTestId('collaboration-chat-card-root')).not.toBeNull();
    const activity = view.queryByTestId('cloud-task-activity-card-root');
    expect(activity).not.toBeNull();
    expect(activity?.contains(event)).toBe(true);
    expect(
      activity?.querySelector('[data-testid="collaboration-chat-card-root"]'),
    ).not.toBeNull();
  });

  it("renders a manager answer inside the human reply thread", () => {
    const reply = {
      ...message,
      messageId: "human-reply",
      rootMessageId: message.messageId,
      replyToMessageId: message.messageId,
      sender: { type: "user" as const, id: "7", name: "Member" },
      content: "Please explain the decision",
      sequenceNumber: 2,
    };
    const answer = {
      ...message,
      messageId: "manager-answer",
      rootMessageId: message.messageId,
      replyToMessageId: reply.messageId,
      content: "The manager continued the original conversation",
      metadata: { dispatch_role: "manager", run_status: "completed" },
      sequenceNumber: 3,
    };
    view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message,
            metadata: {
              dispatch_role: "manager",
              activity_type: "manager_status_comment",
            },
          },
          replies: [reply, answer],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );
    expect(view.queryByTestId('collaboration-chat-replies-root')?.textContent).toContain(
      answer.content
    );
    expect(view.queryAllByTestId('collaboration-chat-card-root')).toHaveLength(1);
  });

  it("renders completed manager output as an Issue comment", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message,
            status: "completed",
            content: "The manager reviewed the implementation.",
            metadata: {
              dispatch_role: "manager",
              activity_type: "manager_execution",
            },
          },
          replies: [],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );

    const comment = view.queryByTestId('collaboration-chat-message-root');
    expect(comment?.textContent).toContain(
      "The manager reviewed the implementation.",
    );
    expect(comment?.textContent).not.toContain("已完成本轮评估");
  });

  it("renders an optional manager status comment as comment content", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{
          root: {
            ...message,
            content: "负责人已综合证据，将 Issue 提交待确认。",
            metadata: {
              dispatch_role: "manager",
              activity_type: "manager_status_comment",
              target_status: "in_review",
              run_status: "succeeded",
            },
          },
          replies: [],
        }}
        canComment
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );

    const comment = view.queryByTestId('collaboration-chat-message-root');
    expect(comment?.textContent).toContain(
      "负责人已综合证据，将 Issue 提交待确认。",
    );
    expect(
      comment?.querySelector('[data-testid="cloud-task-activity-role-root"]')
        ?.textContent,
    ).toBe('团队负责人')
    expect(comment?.textContent).not.toContain("已完成任务规划");
  });

  it("keeps a failed reply draft and submits with the real root id", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(message);
    await view.render(
      <IssueProjectChatThread
        thread={{ root: message, replies: [] }}
        canComment
        send={send}
        translate={translate}
        executionsById={new Map()}
      />,
    );
    const input = view.queryByTestId('collaboration-chat-reply-input-root')!;
    act(() => {
      (input as HTMLElement & { value: string }).value = "Please check";
      input.dispatchEvent(
        new KeyboardEvent("keyup", { key: "k", bubbles: true }),
      );
    });
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>(".task-detail-comment-send")!
        .click();
    });
    expect(send).toHaveBeenCalledWith("Please check", "root");
    expect(input.value).toBe("Please check");
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe(
      "offline",
    );
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>(".task-detail-comment-send")!
        .click();
    });
    expect(input.value).toBe("");
  });

  it("does not offer reply actions to read-only viewers", () => {
    view.renderSync(
      <IssueProjectChatThread
        thread={{ root: message, replies: [] }}
        canComment={false}
        send={vi.fn()}
        translate={translate}
        executionsById={new Map()}
      />,
    );
    expect(view.queryByTestId('collaboration-chat-reply-input-root')).toBeNull();
    expect(view.queryByTestId('cloud-task-activity-card-root')).not.toBeNull();
    expect(view.queryByTestId('collaboration-chat-card-root')).not.toBeNull();
    expect(view.queryByTestId('cloud-task-activity-execution-badge-root')).not.toBeNull();
  });

  it.each([
    { actorDisplayName: "Ada", memberNames: undefined, viewerUserId: 8 },
    { actorDisplayName: null, memberNames: new Map([["7", "Ada"]]), viewerUserId: undefined },
    { actorDisplayName: "Ada", memberNames: undefined, viewerUserId: 7 },
  ])("shows a stand-in owner from public authorship or local members", ({
    actorDisplayName,
    memberNames,
    viewerUserId,
  }) => {
    view.renderSync(
      <IssueChatMessage
        message={{
          ...message,
          sender: { type: "agent", id: "stand-in:7:review", name: "Reviewer" },
          actorUserId: "7",
          actorDisplayName,
          metadata: { execution_dispatch: "comment_only" },
        }}
        memberNames={memberNames}
        viewerUserId={viewerUserId}
        mine={false}
        compact
        plain
        translate={translate}
        onOpenUrl={vi.fn()}
      />,
    );
    expect(
      view.container.querySelector(".task-detail-thread-message-author")?.textContent,
    ).toBe(viewerUserId === 7 ? "Ada (Reviewer)" : "Ada (助理代办)");
    if (viewerUserId !== 7) expect(view.container.innerHTML).not.toContain("Reviewer");
  });

  it("does not infer agent receipt from a saved mention", () => {
    view.renderSync(
      <IssueChatMessage
        message={{
          ...message,
          sender: { type: "user", id: "member", name: "Member" },
          content: "@Codex please review",
          status: "completed",
          metadata: {
            mentions: [{ type: "agent", id: "bot", label: "Codex" }],
          },
        }}
        mine
        plain
        translate={translate}
        onOpenUrl={vi.fn()}
      />,
    );
    expect(view.container.textContent).toContain("@Codex please review");
    expect(view.container.textContent).not.toContain("机器人已接收");
  });

  it("uses the desktop run disclosure and execution action for web messages", () => {
    const open = vi.fn();
    view.renderSync(
      <IssueChatMessage
        message={{
          ...message,
          metadata: { run_id: "run-123", model: "test-model" },
        }}
        mine={false}
        compact
        plain
        eventOnly
        translate={translate}
        onOpenUrl={vi.fn()}
        onOpenExecution={open}
      />,
    );
    const badge = view.queryByTestId<HTMLButtonElement>(
      'cloud-task-activity-execution-badge-root'
    )!;
    expect(badge.dataset.status).toBe("succeeded");
    expect(badge.textContent).toContain("已完成");
    expect(badge.textContent).toContain("查看执行");
    act(() => badge.click());
    expect(open).toHaveBeenCalledOnce();
    const disclosure = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="task-activity-run-details-' + message.messageId + '"]',
    )!;
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    const metadata = view.container.querySelector(
      ".task-detail-thread-run-metadata",
    );
    expect(metadata?.textContent).toContain("Run run-123");
    expect(metadata?.textContent).toContain("test-model");
  });

  it("preserves terminal message status and distinguishes backend Task IDs from execution IDs", () => {
    expect(
      resolveMessageRunStatus(
        { project_chat_message_id: "root", status: "running" },
        {
          ...message,
          metadata: { run_status: "running" },
        },
      ),
    ).toBe("completed");
    expect(
      backendTaskExecution({
        ...message,
        metadata: {
          execution_id: 92,
          execution_url: "https://example.com/task/7",
        },
      }),
    ).toBeNull();
    expect(
      backendTaskExecution({
        ...message,
        metadata: { backend_task_id: 7, execution_url: "javascript:alert(1)" },
      }),
    ).toBeNull();
    expect(
      backendTaskExecution({
        ...message,
        metadata: {
          backend_task_id: 7,
          execution_url: "https://example.com/task/7",
        },
      }),
    ).toEqual({ taskId: "7", executionUrl: "https://example.com/task/7" });
  });

  it('preserves external progress but restricts cancellation to the invoking user on linked runs', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    const run: ProjectChatMessage = {
      ...message, content: '', status: 'streaming',
      metadata: { externalInvocation: true, externalProgress: 'Checking', a2a: { actorId: '7' } },
    }
    const show = (viewerUserId: number) => view.renderSync(
      <IssueChatMessage message={run} mine={false} compact plain inlineExecution
        viewerUserId={viewerUserId} cancelExternalTask={cancel} translate={translate} onOpenUrl={vi.fn()} />
    )
    show(8)
    expect(view.queryByTestId('external-agent-progress-root')?.textContent).toBe('Checking')
    expect(view.queryByTestId('external-agent-cancel-root')).toBeNull()
    show(7)
    await act(async () => view.queryByTestId<HTMLButtonElement>('external-agent-cancel-root')!.click())
    expect(cancel).toHaveBeenCalledWith(run)
  })

  it.each([false, true])("opens the web task without a desktop conversation link (inline %s)", inlineExecution => {
    const open = vi.fn();
    const url = "https://web.example/chat?taskId=7";
    view.renderSync(
      <IssueChatMessage
        inlineExecution={inlineExecution}
        message={{
          ...message,
          metadata: { backend_task_id: 7, execution_url: url },
        }}
        mine={false}
        translate={translate}
        onOpenUrl={open}
      />,
    );
    expect(view.container.querySelector('a[href^="wework://platform-tasks/"]')).toBeNull();
    act(() =>
      view.queryByTestId<HTMLButtonElement>('cloud-task-activity-open-backend-task-root')!.click()
    );
    expect(open).toHaveBeenCalledWith(url);
  });

  it("opens stored attachments through the host instead of navigating to a custom URL", () => {
    const open = vi.fn();
    view.renderSync(
      <IssueActivityMarkdown
        content="[Report.pdf](wegent://attachments/file-1)"
        onOpenAttachment={open}
      />,
    );
    act(() => view.container.querySelector<HTMLButtonElement>("button")!.click());
    expect(open).toHaveBeenCalledWith("file-1", "Report.pdf");
    expect(view.container.querySelector("a")).toBeNull();
  });

  it("does not let an old snapshot replace a completed live update", () => {
    const completed = {
      ...message,
      updatedAt: "2026-09-17T00:01:00Z",
      content: "Completed",
    };
    expect(mergeIssueChatMessages([completed], [message])).toEqual([completed]);
  });

  it("orders same-second Runtime snapshots by their exact event sequence", () => {
    const outcomeOnly = {
      ...message,
      content: "",
      metadata: { runtime_event_sequence: "1793597834818561699" },
    };
    const final = {
      ...message,
      content: "Completed by remote executor",
      metadata: { runtime_event_sequence: "1793597834818561700" },
    };
    expect(mergeIssueChatMessages([final], [outcomeOnly])).toEqual([final]);
    expect(mergeIssueChatMessages([outcomeOnly], [final])).toEqual([final]);
  });

  it.each([
    {
      name: "older than the final response",
      sequence: "1793597834818561699",
      snapshotStatus: "completed" as const,
    },
    {
      name: "already included in a streaming snapshot",
      sequence: "1793597834818561700",
      snapshotStatus: "streaming" as const,
    },
  ])("ignores a delta $name", async ({ sequence, snapshotStatus }) => {
    let receive!: (message: ProjectChatMessage) => void;
    let receiveChunk!: (message: ProjectChatMessage) => void;
    const client = {
      subscribe: vi.fn(
        async (...args: Parameters<ProjectChatClient["subscribe"]>) => {
          receive = args[3];
          receiveChunk = args[4]!;
          return {
            snapshot: { messages: [], latestSequence: 0, currentUserId: "1" },
            unsubscribe: vi.fn(),
          };
        },
      ),
    } as unknown as ProjectChatClient;
    function Harness() {
      const chat = useIssueProjectChat(client, "project", "issue");
      return <span>{chat.messages.map((item) => item.content).join("")}</span>;
    }
    await view.render(<Harness />);
    act(() =>
      receive({
        ...message,
        status: snapshotStatus,
        content: "Final answer",
        metadata: { runtime_event_sequence: "1793597834818561700" },
      }),
    );
    act(() =>
      receiveChunk({
        ...message,
        status: "streaming",
        content: " answer",
        metadata: {
          runtime_event_sequence: sequence,
          contentMode: "delta",
        },
      }),
    );
    expect(view.container.textContent).toBe("Final answer");
  });

  it("ignores a late subscription from an Issue that was closed", async () => {
    let resolveFirst!: (
      value: Awaited<ReturnType<ProjectChatClient["subscribe"]>>,
    ) => void;
    const unsubscribe = vi.fn();
    const client = {
      subscribe: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce({
          snapshot: { messages: [], latestSequence: 0, currentUserId: "1" },
          unsubscribe: vi.fn(),
        }),
    } as unknown as ProjectChatClient;
    function Harness({ issueId }: { issueId: string }) {
      const chat = useIssueProjectChat(client, "project", issueId);
      return <span>{chat.messages.map((item) => item.content).join("")}</span>;
    }
    await view.render(<Harness issueId="first" />);
    await view.render(<Harness issueId="second" />);
    await act(async () =>
      resolveFirst({
        snapshot: {
          messages: [message],
          latestSequence: 1,
          currentUserId: "1",
        },
        unsubscribe,
      }),
    );
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(view.container.textContent).toBe("");
  });
});
