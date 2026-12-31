---
sidebar_position: 3
---

# 会话阅读与执行 · Conversations and execution

阅读历史时保留文字位置，跟随最新消息时保持贴底。任务、轮次和消息投递各自拥有独立状态。

Preserve the text under the reader’s eye when reading history and stay pinned when following the latest message. Keep task, turn and delivery state distinct.

[设计规范 · Design guide](../../../wework/DESIGN.md)

- [Personal assistant](#personal-assistant) · [Reading position and scrolling](#reading-position-and-scrolling) · [Task and turn identity](#task-and-turn-identity) · [Execution viewers](#execution-viewers) · [Runtime transport and ownership](#runtime-transport-and-ownership)
- [Messages and annotations](#messages-and-annotations) · [Markdown and math](#markdown-and-math) · [Tools and references](#tools-and-references)
- [Assistant output and inline visualization](#assistant-output-and-inline-visualization) · [Native wheel verification](#native-wheel-verification) · [Retry and file changes](#retry-and-file-changes) · [Temporary conversations and queues](#temporary-conversations-and-queues)

## Personal assistant

- Personal assistant conversations use blue user bubbles and neutral gray
  assistant bubbles, with separate light and dark values.
  The transcript and composer share the same `min(48rem, calc(100% - 2rem))`
  column so left and right edges stay aligned at every width, and both sides
  scale text bubbles to `min(88%, calc(100% - 72px))` of that column (`16px`
  horizontal padding) to keep clear opposite-edge separation. Assistant
  acknowledgements and replies appear as independent bubbles. While awaiting a
  reply, the thread shows a compact thinking indicator. In the default
  assistant, a live start or progress update shows one icon and three dots for
  up to six seconds. Select the icon locally from the latest activity. Use a
  brain for thinking, a magnifying glass for search, a file for reading, a bot
  for delegation, and an hourglass while waiting for results. Keep the dots
  mounted when the icon changes. The first visible text replaces the indicator.
  Replies use the same conversation cache and Markdown buffering as other
  desktop chats. A new progress update can bring back the dots after an
  acknowledgement.
  Recent tasks remain in Assistant details. Tool timelines and elapsed time
  stay in task conversations.
  On send, submitted text travels from the composer to its
  user bubble with a short transition that respects reduced motion.

## Reading position and scrolling

- In an active desktop thread, the workbench viewport owns vertical scrolling.
  Its conversation column must be a `min-height: 100%`, non-shrinking flex
  column, with the composer rendered as the sticky footer inside that flow.
  Short threads start at the top, leaving spare space between the messages and
  the bottom composer. Long and virtualized threads grow naturally. End anchoring
  controls overflow scrolling, not vertical message alignment. Keep bottom following
  stable across delayed virtual measurements, but stop following immediately after
  an explicit user scroll.
- The active-thread viewport uses normal `0..scrollHeight-clientHeight`
  coordinates. The overlay scrollbar maps its track, thumb, pointer and keyboard
  to that same range. Keep it at the workbench's outer edge and reuse sidebar
  theme tokens. Track clicks and thumb drags are explicit reader input.
- TanStack owns ordinary prepend/append anchoring. One `resizeItem` writer owns
  synchronous Markdown and ResizeObserver measurements. The waiting indicator
  is a virtual row. Prefix and footer geometry are counted exactly once.
  Reading pauses end-follow immediately, including upward movement within the
  bottom tolerance. Text anchoring corrects only residual reflow after actual
  virtualizer compensation. Keep streaming follow separate from an explicit
  jump to the bottom.
- While the scrollbar is held, its pointer owns the viewport and measured height
  changes keep the grabbed thumb point under that pointer. Disable both row and
  text compensation during the drag. Release samples the new reading position.

切换任务只恢复该任务的视口，不播放滚动动画。离开时正在阅读历史内容，切回后保持同一
文字在视口中的位置，主动回到底部后才继续跟随；离开时已经贴底，则切回后保持贴底。
实时阅读和切换恢复共用消息、运行时条目与 Markdown 分块内的文字锚点。占位文本与实际
Markdown 的字符数不同，不能把整段内容中的字符偏移当作稳定阅读位置。
后台在同一段尾追加文字时，保留已采样文字的字符位置。

Task switching restores the task's viewport without scroll animation. Preserve a
reader's text position until they explicitly return to the bottom. Restore bottom
pinning when the task was already pinned. Live reading and saved restoration use
the same text anchor within its message, runtime item and Markdown chunk. A
whole-item character offset is unstable when chunks switch between raw Markdown
placeholders and rendered markup.
Appending to the anchored paragraph preserves its sampled character position.

虚拟列表的排版输入来自稳定的正文样式和根字号，不能从当前已挂载的消息段落取样。
计划预览等紧凑卡片有不同的行高；滚动导致它们成为首个段落时，不得清空整份列表的
测量缓存，否则会形成估算、挂载和滚动相互触发的布局循环，使输入框也离开底部。

Virtual layout inputs come from stable body styles and the root font size, never
from whichever message paragraph happens to be mounted. Compact plan previews
use another line height. Their appearance in the virtual range must not invalidate
all row measurements and create an estimate, mount and scroll feedback loop that
also displaces the composer.

恢复任务或挂载 Markdown 时，行高在布局阶段用同一测量函数提交给 TanStack，再注册
后续尺寸观察。原生滚动事件尚未结束不代表行高可以延迟到下一帧，否则短回复会先以
流式估算高度出现，再把文字推回实际位置。

Restore and Markdown mount commit actual row sizes through the same measurement
function and TanStack writer in the layout phase, then register ongoing observation.
An outstanding native scroll event must not defer the initial size until another
frame and expose a streaming estimate in place of a short reply.

已挂载的消息行保持在正常文档流中，估算高度仅为未挂载内容留位。不能用缓存行高
绝对定位可见消息或固定整个列表高度，否则列宽变化后，真实换行会越过旧行坐标，
造成叠字，并让输入框进入正文区域。

Mounted message rows stay in normal document flow. Estimates reserve space only
for unmounted content. Cached heights must not absolutely position visible rows
or fix the entire list height. Wrapping after a column resize can cross stale
coordinates, overlap messages and put the composer inside the transcript.

流式回复使用原生平滑滚动。点击「下拉到底」时，若距离超过两屏且下方仍有虚拟占位，
直接跳到最新内容。其他情况使用 260 毫秒的三次缓出，距离底部 24 像素以内直接贴底。
内容增高时将新增距离分摊到剩余时间内。开启「减少动态效果」时直接贴底。
用户滚动、导航、暂停或切换会话时立即取消动画。

Streaming uses native smooth scrolling. The bottom button jumps immediately
when more than two viewport heights remain and rows below are virtualized.
Otherwise, use a 260 ms cubic ease-out and snap within 24 px of the live end.
Absorb content growth within the remaining time. Reduced motion skips animation.
Reader input, navigation, suspension and conversation changes cancel motion.

```mermaid
flowchart LR
    Start[Bottom button] --> Skip{Reduced motion or distant virtual rows?}
    Skip -->|Yes| End[Align to live bottom]
    Skip -->|No| Frame[Measure remaining distance and time]
    Frame -->|Within 24 px or out of time| End
    Frame -->|Continue| Ease[Advance cubic ease-out]
    Ease --> Frame
    Frame -->|Interrupted| Cancel[Cancel pending frame]
```

## Task and turn identity

- 分栏中的编辑器状态必须按任务作用域隔离，包括未发送文本、附件、上传进度和
  上传错误；一个分栏的粘贴、移除或发送操作不得改变其他分栏的编辑器。
- Composer state in split panes must be isolated by task scope, including
  unsent text, attachments, upload progress, and upload errors. Pasting,
  removing, or sending in one pane must not change another pane's composer.
- Keep task execution lifecycle state separate from conversation delivery
  state. The runtime task state machine owns execution, turns, and goals. The
  conversation queue reducer owns queued messages and guidance delivery.
- Runtime conversation events are keyed by task address and must update the
  shared conversation cache even when that task's pane is not active or
  mounted.
- Turn lifecycle events are additionally keyed by turn identity. A settlement
  from an older turn must not clear the running state of a newer active turn.
- Keep accepted guidance pending until the runtime confirms application.
  Match `response.guidance.applied` by `clientGuidanceId` in the addressed
  conversation. The main workbench requires this ID. The shared conversation
  queue, including temporary chats, can also reconcile applied IDs from
  canonical history. It may match message text only when the event omits the
  ID. A different ID must never consume a pending item with identical text.
- Returning to a conversation before its guidance is applied must restore the
  pending guidance item. After it is applied, returning must show exactly one
  user guidance message and no pending guidance item.
- UI labels such as “Guiding” are projections of typed delivery state. Do not
  use localized display text as state or transition input.
- Navigation between tasks must not leak queue state into the newly active
  conversation, and reopening a background task must show every event received
  while it was inactive.

## Execution viewers

`RuntimeExecutionDetails` owns the desktop execution dialog chrome, status
badges, metadata, stop state, transcript error/retry state and footer actions.
Its host supplies the authoritative runtime session, transcript body and real
callbacks. Never enable an action without its handler.
`MessageTurnNavigation` owns history markers, hover previews, missing-history
loading and scroll targeting. Turn projection and DOM geometry live in shared
helpers. Native wrappers supply only the locale. Navigation portals inherit
the same theme as their conversation.

`RuntimeExecutionConversation` owns the entire execution modal, including its
`ScrollableMessageArea`. Desktop and browser adapters supply session data and
real file services. Execution-status actions open this modal. Task-title
actions instead open `IssueTaskConversationPanel` in the adjacent drawer.
These actions must remain distinct. Preserve the Issue editor and its draft
while opening or closing either surface.

Browser execution sessions subscribe before loading history, preserve newer
live state when an older snapshot completes, and invalidate pending requests
and subscriptions on cleanup. They use the desktop turn reducers and paging
rules from shared core. Workspace attachment reads use the same path, chunk,
size and complete-file validation as desktop. Device commands and attachment
HTTP transport remain host services.

## Runtime transport and ownership

Runtime RPC transport belongs to `@wegent/chat-core`. Both hosts must use the
same request envelope, acknowledgement deadlines, compressed response decoding
and event contract. Authentication and socket discovery remain host services.
`response-api-stream` decodes native response events. `runtime-stream-handlers`
maps them to the same scoped turn actions for both hosts. Desktop development
diagnostics are explicit options, never `import.meta.env` in shared code.
Web binds task-title links through the Issue's device/task binding to
`IssueTaskConversation`. Execution-status actions open the execution modal.
Browser task drafts, selected options and uploads are scoped by device/task
at the collaboration app boundary and survive switching between a board
progress popup and the second drawer. Closing either surface does not discard
uploads or release an in-flight submission lock. Both hosts use
`ProjectChatComposerSurface`, `ComposerToolbar`, `AddContextMenu` and the
same ProseMirror input policy. Host adapters supply model catalogs, attachment
APIs and runtime commands. Browser continuation must send the backend's
`modelSelection` contract. Separate modelId/modelOptions fields do not
configure a backend execution. Rejected requests retain the draft and files.
Browser question cards send the canonical `requestUserInputResponse` to the
original runtime address and mark the matching turn block answered only
after acceptance. Rejected answers remain editable. Ignoring a question
hides it only after the stop request succeeds. Answer and ignore cannot race.
The Web host registers `RuntimeConversationClient` on `SharedWorkspaceApi`
for canonical transcript reads, scoped live events and accepted stop requests.
Missing canonical turns and subscription/stop failures remain explicit errors.
`IssueExecutionDetails` consumes this port and the canonical runtime-work API
for current task/model/device metadata. The desktop cloud adapter and Web
share `createRuntimeConversationApi` for listing, sending, guidance and
cancellation. A ProjectChat comment write must never stand in for execution.
`@wegent/chat-core/runtime` owns transcript, turn, message, attachment, tool
block, file-change and context-usage contracts. Desktop API types re-export
them so Web and desktop cannot silently reduce different transcript shapes.
Execution DTOs preserve the actual runtime device/task address separately from
the execution ID and backend task ID. An unbound run has no conversation
address and must never borrow its execution ID as a task ID.

## Messages and annotations

`MessageHoverActions` owns copy/edit/fork controls and localized time
labels. `MessageList` owns the complete message-row composition, visibility,
virtual measurements, text selection and edit lifecycle. `UserMessage` and
`UserMessageEditForm` preserve native rich Markdown, image/document attachment
layout, mentions, code comments, collapse controls and edit submission. Hosts
provide user-message services for files, images, plugin navigation, editor
focus/transfer handling and preview boundaries. Reference tokens keep their
source URI even when no host action exists. Those tokens are marked disabled.
`ScrollableMessageArea` owns the complete scroll surface, history loading,
turn navigation, saved reading positions, text anchors during width changes
and streaming follow. Its controller and geometry helpers preserve the native
normal DOM coordinates and explicit viewport ownership. Hosts supply real loaders and explicit rendering
capabilities. Missing history remains visible but cannot be clicked without
a loader. Desktop adapters share their visualization and measurement services.

`CodeCommentPreview` owns code/browser annotation content and hover/focus timing.
Hosts can supply a right viewport boundary, without embedding desktop DOM
selectors in shared code. Its portal inherits collaboration theme variables.
`ImSourceBadge` retains authoritative channel labels and shared localized names.
Runtime transcript normalization and turn merge/update/projection also belong
to `@wegent/chat-core`. Both hosts must preserve canonical turn IDs, ordered
tool blocks, terminal outcomes, guidance splits, reference metadata and
code/browser comments. Native adapters reexport these shared functions.
Transport effects remain outside the pure turn state machine.
Full runtime conversation/annotation contracts and live activity projection
belong to `@wegent/chat-core/runtime-conversation` and related core modules.
`conversationViewportCache`, `messagePretextLayout` and
`useConversationVirtualizer` preserve the bounded LRU cache, typography-aware
estimates and standard TanStack chat anchoring. Native conversation
eviction must also clear the corresponding shared viewport entry.

## Markdown and math

`AssistantMarkdown` owns the streaming parser, typography, code highlighting,
tables and expansion dialogs, diagram preview/export, links and image states.
Both activity adapters call it through `IssueActivityMarkdown`. There is no
host override for the message body. `MarkdownServices` supplies clipboard,
navigation, attachment loading and theme. Local file reads and local HTML
visualization hosts remain desktop capabilities. Parser behavior must be
tested with the real renderer. Web host tests may mock the ESM parser boundary.

桌面端数学公式由共享 `AssistantMarkdown` 统一排版。参考 Codex 的
KaTeX 路径，支持 `\(…\)`、`\[…\]`、`$…$`、`$$…$$` 和 `math`
代码块。解析器先识别真正的数学节点，再将 TeX 分隔符转换为 Streamdown
支持的美元分隔符；保留引用、列表缩进、代码示例与链接目标。单美元公式
不接受两端空白或紧随数字的结束符，避免将常见金额识别为公式。
展示公式只在可容纳块的 Markdown 容器中展开；表格、标题、强调与链接
标签中的公式保留行内形式，不能插入换行破坏容器。
KaTeX 使用其开源发行包的专用数学字体、HTML 与 MathML 输出；禁用可信
HTML 命令。长行间公式在消息内横向滚动，原始消息及复制内容保持不变。

Desktop math belongs to shared `AssistantMarkdown`. Like Codex, it uses
KaTeX for inline and display TeX, dollar delimiters and `math` fences. Only
parsed math nodes have their TeX delimiters normalized before Streamdown's
block splitting and streaming completion. Quotes, list indentation, code,
link destinations and common currency text retain their Markdown meaning.
Display delimiters expand only in block-capable Markdown containers. Table
cells, headings, emphasis and link labels retain inline math without inserted
line breaks.
KaTeX's open-source math fonts, HTML and MathML are bundled locally, with
trusted HTML commands disabled. Display equations scroll horizontally within
the message. Stored messages and message-copy content remain unchanged.

```mermaid
flowchart LR
  Source[Original message] --> Parse[Markdown parser with math delimiters]
  Parse --> Normalize[Normalize parsed TeX using block and inline container boundaries]
  Normalize --> Streamdown[Streamdown blocks and streaming completion]
  Streamdown --> Math[Remark math nodes]
  Math --> Sanitize[Existing HTML sanitization]
  Sanitize --> KaTeX[KaTeX HTML and MathML]
  Parse --> Literal[Code, links and escaped text remain literal]
```

## Tools and references

The shared package also owns the presentation of
`FileChangesCard` (including hover diffs and revert confirmation),
`CodexReferenceList`, `CodexMemoryCitations`, `AssistantThinkingIndicator`,
`SelectionActionsPopover`, `AssistantPlanCard`, and `RequestUserInputCard`.
`ConversationTranslationProvider` supplies the common locale. Desktop adapters
additionally provide Markdown platform services. File/review callbacks retain
original paths, line ranges, turn IDs and artifacts. User-input payloads,
response matching and IME handling are shared core contracts, not host UI
logic. Portals keep the conversation theme.

Tool output rendering, grouping, duration tracking, expansion state, inline
diffs and file-change animations are shared by `ToolBlocksDisplay` and
`ToolBlockItem`. Keep their focused processing, detail, label and diff modules
independent of desktop imports. Markdown services provide local image reads
and external URL opening. `ToolInteractionServices` provides settings
navigation and output-action telemetry. A host without a settings action
cannot expose an enabled settings button. Tool summary plurals use the same
locale rules in both hosts. Explicit transition properties avoid collisions
with the Web animation plugin.

Tool detail and group expansion belong to a conversation, canonical turn and
stable member block IDs. Transcript reconciliation can change an assistant
view's guidance anchor while retaining the same tools. Remounting that view
must read the existing tool state. Groups use member IDs rather than segment
positions. Messages without a canonical turn retain their message scope.
Completed-response shell expansion remains local to its assistant view and
includes expanded tools belonging to that view.

```mermaid
sequenceDiagram
  participant User
  participant View as Assistant view
  participant Store as Shared expansion state
  participant Projection as Canonical turn projection
  User->>View: Expand tool detail
  View->>Store: Store conversation + turn + call ID
  Projection->>View: Reconcile guidance anchor and replace view ID
  View->>Store: Read the same conversation + turn + call ID
  Store-->>View: Keep tool detail expanded during final text
  View->>Store: Collapse only this view's member tools on shell close
```

## Assistant output and inline visualization

`AssistantMessage` owns the complete assistant row, including the order of
response text and processing blocks, guidance segments, interrupted-run timing,
failure details, retry controls, generated-image galleries and final artifacts.
Its native adapter supplies image loading/downloading and inline visualization
services. The Executor advertises the inline visualization contract through
Codex developer instructions on thread start, resume, and fork. Text-only
auxiliary threads do not receive it. Generated fragments use unique durable
task-owned paths and an absolute `visualize` content reference in the final
response. Codex keeps that reference in its normal transcript. Replaying a
message reads the original file through the desktop file service and runs it
in an opaque-origin `allow-scripts` iframe. The host owns a complete HTML
document in standards mode and reports its intrinsic content height to size
the frame. Fragments supply scoped styles and local interactions using the
documented host theme tokens. They do not depend
on a ChatGPT widget bridge. Inline fragments are response content. An explicit
export is a separate deliverable. Loading failures remain visible and retryable.
The visualization host is transparent and unframed. The generated content owns
its cards and borders so the conversation never adds a second enclosing panel.

Expanding a loaded preview moves its live sandbox into a dialog and reserves
the measured inline height in the transcript. The dialog owns zoom and scroll
until the same frame returns to the message. When its pane is hidden, the
dialog stays mounted but relinquishes visibility and focus. Opening the page in the right
browser uses the owning pane's navigation guard and opens the original local
HTML file in a new tab. The tab loads independently of the sandbox and its
temporary input. Only a host control can request this navigation.

The sandbox contains native scroll chaining at its document root. Wheel input
stays native while an internal scroll region can consume it. At a boundary the
bridge consumes the internal remainder and forwards only the remaining pixel
delta. The host dispatches wheel input through the existing conversation scroll
controller before moving its actual viewport, so user scrolling cannot be
mistaken for a layout change and snapped back to the bottom. Custom controls
that cancel wheel events and internal overscroll containment keep ownership.

```mermaid
sequenceDiagram
  participant Executor
  participant Codex as Codex CLI / app-server
  participant Storage as Task files + Codex transcript
  participant Markdown as Shared message renderer
  participant Host as Desktop visualization host
  Executor->>Codex: Start / resume / fork with visualization instructions
  Codex->>Storage: Write unique HTML fragment and final absolute reference
  Storage->>Markdown: Stream or replay unchanged assistant message
  Markdown->>Host: Parsed visualization reference
  Host->>Storage: Read complete HTML through desktop file service
  Storage-->>Host: Fragment or explicit read failure
  Host->>Host: Compose HTML document in standards mode
  Host->>Host: Render sandbox, report content size, follow Wework theme
```

```mermaid
sequenceDiagram
  participant Wheel as Sandbox wheel input
  participant Region as Internal scroll regions
  participant Bridge as Opaque-origin message bridge
  participant Controller as Shared conversation scroll controller
  participant Viewport as Actual conversation viewport
  Wheel->>Region: Plan scroll consumption along event path
  alt Entire delta stays inside sandbox
    Region->>Region: Preserve native scrolling or control interaction
  else Delta reaches conversation
    Wheel->>Wheel: Cancel native chaining
    Wheel->>Region: Consume available internal distance
    Wheel->>Bridge: Post remaining pixel delta with frame token
    Bridge->>Bridge: Validate source, token and finite deltas
    Bridge->>Controller: Dispatch wheel to record user intent
    Bridge->>Viewport: Scroll once after intent is recorded
  end
```

## Native wheel verification

桌面 E2E 先激活操作所属的工作区标签页，等待控件可见，再将目标区域移入视口；
后台保留的 DOM 不能作为交互就绪的证明。通过 Chromium 输入协议命中实际 iframe 后发送原生滚轮，并逐条等待
回执；不能把跨进程 iframe 的输入直接送给主渲染器。鼠标移动前后观测同一输入点，
仅当其仍命中原 iframe 且位于目标区域内时发送滚轮；遮挡或移出目标直接报错，
附前后几何、命中元素及最近可识别祖先信息，不重试。祖先诊断限制层数和标识字段长度，
不读取文本。临时根页面被动监听器只记录可信原生事件，
在所有退出路径清理，并先于 debugger 使用权释放。回执不代表 DOM 已收到事件；
根页面探针只提供即时诊断，实际投递由业务断言确认。内联可视化输入、主工作台
截图、堆读取和持续媒体模拟共用 debugger 使用权，最后一个使用者释放时才断开自建连接，
外部检查器的连接始终由外部持有。意外断开使原有使用权失效，不能误关新连接。

Desktop E2E first activates the owning workspace tab, waits for visible
controls, and reveals the target region. Retained background DOM does not
establish interaction readiness. It dispatches native wheel input through Chromium hit testing and
awaits each protocol acknowledgement. Before
and after the mouse move, the fixed input point must hit the same owned iframe
and remain inside the target region. Occlusion or loss of the target fails with
both observations, without retries. Hit diagnostics include the nearest
identified ancestor with bounded traversal and identifier field lengths, without text.
A temporary passive root listener records
only trusted native events and is cleaned up on every exit before releasing
the debugger lease. Acknowledgements do not establish DOM delivery, and the
root probe is an immediate diagnostic snapshot. Business assertions verify
actual delivery. Inline
visualization input, main workbench screenshots, heap reads and persistent
media overrides share debugger leases. Only the final lease detaches a
connection owned by the workbench.
Externally attached inspectors retain ownership. Unexpected detachment
invalidates old leases so they cannot detach a replacement connection.

```mermaid
sequenceDiagram
  participant Test as Desktop E2E
  participant Lease as Shared debugger leases
  participant Chromium
  participant Frame as Opaque-origin iframe
  Test->>Test: Activate owning tab, wait for visibility and reveal target
  Test->>Lease: Acquire input lease
  Test->>Test: Install root probe, observe fixed point ownership and identified ancestor
  Test->>Chromium: Dispatch mouse move and await acknowledgement
  Chromium-->>Test: Acknowledge mouse move
  Test->>Test: Recheck point ownership and target region, fail if lost
  Test->>Chromium: Dispatch wheel at clipped frame coordinates
  Chromium->>Frame: Hit test and deliver trusted native input
  Chromium-->>Test: Acknowledge dispatch
  Test->>Test: Read trusted root events, finally remove probe
  Note over Test,Chromium: Dispatch acknowledgement does not establish DOM delivery
  Test->>Lease: Release input lease
  Note over Lease: Detach owned connection after the final consumer releases
```

## Retry and file changes

Retry and runtime file-change actions use shared orchestration. Hosts provide
the addressed send/command transport, structured API-error details and their
canonical session updater. A rejected retry removes only its optimistic user
message. File review uses the artifact's device/workspace. Revert publishes
the returned artifact status, including explicit conflict results.
Refreshing the same artifact must preserve a locally confirmed reverted or
conflicted status when history still reports it as active. A different
artifact remains authoritative. Model lookup matches the complete stored
provider/namespace/owner identity. Sending and retrying preserve that task's
settings even before its model catalog is loaded.

```mermaid
flowchart LR
  PC[PC temporary conversation] --> Actions[Shared retry and file-change actions]
  Web[Web conversation] --> Actions
  Actions --> Transport[Host runtime and device-command ports]
  Actions --> Turns[Host canonical conversation turns]
  Turns --> UI[Shared transcript and file-change cards]
```

## Temporary conversations and queues

`TemporaryConversationLayout` chooses its empty state from `messageCount`,
not from the presence of a host-supplied React element. Switching between
empty content and messages keeps the composer mounted.

Temporary conversation queues use one shared controller and the same
`ConversationQueuePanel`. Hosts supply addressed transport, lifecycle changes
and canonical-message updates. Queued content retains its attachments and
selected model. Busy rejections wait for a lifecycle transition. Other
failures stay visible and editable. Guidance remains pending until an applied
event or canonical history confirms it.

```mermaid
flowchart LR
  Composer[PC and Web composer] --> Queue[Shared conversation queue]
  Queue --> Panel[ConversationQueuePanel]
  Queue --> Ports[Host send and guidance ports]
  Ports --> Runtime[Addressed Runtime task]
  Runtime --> Lifecycle[Lifecycle and applied guidance events]
  Lifecycle --> Queue
  Ports --> Canonical[Canonical transcript]
```
