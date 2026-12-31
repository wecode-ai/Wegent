---
sidebar_position: 2
---

# 项目协作 · Project collaboration

项目设置、看板、抽屉与动态在桌面和 Web 共用交互规则。先确认 Issue、任务与执行的绑定，再决定可以展示的数据和可用操作。

Desktop and Web share project settings, boards, drawers and activity. Resolve the Issue, task and execution binding before presenting data or offering actions.

[设计规范 · Design guide](../../../wework/DESIGN.md)

- [Project settings](#project-settings) · [Board cards and progress](#board-cards-and-progress) · [Property pickers](#property-pickers) · [Issue and conversation drawers](#issue-and-conversation-drawers)
- [Activity and device access](#activity-and-device-access) · [Shared board and drag behavior](#shared-board-and-drag-behavior) · [Activity controls](#activity-controls) · [Replies and attachments](#replies-and-attachments) · [Execution status and cancellation](#execution-status-and-cancellation)
- [Activity scrolling and dispatch](#activity-scrolling-and-dispatch) · [Comments and workspace selection](#comments-and-workspace-selection) · [Theme and portals](#theme-and-portals) · [Shared component map](#shared-component-map)

## Project settings

- The design reference for a settings form uses a `20px` gutter, `24px` top
  inset, `max-w-4xl` reading width and small heading. Reuse the current
  [ProjectSettingsPage](../../../packages/collaboration/src/project-manage/ProjectSettingsPage.tsx)
  layout. It fills the [shared section](../../../packages/collaboration/src/platform/CollaborationSection.module.css)
  capped at `77em`, with a `text-base` heading. The `wide` content variant
  centers its contents within `max-w-5xl`. Refine spacing and type in the
  shared layout so callers stay aligned.
- Human access belongs under Project members. AI configuration groups Agents,
  Collaboration groups and execution environments.
- Preserve drafts when moving between settings sections within one project.
  Mount sections on first visit and suspend hidden effects. Do not preload
  unrelated settings or keep their requests active. Project changes reset
  drafts. Explanatory settings text uses the secondary foreground so small
  text remains readable, including on neutral surfaces.
- The desktop host supplies its retained-page lifecycle through the collaboration
  host adapter. The shared settings shell owns layout and navigation. Web uses
  active-page rendering with its framework-owned React runtime.
- Keep the settings frame mounted across project navigation and reset the
  project-owned page drafts inside it by resource identity.
- In narrow project settings, collapse collaboration navigation behind an
  explicit disclosure while keeping project context and settings entries visible.
  Preserve every navigation entry and clear its expanded state after navigation.
- Keep group identity compact above independently expandable configuration
  rows for members, rules, environment and sharing. Collapsed rows summarize
  their current draft values. Keep save status and discard/save actions together.
  Do not repeat avatars,
  source labels, counters or bordered profile cards that push editing below
  the first viewport. Template pickers replace their list with details in the
  same dialog. Role summaries give way to their editing controls.
- Group member editing uses aligned compact rows, with responsibilities and
  participant identity visible together. The save bar follows the actual
  settings scroll container, including when multiple configuration regions open.
  Returning with unsaved changes requires an explicit discard choice. Group
  sharing identifies that its snapshot uses the saved version.

## Board cards and progress

项目看板卡片按短编号/标签、标题、进展摘要、负责人/日期排列。
协作工作台的项目卡片和拖动预览最多显示三行标题，其他看板保留两行。
只突出高和紧急优先级，完整编号和标签通过提示保留；卡片日期固定展示创建时间，
不随更新时间或截止日期变化，提示明确标注“创建时间”。
点击卡片打开 Issue 详情与动态，点击“查看进展”打开可回复的
任务对话浮层。进展入口必须有关联任务：任务正在运行、事项正在执行或待确认时显示；
桌面端还保留未关闭 PR/MR 的任务入口。无绑定或无详情权限时隐藏，拖拽或已打开
Issue 侧栏时禁用预览。已完成且无活动任务、未关闭 PR/MR 的卡片不显示入口。

Project-board cards show a short reference and tags, title, progress summary,
then assignee and date. Titles can span three lines on Collaboration project
cards and their drag previews, and two lines on other boards.
Highlight only high and urgent priorities. Keep full references and tags in
tooltips. Show the creation date with a Created tooltip and accessible label.
Updates and deadlines must not change that date.
Card clicks open Issue details and activity. View progress
opens the existing task conversation with its reply composer. The progress action
requires a bound task that is running, an active execution, or an Issue in review.
Desktop also retains access for an open PR/MR. Hide it without a binding or detail
permission, and suppress previews during drag or while the Issue drawer is open.
Completed Issues without active tasks or open PR/MRs have no progress action.

Board progress conversations open only through an explicit, visible “View
progress” button. Hovering or focusing an Issue card must not open the
conversation. Clicking the card opens Issue details. Moving the pointer inside
the panel must not switch conversations or alter the card geometry. Follow the
[board progress interaction contract](../../zh/wegent/user-guide/coding/board-progress-interaction.md)
and its [English version](../../en/wegent/user-guide/coding/board-progress-interaction.md)
for activation, dismissal, keyboard behavior, and verification boundaries.

The active board page uses arrow cursors for actions, including navigation,
filters, cards, and portaled menus or popovers. Enforce this at the shared page
boundary instead of adding per-control cursor fixes. Hidden board tabs must not
affect other pages. Preserve text editing, drag, and resize cursor semantics.

Boards with more columns than the viewport expose an overlay horizontal
scrollbar, and each overflowing column exposes an overlay vertical scrollbar.
Neither scrollbar may add a permanent footer gutter or change the column width.
Constrain third-party intrinsic measurement wrappers to the viewport width so a
long unbroken card title cannot widen or clip the card, and reserve a small
content inset so card edges do not overlap the vertical thumb.

`IssueBoardCard` owns the complete card chrome, assignee tooltip, configuration
badge, workflow row, menu, progress trigger and popover task selector.
`IssueCardTaskSummary` owns goal indicators, process/tool summaries, shimmer,
final-response previews and conversation framing. `runtimeTaskProgress` and
`runtime-task-response-preview` compute those summaries from canonical turns
for both hosts. The Web board resolves actual device/task bindings from
runtime work, then subscribes to the corresponding conversation. Terminal
live events override stale running metadata. Transcript failures remain
visible with an explicit retry. Progress popup and sidebar reuse
`BrowserTaskConversationContent`, including the PC transcript and composer.
The shared composer surface owns compact-mode expansion on focus/click and
outside-click collapse. Desktop subscriptions and
change-request contributions remain in the runtime adapter. Task conversations
are supplied by the host conversation service. Do not fork card markup to bind
those services. `ProjectBoardBody` owns all static toolbar icons and tooltips.
Both hosts use `ProjectBoardGroupPicker` for searchable grouping selection.

Board goal summaries use the shared `IssueCardGoalSummary` presentation and
the canonical `/runtime-work/goal/get` client in both hosts. The browser loads
goals by the bound device/task address and shares that result between the card
title and popup. Opening the popup must not issue another goal request.
A shared component must not depend on a utility defined only by one host.

## Property pickers

Issue 负责人和父 Issue 等候选数量可能增长的属性选择器必须使用可搜索弹层，
并在打开时聚焦搜索输入框。定位、外部点击、Escape 和关闭后的焦点恢复属于
共享弹层基础组件，不得在业务组件中重复实现。
Issue property pickers whose candidate lists can grow, including assignee and
parent Issue, must use a searchable popover and focus its search input when
opened. Positioning, outside-click handling, Escape and focus restoration
belong to the shared popover primitive and must not be reimplemented in
feature code.

## Issue and conversation drawers

Issue details slide in from the right within the project workspace. Keep the
board mounted and preserve the surrounding desktop navigation. Use the
available **workspace width** to decide whether the conversation fits beside
the Issue. Below the split threshold, show only the conversation while
retaining the Issue, its draft and its scroll position.

| Layout                       | Issue alone    | Side by side                                          | Gap    |
| ---------------------------- | -------------- | ----------------------------------------------------- | ------ |
| Standard overlay             | Up to `560px`  | From `1024px`, equal panes up to `560px` each         | `8px`  |
| Desktop Issue detail overlay | Up to `720px`  | From `1024px`, `560px` Issue and `440px` conversation | `12px` |
| Embedded                     | Full workspace | From `720px`, equal shares of the remaining width     | `8px`  |

Use the [shared drawer stylesheet](../../../packages/collaboration/src/issue-detail/issueConversationDrawers.css)
for sizing, including expanded details. Both panes share one track. Translate
it by the conversation width plus the gap so the panes stay together through
reversals. Retain the paired geometry until the conversation exits. Clip the
viewport without making it scrollable so focus restoration and `scrollIntoView`
cannot shift the track.

- Use the same surface, complete `1px` border, `52px` header and close control
  in both panes. Overlays have `16px` corners and a shadow. Embedded panes have
  square corners and no shadow.
  Both drawer bodies and the conversation input scroll without visible scrollbars.
- Back, conversation Close and Escape return to the Issue. Selecting another
  execution replaces the right pane. Closing the Issue slides both panes out.
- Keep exiting content mounted and inert until the track's actual animation
  finishes. Never use a removal timer.
  Reopening during exit reverses the same track without remounting the Issue.
  Respect reduced motion and complete removal immediately when no animation runs.
- Board progress previews must close when an Issue opens and stay disabled while
  the drawer is present.
- Load shared drawer CSS from the main shell entry. Runtime-imported DSH plugin
  JavaScript does not automatically load its extracted CSS asset.

  ```mermaid
  stateDiagram-v2
    [*] --> Issue: Track enters from right
    Issue --> Pair: Mount conversation and shift shared track left
    Pair --> Returning: Back / close conversation / Escape
    Returning --> Issue: Track finishes; unmount conversation
    Returning --> Pair: Reopen; reverse track from current position
    Issue --> Leaving: Close Issue
    Pair --> Leaving: Close Issue
    Leaving --> [*]: Track finishes; dismiss overlay
  ```

## Activity and device access

- Issue 动态以当前 Issue 的 ProjectChat 消息流为准。接入消息服务的宿主不得再混入
  REST 评论、指派或执行记录，也不得在订阅失败时切换数据源。Web 的执行选择须排除
  禁止远程控制的 APP 设备；这些设备的工作目录保留展示但不可用于 Web 发起执行。
  ProjectChat is the canonical per-Issue activity stream. Connected hosts must not
  add REST comments, assignments or runs, or switch sources after subscription failure.
  Browser execution selection excludes APP devices from standalone targets and marks
  their workspaces unavailable, following the backend remote-control policy.
  看板卡片、进展弹层、任务侧栏及执行详情还须在挂载会话读取组件前检查设备能力。
  APP 任务保留入口并提示在 PC App 查看；不发起历史、目标、模型或实时订阅读取，
  不提供无效的权限错误重试。目录查询临时失败仍显示错误并允许重试。
  Remote hosts provide checkDeviceAccess. In-process hosts use their existing local access.
  Cards and viewers gate runtime readers before mounting them, preserve the execution
  dialog shell and close controls, and offer retries only for catalog lookup failures.

## Shared board and drag behavior

- 看板拖拽以 PC 为准：两端共用 6px 指针激活距离、卡片优先的碰撞检测、
  卡片前插入与列末尾追加规则，以及 272px 拖动浮层。拖拽注册由共享卡片持有，
  宿主仅处理持久化；不得另建 HTML 原生拖拽路径。
  Board dragging shares the PC pointer sensor, 6px activation distance, card-first
  collision detection, insert-before/append semantics and 272px overlay. Shared
  cards own drag registration. Hosts persist changes without separate HTML drag handlers.

- Web and desktop project boards share their presentation in
  `@wegent/collaboration`. This covers board and card structure, drawer motion and chrome,
  thread grouping, activity cards/messages, content expansion, and the comment composer. Hosts supply data, platform services,
  and capability-specific actions. They must not fork these surfaces.

## Activity controls

桌面端「讨论」按消息发送时间倒序展示评论与回复，保留按人、@我和未读筛选。
回复中的单行引用可跳至原文并返回。「查看对话」按时间正序展示同一段对话，
从对话或引用返回时恢复筛选，键盘焦点回到原来的按钮。
两种视图共用底部评论框，正文超过四行时默认折叠。
执行记录和事项历史保留独立入口。

Desktop Discussion lists comments and replies newest first and retains the
By author, @Me and Unread filters. A one-line quote links to the original
message with a way back to the reply. View conversation shows the exchange
oldest first. Returning from a conversation or quote restores the filters
and keyboard focus to the original control. Both views share the bottom
composer and preview up to four lines of each message. Execution history
and Issue history remain separate.

`IssueChatMessage` owns message avatars, timestamps, run disclosures, status
pills and execution actions. For inline replies, `IssueThreadReplyComposer` owns the complete
reply input, attachment chips, uploads, send state and inline errors. Desktop
wrappers provide runtime callbacks and rich-content services. Web wrappers
provide backend callbacks. Do not reimplement these components in a host.
`IssueActivityFeed` owns the activity layout, heading, count, ordering label,
loading and empty states, list and composer container in both hosts. Hosts
retain the original record identities and supply data and action callbacks.
Legacy REST comments must not be disguised as ProjectChat messages to reuse
presentation. Both record types use `IssueActivityAvatar` and the shared
message/card presentation.

`IssueActivityTools` 统一 PC 与 Web 的批准、拒绝、立即执行、重跑、验收和
执行状态按钮及显示条件。宿主只提供实际可用的操作。审批使用服务端授权或
明确匹配的机器人创建者身份；身份缺失不能视为匹配。Web 从 ProjectChat
快照读取当前用户，批准／拒绝携带 Issue 所属项目和版本。重跑复用
`selectActivityRerunModel` 与 `startTaskAiRun`，选择最后一次用户请求的模型，
使用默认独立任务设备，不沿用评论框中的代码目录。Web 的主评论、回复和
工具栏共享一个执行目录；工具栏与主评论共享 Issue 操作锁而不清空草稿。

`IssueActivityTools` owns both hosts' approval, rejection, run-now, rerun,
acceptance and execution-status controls and visibility rules. Hosts supply
working action callbacks. Approval requires an explicit backend capability or
a known matching robot creator. Missing identities never match. Web reads the
user from the ProjectChat snapshot and sends the owning project and Issue
version when approving/rejecting. Rerun uses `selectActivityRerunModel` and
`startTaskAiRun`, the last user-requested model and the default standalone device,
independently of the comment composer's selected code workspace. Browser main
comments, replies and tools share one execution catalog. Tools share the Issue
operation lock with the main composer and preserve the comment draft.

```mermaid
flowchart LR
  PC[Desktop activity adapter] --> Tools[Shared IssueActivityTools]
  Web[Browser activity adapter] --> Tools
  Web --> Actions[Versioned Issue approve, reject and update API]
  Web --> Rerun[Shared model selection and startTaskAiRun]
  PC --> Rerun
  Catalog[Browser Issue execution catalog] --> Web
  Catalog --> Main[Main comment composer]
  Catalog --> Replies[Card replies]
  Lock[Issue operation lock and retained draft] --> Web
  Lock --> Main
```

## Replies and attachments

For Issue replies, keep the draft and attachments on failure and clear the
submitted revision only on success. Uploading files block submission. IME confirmation
and Shift+Enter never submit. Status normalization and terminal-message
precedence live beside the shared message component.
`IssueMainCommentComposer` owns the main textarea, settings/attachment/send
toolbar, keyboard and paste behavior, and mention selection. Both hosts use
`ComposerAttachmentBadges` and `AttachmentImageView` for document/text cards,
upload thumbnails and image resource lifecycle. The desktop host supplies the
native task image lightbox through the shared image services. The browser uses
the shared lightbox.
Card replies share the same queue presentation, scheduler and dispatcher.
Persist and execute a reply only after its owning card's session becomes idle.
A busy card must not block a different idle card. A persisted reply is removed
from the queue even when its execution fails, so retry never duplicates the
user comment. Pending entries and in-flight claims outlive drawer remounts.
Activity-owned runtime addresses remain authoritative even before they appear
in the runtime-work list. Only an explicit session-not-found response permits
recreating the session.

## Execution status and cancellation

活动卡片和执行详情必须显示同一次执行的事实。两端复用
`activity-execution-turn` 的匹配与状态规则；只有完整历史中的唯一执行、
唯一轮次才允许关联旧记录。确认后的轮次关联保留到 Issue 关闭，后续轮次
不得覆盖旧执行结果。空历史且执行器明确空闲时显示状态待核实，读取失败
不能伪装成成功。Web 的 `RuntimeConversationScope` 按设备和任务复用已打开
的会话；只查看活动列表不加载全部历史，关闭详情继续订阅已访问的执行，
关闭或切换 Issue 时释放订阅。重新打开详情刷新事实并保留已确认的历史。

Activity cards and execution details use the shared `activity-execution-turn`
identity and status rules. Legacy association requires complete history with
exactly one execution and one turn. Keep verified turn identity until the Issue
closes. Later turns cannot overwrite an earlier execution's outcome. Empty
history with confirmed idle execution means unknown. Failed reads never prove
success. Web's `RuntimeConversationScope` shares visited sessions by device and
task. Activity lists do not eagerly load history. Closing a viewer retains its
live subscription. Closing or changing the Issue releases it. Reopening refreshes
facts while preserving confirmed history.

两端活动区的停止操作使用 `useIssueExecutionCancellation`：阻止重复提交，
在共享活动区显示可重试的错误，忽略已关闭 Issue 的迟到响应，不自行生成
终态。Both activity hosts use `useIssueExecutionCancellation` to prevent duplicate
submissions, show retryable errors in the shared feed, ignore stale Issue
responses, and leave terminal outcomes to the executor.

```mermaid
flowchart LR
  Feed[Activity message] --> Identity[Shared execution identity and status]
  Viewer[Web execution viewer] --> Scope[Issue scope: device and task]
  Scope --> Session[Shared runtime conversation session]
  Session --> Identity
  Identity --> Badge[Shared card and dialog badges]
  Native[Desktop conversation cache and lifecycle] --> Identity
  Feed --> Stop[Shared cancellation hook]
  Stop --> Runtime[Addressed executor cancel]
  Stop --> Error[Shared activity error alert]
```

Browser history invalidation discards stale live busy flags and pauses queue
dispatch until subscriptions and the refreshed runtime catalog are ready.

## Activity scrolling and dispatch

`useIssueActivityScroll` owns activity-list scrolling for both hosts. A new
parent comment reveals the list top. A card reply follows only that card's
bottom. Incoming activity alone never moves the list. User scrolling away or
a terminal response ends following, and linear mode never scrolls the outer
Issue drawer. Draft operations and queue claims live above individual drawers
so closing and reopening a drawer cannot send a pending operation twice.

```mermaid
flowchart LR
  Reply[Shared reply composer] --> Queue[Shared reply queue store]
  Queue --> Ready{Owning session idle?}
  Ready -->|No| Queue
  Ready -->|Yes| Dispatch[Shared reply dispatcher]
  Dispatch --> Persist[ProjectChat reply under original root]
  Persist --> Kind{Execution owner}
  Kind -->|Codex| Run[Shared startTaskAiRun]
  Kind -->|Wegent| Team[ProjectChat team continuation]
  Kind -->|Custom manager| Manager[Manager response and runtime send]
  Run --> Native[Native runtime port]
  Run --> HTTP[HTTP runtime port]
```

## Comments and workspace selection

The main comment uses the shared `startTaskAiRun` orchestration. A top-level
comment creates a new session. A reply continues its own card's address. Bind
the Issue, create its durable agent response, and subscribe to runtime failure
events before dispatch. A rejected start closes the pending response and rolls
back the binding. An ambiguous create timeout retains the binding so a
possibly running task stays inspectable and is never automatically duplicated.
The browser main composer uses runtime attachment uploads, then imports their
actual context IDs into the Issue attachment store. Repeated imports return
the existing attachment identities so retrying comment persistence preserves
its links. Drafts clear after persistence, even if execution later fails.

`ProjectWorkBar` and its project/workspace option logic are shared. Host wrappers
provide localization, viewport and desktop contribution slots. Code workspace
selection belongs to the comment. The assignee record is not an implicit
workspace selection. The HTTP adapter uses the actual device/workspace and
project identity selected by this menu. Both hosts use the same model identity
encoding, provider options, permissions and automatic model resolution.

```mermaid
sequenceDiagram
  participant Composer as Shared main comment UI
  participant Chat as ProjectChat
  participant Run as Shared startTaskAiRun
  participant Host as Native / HTTP runtime bridge
  Composer->>Chat: Persist user comment
  Composer->>Run: Start comment with selected model and workspace
  Run->>Host: Prepare runtime task
  Host->>Run: Bind Issue and establish response + event subscription
  Run->>Chat: Start durable agent response
  Host->>Host: Dispatch runtime create
  Host-->>Run: Accepted or explicit failure
  Run-->>Composer: Refresh binding / show failure
```

## Theme and portals

Desktop appearance and the Web collaboration scope obtain palette, typography
and semantic aliases from `resolveThemeVariables`. Web retains its document's
light/dark selection. Desktop retains its user appearance preferences. Shared
portal roots carry the scope's tokens through `useCollaborationPortalTheme`.
They must not inherit the Web shell's unrelated palette after leaving the
board DOM. The theme scope adds no layout box. Outside a scope, desktop
portals continue to inherit the document appearance.

Both Tailwind builds consume `@wegent/collaboration/tailwind-preset`. Shared
styles load the corresponding semantic font sizes and overlay-layer tokens.
Web global focus resets and universal theme transitions must exclude the
collaboration theme scope, including portals. The scope uses the PC font
rasterization defaults. Do not add Web-only smoothing or text-rendering
overrides. Use explicit transition properties when a Tailwind animation
plugin makes a shared duration or easing utility ambiguous.

Semantic heading roles are defined once in the shared Tailwind preset. Hosts
must not redefine those roles or leave a shared editor dependent on native CSS.

## Shared component map

```mermaid
flowchart TD
  Chat[Shared ProjectChat transport] --> Web[Web API adapter]
  Chat --> Desktop[Desktop runtime adapter]
  Chat --> IssueScope[Filter messages by current Issue]
  IssueScope --> Feed
  Catalog[Account devices and workspaces] --> Policy[Browser remote-control eligibility]
  Policy --> Models[Eligible device model catalog and execution target]
  Policy --> Gate[Runtime device access boundary]
  Gate --> Allowed[Allowed: mount goal and conversation readers]
  Gate --> Restricted[APP: PC-app guidance without runtime requests]
  Gate --> Error[Catalog failure: visible error and retry]
  RPC[Shared runtime RPC: device routing, events and transcript transport] --> Desktop
  RPC --> Web
  Projection[Shared transcript normalization and turn merge/update/projection] --> Desktop
  Projection --> Web
  Identity[Execution DTO: distinct execution, backend task and runtime address] --> Web
  Web --> Shared[Shared board and Issue editor]
  Desktop --> Shared
  Theme[Shared desktop palette and typography] --> Web
  Theme --> Desktop
  Web --> Scope[CollaborationTheme and portal roots]
  Desktop --> Root[applyAppearance root tokens]
  Shared --> Board[ProjectBoardBody and ProjectBoardGroupPicker]
  Board --> Dnd[Shared pointer sensor, collision and drop resolver]
  Dnd --> Overlay[ProjectBoardDragOverlay]
  Board --> Card[IssueBoardCard]
  Card --> Drag[Shared card drag and drop registration]
  Card --> Progress[IssueCardTaskSummary and task-selection popup]
  Progress --> CardProjection[Shared runtimeTaskProgress and response preview]
  CardProjection --> Projection
  Web --> BoardRuntime[Board runtime-work adapter: actual device/task bindings]
  BoardRuntime --> Progress
  Shared --> Drawers[IssueConversationDrawers]
  Shared --> Activity[IssueActivityThread]
  Shared --> Feed[IssueActivityFeed: header, list, loading, empty state and footer]
  Feed --> ActivityTools[IssueActivityTools: approval, status, rerun and acceptance]
  Web --> ToolActions[Versioned Issue API and shared rerun pipeline]
  ToolActions --> ActivityTools
  Desktop --> ActivityTools
  Feed --> Activity
  Activity --> Message[IssueChatMessage and IssueActivityContent]
  Message --> Facts[Shared activity execution turn identity and status]
  Message --> Cancel[Shared addressed cancellation and error state]
  Web --> Sessions[Issue-scoped visited runtime sessions]
  Sessions --> Facts
  Desktop --> Facts
  Activity --> Reply[IssueThreadReplyComposer]
  Shared --> Composer[IssueMainCommentComposer]
  Composer --> Controls[Shared ModelSelector and PermissionModeSelector]
  Composer --> Editor[Shared ComposerProseMirrorEditor: Markdown schema, selection and editing]
  Editor --> EditorHost[Host window focus, empty-caret policy and catalog icon resolution]
  Editor --> LinkEditor[Shared LinkEditPopover with themed portal roots]
  Controls --> Menu[Shared ActionMenu, keyboard hints and themed portal roots]
  Composer --> Attachments[ComposerAttachmentBadges and AttachmentImageView]
  Web --> Content[Execution content and action slots]
  Desktop --> Content
  Content --> Drawers
  Content --> Execution[RuntimeExecutionConversation: execution modal and complete conversation]
  Execution --> ExecutionChrome[RuntimeExecutionDetails: status, actions, retry and modal chrome]
  Execution --> Scroll
  Web --> Session[Runtime conversation session: history, live events, paging and cleanup]
  Session --> Projection
  Session --> RPC
  Session --> Execution
  Drawers --> TaskPanel[IssueTaskConversationPanel: PC sidebar header and surface]
  TaskPanel --> SideLayout[TemporaryConversationLayout: transcript and composer placement]
  SideLayout --> Scroll
  SideLayout --> TaskComposer[ProjectChatComposerSurface: native form and responsive styles]
  TaskComposer --> Toolbar[ComposerToolbar: context menu, mode, permissions, model and sending]
  TaskComposer --> Editor
  Toolbar --> Controls
  Web --> Drafts[Task-scoped browser drafts shared by board popups and drawers]
  Drafts --> TaskComposer
  Progress --> SideLayout
  Cards --> RuntimeQuestions[Answer and ignore through the addressed runtime]
  RuntimeQuestions --> Session
  Content --> History[MessageTurnNavigation: markers, previews and history loading]
  Content --> Cards[Shared file changes, references, plans, runtime questions and selection actions]
  Cards --> Markdown
  Content --> Scroll[ScrollableMessageArea: history loading, restoration and streaming follow]
  Scroll --> List[MessageList: visible rows, virtual measurements, selection and editing]
  List --> User[UserMessage: Markdown, mentions, images, attachments and comments]
  User --> Edit[UserMessageEditForm and ComposerTextInput]
  Edit --> InputPolicy[Shared IME, submit, transfers and link editing]
  Edit --> Editor
  List --> Assistant[AssistantMessage: ordered timeline, final response, failures and artifacts]
  Assistant --> ConversationTools[ToolBlocksDisplay and ToolBlockItem: commands, edits, searches and subagents]
  Assistant --> Images[GeneratedImageGallery with host image services]
  Assistant --> Actions[MessageHoverActions with shared clipboard services]
  Content --> Preview[CodeCommentPreview and ImSourceBadge]
  Content --> Viewport[Shared viewport cache, validated height estimates and TanStack virtualizer]
  ConversationTools --> ToolHost[Host file reads, URL opening, settings navigation and telemetry]
  Message --> Markdown[Shared AssistantMarkdown: code, tables, diagrams, links and images]
  Web --> Services[MarkdownServices: links, clipboard, attachments and theme]
  Desktop --> Services
  Services --> Markdown
  Content --> Composer
```
