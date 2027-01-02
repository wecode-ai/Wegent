---
sidebar_position: 1
---

# 桌面工作台 · Desktop workbench

主窗口左右两栏从顶部开始，标题与操作属于当前内容区。切换窗口、刷新数据或打开通知时，保留用户的位置和有效选择。

Both panes start at the top edge of the main window. Preserve the reader’s position and valid selections across window changes, refreshes and notification navigation.

[设计规范 · Design guide](../../../wework/DESIGN.md)

- [Shell and sidebar](#shell-and-sidebar) · [New task home](#new-task-home) · [Title bar and window controls](#title-bar-and-window-controls)
- [Terminal and editors](#terminal-and-editors) · [Process explorer](#process-explorer) · [Devices and environments](#devices-and-environments) · [Smart app discovery](#smart-app-discovery)
- [Notification inbox and unread count](#notification-inbox-and-unread-count) · [Categories and read actions](#categories-and-read-actions) · [System notification routing](#system-notification-routing) · [Delivery preferences and new sources](#delivery-preferences-and-new-sources)

## Shell and sidebar

- First-launch default width is `300px`, matching the decoded persisted default.
  Clamp resize to `240px–520px` and preserve the user's choice. The supplied
  `1512px × 897px` logical-size capture shows a resized width of about `275px`.
  Screenshot-matched review artifacts must use that width.
- Follow the [desktop sidebar grid](../../../wework/DESIGN.md#53-sidebar).
  Single-line rows use a `32px` box with no extra gap, a `10px` radius,
  `14px` text and a `16px` icon box. Sortable and static rows share the
  same stride, including at the boundary between pinned tasks and projects.
- Align the title with the leading icon column. Follow the
  [header alignment rules](../../../wework/DESIGN.md#header-and-trailing-action-alignment).
  Place the Task views split button to the right of New task. Follow shared
  sidebar styles. Use the three-line filter icon for priority filtering.
  The left button runs the current action and the right arrow opens the
  menu. Give each half its own focus and pointer target.
- Reserve a leading icon column for optional project badges. Sibling labels
  must start on the same vertical line with or without a badge.
- Leading status icons may occupy reserved indentation only when their negative
  offset is fully contained by the row's left padding. Keep icons in the normal
  flex flow for shallow pinned and top-level task rows so the glyph and its hit
  target remain inside the sidebar viewport.
- Priority task entries are selectable two-line data rows rather than compact
  navigation rows. They use a `48px` minimum height so the title and `12px–14px`
  source metadata remain readable.
- Hover and active states use subtle neutral surface changes, not colored fills.
- Trailing task status icons use a neutral `16px` footprint. Running tasks
  show a four-dot chase, active goals add a pulsing center dot, and event
  waiting uses three fixed points with a clockwise chase. The indicators share
  a 24-frame cycle and pause offscreen, in a hidden window, or with reduced
  motion enabled. Keep the queue position readable beside the queue glyph
  and reserve emphasis for statuses that need user attention.
- Keep the sidebar base surface stable when the application window gains or
  loses focus. Window focus must not darken the task or work-items sidebar.
- Sortable sidebar rows must keep the sortable container separate from the
  pointer activator. The primary non-action area, including unused space beside
  a short label, may start pointer sorting after at least `6px` of movement.
  Trailing actions and metadata must remain outside the activator. Preserve
  keyboard sorting on the sortable container.
- Separate sections with whitespace. Keep the first project directly below its device row.
- Align the sidebar and work area from the top edge. Give each pane a 48px header on its own surface, separated by the same vertical rule as the body. Keep resize handles and transient menus above the frame. Mobile layouts and popout windows retain their own chrome.
- 桌面主窗口的 48px 窗口栏为系统窗口按钮留出安全区。左上角显示一条浅底待办提示，仅含固定的来源图标和灰色摘要，不加箭头或说明文字。短摘要不滚动。超宽摘要在开头短暂停留，自动横向滚动到末尾，停留片刻后回到开头。悬停、聚焦或手动滚动时暂停自动滚动。系统开启「减少动态效果」时仅支持手动滚动。手动操作支持触控板左右滑动、按住 Shift 转动滚轮、横向拖动或聚焦后按左右方向键。滚动不切换待办，也不改变未读状态。悬停可查看来源或快速回复支持的提问，点击在「待处理」打开原项。
- 多标签时，标签按标题定宽，切换标签或收起侧栏时标签栏起点保持不变。收起侧栏后，「工作台」右侧优先显示待办，没有待办时显示「搜索对话」和「新建任务」。新待办不能中断正在进行的搜索。进入「待处理」后，提示区域留给拖动窗口。单标签收起侧栏时隐藏提示和快捷操作，保留「工作台」。
- Leave native window controls clear. Show one pending preview in the upper
  left of the window bar. Use only a small source icon and a gray summary on a lightly
  tinted background. Omit arrows and extra labels. Keep the icon fixed.
  When the summary overflows, pause briefly at the start, scroll horizontally
  to the end, pause again and return to the start. Keep short summaries still.
  Pause automatic scrolling on hover, focus or manual scrolling. With reduced
  motion enabled, allow only manual scrolling. Support
  trackpad swipes, Shift + mouse wheel, dragging and the left and right
  arrow keys when focused. Scrolling preserves the item and its unread
  status. Hover or focus to open the same card as selecting a pending row, including its reply and Next actions. Click
  to open the same item in Pending.
  With multiple tabs, size tabs to fit their labels and keep the start of the
  tab strip fixed across selection and sidebar changes. When the sidebar is
  collapsed, show the pending preview to the right of Workbenches. Show Search
  conversations and New task there only when the queue is empty. Keep any
  open search intact when a new item arrives. Leave the preview area clear for
  dragging in Pending. With one tab and a collapsed sidebar, keep Workbenches
  visible and hide the preview and shortcuts.
- 在标题或标签页旁保留「+」（打开新标签页），用于打开其他视图、工具和扩展页面。独立窗口也保留「+」菜单。
- Place + (Open new tab) beside the title or tabs for other views, tools and
  extensions. Keep the + menu in detached windows. Opening another page shows
  tabs. Closing the last extra page restores the title.
- Command-click on macOS or Ctrl-click on Windows and Linux opens a sidebar
  destination or Issue in a separate top tab. Preserve the source page and reuse
  another independent tab for the same route. Pending rows open their source.
  Right-clicking individual rows offers Open in new tab and Open in new window.
  Keep existing row actions and distinguish moving a tab from opening a
  separate copy in another window.
  Keep nested actions, disclosure controls and ordinary clicks independent.
- Switching sidebar views restores each view’s last selected page without
  adding a top tab.
- 打开右栏时，标题区与正文的分隔线随栏宽同步移动。协作单页模式将「我的工作」和右侧「助理」放进各自顶栏，避免重复显示页面名称。
- 侧栏列表延伸到状态栏。状态栏左侧依次放置「登录 Wegent」、「插件」、设备数和设置齿轮。点击齿轮直接进入设置。登录后在原登录位置显示当前用户名。点击用户名、登录旁的下拉箭头或本地用户图标可打开「账户与设置」菜单。只有本机时，从该菜单打开「我的设备」。注册其他电脑、远程或云端设备后，点击云朵打开设备列表。云朵旁的数字与「我的设备」标题均显示在线设备总数，包括在线的本机和忙碌设备。所有设备都离线时显示 0。
- Keep each open side panel aligned with its header through resizes. The sidebar list extends to the status bar. On the left, show Sign in to Wegent, Plugins, the device count and the settings gear. After sign-in, replace the sign-in action with the current account name. The gear opens Settings directly. Open the account menu from the username, the arrow beside Sign in or the local user icon. Keep My devices in that menu when only this computer is registered. Otherwise the cloud icon opens the list. The icon and the My devices heading show the same online total, including busy devices and this computer when online. Show zero when all devices are offline. Pinned tools stay available in More tools.
- 四个视图共用窗口栏下方的标题行。左侧依次显示 WeWork 和「工作台」，右侧依次是放大镜和「…」（更多工具）。任务、助理和待办视图搜索会话，协作视图查找事项。菜单内容随视图切换。
- 主窗口的「工作台」在窄侧栏保留文字。收起或隐藏侧栏时，入口移至左上角侧栏开关旁。菜单只列本机已添加的自定义工作台。空列表显示提示。长列表单独滚动，分隔线下方固定显示「管理工作台」，点击进入「应用 → 智能工作台 → 市场」。
- 标题下方依次为任务、助理、协作、待办四个等宽标签。底线贯穿整栏，选中列下方居中显示 32×2px 下划线，计数徽标反色。空间不足时用图标代替文字，保留计数与可访问名称。常规窗口中，标签栏下方留 8px，主操作行高 32px，与列表首行的中心相距 32px。「新建任务」右侧的任务视图分体按钮沿用侧栏样式，三条横线表示优先级筛选。左侧图标执行当前操作，右侧箭头打开菜单。协作主操作行显示「新建事项」。助理视图的「交办工作」在标题行的「更多工具」中。新建或交办时在右侧填写。从其他标签进入待办时，左上角的 WeWork 标题换成「返回」。待处理跨来源排序，紧急、高优先级事项在前，其次是审批和阻塞进度的请求，再是待回复或待确认的事项，最后是其他进展。同级按时间从新到旧。有独立的运行时提问时，提问替代事项行，按请求类型排序。仅有协作讨论待回复时保留一条事项，紧急和高优先级保持原排序，其余提升至待回复级别。顶导提醒和每次进入待办默认选中列表首条，再按列表从上到下处理。顶导和列表共用小卡片，可在卡片内回答问题、回复讨论、发表评论或确认完成。「下一条」保留当前待办，「移至已处理」仅在本机收起提醒。点击待办条目显示浮层，点击「查看完整上下文」打开临时标签，详情铺满右侧，返回时关闭该标签。处理完最后一项后自动返回上个标签。进入时列表已空或正在查看已处理记录时保留当前页。
- 左侧四个主视图各自恢复上次选中的页面，切换时不增加顶栏标签。按住 ⌘（Windows、Linux 用 Ctrl）点击侧栏标签可在新标签页中打开该视图。
- 侧栏标签和助理列表共用灰色数字角标，仅在数量大于 0 时显示。协作仅有部分数据且已知数量大于 0 时显示 `n+`。任务和助理未读数超过 99 时显示 `99+`，读屏保留完整未读数。
- 「任务」和折叠项目按设备和任务 ID 统计侧栏未读任务，遵循项目及离线设备的显示设置。折叠和「显示更多」不影响计数。「按优先级筛选」可查看全部未读任务。
- 四个侧栏标签的右键菜单只显示「全部已读」，没有未读时禁用。只清除该标签统计的未读，保持当前页面和其他标签的计数。「协作」和「待办」在本机按账号分别记录已读状态，清零后只统计新增指派或新增待办。事项分配、待处理列表及其总数、审批状态均保持不变。
- 下划线用 300ms 移到新标签，目标视图在 150ms 内淡入。启用减少动态效果时直接切换。
- 在「个人助理」标题行右侧、「+」前放小号文字按钮「已安排」。点击后在同一列表管理独立安排和可见的个人助理日程，不新增侧栏行或第二排标签。切回对话后保留草稿。
- 助理更换设备后，已安排列表仍显示当前账号可访问、来源可核实的原设备日程，并在助理名旁标明设备。查看历史、暂停、修改和删除都使用日程所在设备。新建日程仍使用助理当前绑定的设备。
- 当前个人助理已连接时，从「已安排」新建或选用模板默认由该助理执行。「执行人」列表末尾的「自定义任务」保留新建或续接任务、目标、项目、设备和模型设置。已有安排保留原有绑定和启停状态，不自动迁移。
- 个人助理对话右侧标题栏的「日程」打开该助理的列表，输入框旁的「设日程」打开新建表单。只带入草稿文字，附件留在原对话。确认前不保存或执行。团队对话不显示这两个入口。「运行记录」中的「进入工作处理」打开原任务。
- 所有窗口的待办筛选栏左侧为随内容定宽的「待处理 / 已处理」，总数显示为普通数字。右侧仅在「待处理」有条目时显示「全部忽略」，不放入「更多工具」。与通知中心的「全部已读」统一使用描边按钮，并用竖线与刷新分隔。空间不足时按钮收为带提示的图标。切到「已处理」时移除按钮和竖线，筛选和刷新位置不变。窄窗口中，从待办详情点「返回列表」即可看到筛选栏。
- All four views share one row below the window bar. Place Workbenches beside
  WeWork on the left and the magnifying glass followed by More tools (…) on the
  right. Search conversations in Task, Assistants and Pending. Search issues in
  Collaboration. Menu options depend on the current view.
- Keep the Workbenches label visible in narrow sidebars. When the main window
  sidebar is collapsed or hidden, move the control beside the sidebar toggle
  at the upper left. List only custom workbenches added on this computer.
  Show a hint when empty. Scroll only the list. Keep Manage workbenches below
  a divider at the bottom. It opens Applications → Smart apps → Marketplace.
- Give Task, Assistants, Collaboration and Pending equal columns above a full-width divider.
  Center a 32×2px underline below the selected column and invert its badge.
  Replace labels with icons in tight spaces, keeping counts and accessible names.
  In wider windows, leave 8px between the tabs and the 32px action row.
  Keep the first two row centers 32px apart. Place Task views to the right
  of New task. Show New issue in Collaboration.
  Align both actions with the list below. Center the icon 20px from the left
  edge of the sidebar, leave an 8px gap and start the label at 36px with
  weight 600. In Assistants, place Delegate work in the shared More tools menu.
  Open the forms on the right. In Pending, replace the WeWork title with Back when a previous tab exists.
  Follow the visible list order. The title bar and queue share a compact card
  for answers, thread replies, comments and completion. Next keeps the item
  pending. Move to handled only dismisses its local reminder. Click a row to preview it. Open full
  context to view it in a temporary tab that fills the right pane. Back closes this tab.
  Return after the last item clears, but keep
  an initially empty queue or the history view open.
  Pending counts are independent of notification read state.
- Use the same gray badges for sidebar tabs and the assistant list. Show a
  badge only for a positive count. When only part of the collaboration data
  is available, show `n+` for a positive subtotal. For tasks and assistants, display
  `99+` above 99 and keep the full count accessible to screen readers.
- Count unread sidebar tasks once per device and task ID in Task and on collapsed projects. Apply project and offline device visibility settings before counting. Folding and Show more leave counts unchanged. Filter by priority exposes every counted task.
- Each of the four sidebar tab context menus offers only Mark all read. Disable it at zero. Acknowledge only items counted by that tab and preserve the current page and other tab counts. Store read state for Collaboration and Pending separately per account on this device. After clearing, count only new assignments or new pending items. Preserve assignments, the pending list and its total, and approval status.
- Slide the underline over 300ms and fade in the destination over
  150ms. Switch immediately when reduced motion is enabled.
- Place Scheduled as a small text button just before + in the Personal
  assistants heading. Use one page for independent tasks and events from
  visible personal assistants. Keep the existing sidebar row and a single
  level of navigation. Preserve task settings and chat drafts.
- In personal assistant chats, Schedule in the right pane header opens the
  assistant’s events. The Schedule button beside the composer starts an event
  with the draft text. Leave attachments in the chat. Wait for confirmation
  before saving or running. Hide both actions in team chats. Select Open
  work in Run history to return to the original task.
- Fit the Pending and Handled segments to their contents on the left. Show list totals as plain digits.
  Show Dismiss all on the right only for a nonempty Pending list. Keep it out of More tools.
  Give it and Mark all read in the notification center an outline and a divider before Refresh.
  In tight spaces use an icon button with a tooltip. Remove the button and divider in Handled
  without shifting the filter or Refresh. In narrow windows, choose Back to list from the item details to reach the filter row.
- 协作视图中的我的工作、项目、智能体和各分组共用一个滚动区。顶部导航、操作和底部账户固定。窄窗口手动展开任务侧栏时使用浮层。
- Scroll My work, Projects, Agents and all collaboration groups together.
  Keep navigation, actions and the account fixed. In narrow windows, manually
  opening the task sidebar floats it over the content.
- Secondary row actions can appear on hover/focus but must not steal the row's
  primary click and must have a keyboard path. While task actions are visible,
  hide the trailing status and metadata in place. Restore them when the pointer
  and keyboard focus leave the row.
- Overflowing sidebar lists use a quiet theme-aware `6px` overlay thumb inside an
  `8px` drag target inset `3px` from the sidebar edge. Show it while the pointer
  is anywhere in the sidebar, a sidebar control has visible keyboard focus, or
  the scrollbar is being dragged. Hide it when those interactions end. Scrollbars
  must not change the content width or inherit the content-edge mask.
- Task titles use a `12px` edge fade instead of ellipsis. After `600ms` of hover
  or keyboard focus, scroll at `30px/s`, decelerating continuously over the final
  `40px` to rest. Keep the end visible until pointer exit or blur, then return to
  the start over `150ms`. Respect reduced motion and stop during dragging.
- Trailing task actions overlay the row without changing its layout width. Clip
  and measure the title against the visible actions before starting its motion.
- Collapse or float the sidebar before the main work area becomes unusable.

## New task home

Use the supplied Codex capture as the composition target for home.

- The main content and composer use the same `48rem` (`768px`) column plus the
  established composer overhang. They do not span the application viewport.
- The hero/suggestion block occupies the upper `39%` of the available home
  content height and aligns its contents to the bottom with `24px` bottom
  padding. This leaves deliberate empty space above and between the hero and
  composer.
- Center a quiet Codex/Wework mark above the heading. The heading is
  `28px/1.2`, weight `500`, centered, and uses the exact localized intent “我们该构建什么？”. Do not add a subtitle.
- Show exactly four root quick-start categories in a single row when space
  permits. Use the product labels for explore, create, review and fix,
  in that order.
- The grid uses `repeat(auto-fit, minmax(10rem, 1fr))` with a `12px` gap and a
  maximum of four visible root categories. Below `42.249rem`, hide item 4.
  Hide item 3 below `31.499rem` and item 2 below `20.749rem`.
- Each card is at least `104px` high, has `16px` radius, `16px × 12px` padding,
  the main surface (white in default light mode), an Electron `0.5px` heavy-neutral ring, and the Codex
  medium-strong shadow. The icon sits at the top. The `14px/20px`, weight `500`
  label is anchored to the bottom. Do not add descriptions or arrow glyphs.
- Use Wework-owned artwork matching the reference silhouettes at `16px`. Their
  colors are, in order, blue `#0285FF`, purple `#924FF7`, green `#04B84C`, and
  orange `#FB6A22`. Only the icons use category color. Use semantic neutrals
  for the card, label and hover, with semantic focus paint. Keep category
  names visible. Do not use generic substitutes or copy extracted assets.
- Root-card selection may drill down to Codex's compact suggestion list. It must
  not navigate away before the user selects a concrete prompt.
- Anchor the Composer toward the bottom of the main content, not immediately
  below the cards. On the home baseline, the project selector is a separate
  quiet rounded surface visually tucked behind the Composer. The input surface
  overlaps it and remains the foreground layer.

## Title bar and window controls

- 双击侧栏任务会话或右键选择「在新窗口中打开」时，在独立窗口中先显示任务标题、对话、输入框和「完整版」。右键打开时保留原窗口的当前页面。展开时保留同一任务、草稿和阅读位置，不改变其他窗口的侧栏偏好。
- Right-clicking a sidebar task conversation and choosing Open in new window
  opens that conversation without changing the original window’s selection.
- A conversation opened from the sidebar starts with a single title bar, the
  conversation and its composer. Full workspace reveals navigation in place.
  Keep native window controls available. Moving an existing tab to a window
  retains its full workspace.
- 会话标题栏遵循[侧栏图文对齐规则](../../../wework/DESIGN.md#55-active-conversation-baseline)。项目详情和重命名保留独立的点击区与键盘焦点。
  会话标题默认 14px。文件夹与工具栏常态图标使用次级文字色。
  两端图标框距边缘各 12px。展开侧栏和文件夹按钮与右侧面板按钮采用相同的 32px 中心距，28px 点击区之间留 4px。
- Follow the [conversation title alignment rules](../../../wework/DESIGN.md#55-active-conversation-baseline).
  Keep separate pointer targets and keyboard focus for project details and rename.
  Use 14px for the title at default desktop scale.
  Use secondary text for resting toolbar and folder icons. Inset outer icon
  boxes by 12px. The expand and folder buttons match the right panel toggles
  with 28px targets, 4px gaps and 32px between centers.
- Preserve native title-bar drag regions and window controls. Interactive
  elements are `no-drag` equivalents.
- 原生标题栏拖拽区域不得与可交互控件的可见边界重叠；即使控件声明为
  `no-drag`，也必须从拖拽区域的几何范围中明确排除。
- Native title-bar drag regions must not geometrically overlap visible
  interactive controls. Explicitly carve controls out of the drag region even
  when they declare `no-drag`.
- 标题栏内绝对定位的拖拽区必须以标题栏为定位边界；调试面板展开时停用
  底下的原生拖拽区，收起或关闭后恢复。
- Anchor absolutely positioned title-bar drag regions to the title bar. Disable
  underlying native drag regions while the debug panel is expanded, and restore
  them when it collapses or closes.
- 刷新期间收到的原生工作区菜单操作必须在工作区挂载后执行一次。
- Replay native workspace-menu actions received during refresh once the workspace
  mounts, without executing consumed actions again after a remount.
- Respect macOS traffic-light safe areas, Windows controls, system scaling, and
  actual platform shortcuts.
- Use the platform modifier in both behavior and visible shortcut labels.
- File paths, terminals, permissions, and external applications reflect the
  actual current environment.
- Keep pane resize and open/close motion stable under window zoom.
- Keep the active workspace tab visible on selection, resize and tab insertion
  or removal. Allow manual horizontal scrolling without snapping back.

## Terminal and editors

- Opening the bottom workspace panel starts or restores its Terminal directly.
  It must not show an IDE launcher or require an intermediate tool choice.
- 底部工作区面板可缩小到仅显示一行终端；最小高度必须根据当前代码
  字号、面板控件高度和终端内边距计算，不得使用较大的固定像素下限。
- The bottom workspace panel may be resized down to one visible terminal row.
  Its minimum height must derive from the current code font size plus the panel
  chrome and terminal padding instead of using a fixed large pixel minimum.
- Terminal sessions may remain mounted while the bottom panel is hidden so the
  shell session and scrollback survive panel restoration. Only the active
  terminal should be fitted and resized. After activation, window focus, or
  document visibility restoration, refresh the buffered xterm rows so the
  existing session remains visible.
- PTY output must not be streamed before the renderer is ready to receive it.
  A terminal session starts reading from the PTY only after the embedded
  terminal registers its output listeners and explicitly attaches via
  `attach_local_terminal`. The embedded component reuses the underlying xterm
  resource while the session stays mounted and defers disposal so re-mounts do
  not drop early shell output.
- Workspace IDEs and native editors launch only from the titlebar “Open
  location” control, including its local-editor picker and remote code-server
  behavior.

## Process explorer

- 进程浏览器关闭时，进行中的 DOM 快照读取必须随原生窗口或渲染器销毁立即结算，
  返回既有的窗口不存在状态；活窗口的读取错误仍须上抛。执行脚本前注册生命周期
  监听，并在所有结算路径移除监听，不得以超时、重试或等待渲染器响应代替关闭事件。
- 进程查看器窗口可见时每秒采样，窗口不可见时停止采样（最小化，macOS 上也包括被完全遮挡），回到窗口立即补采；
  置顶但失焦时继续刷新，便于边操作边观察。
- 退出的进程变灰并在原父进程下保留 5 秒，运行时长停在退出时刻，不计入分组和顶部汇总；
  采集失败或采样间隔超过保留时长时不得把进程误报为已退出。
- 子进程的每一级缩进处画一条贯穿行高的竖向引导线，层级关系不只依赖缩进。
- Process Explorer snapshots must settle when their native window closes or its
  renderer is destroyed, preserving the existing absent-window result. Register
  lifecycle listeners before executing renderer code, remove them after every
  settlement, and propagate failures from a live window.
- Sample the process explorer every second while its window is visible, stop
  sampling while the window is not visible (minimized, and on macOS also fully
  covered), and read once on return. A pinned window keeps refreshing without focus so it can be watched while working.
- An exited process fades to grey and stays under its parent for 5 seconds with
  uptime frozen at exit, excluded from group and header totals. Failed reads and
  sampling gaps longer than the linger window must not report exits.
- Draw one full-height vertical guide at every indentation level of a child
  process, so the hierarchy does not rely on indentation alone.

  ```mermaid
  sequenceDiagram
    participant Caller
    participant Snapshot as Native snapshot collector
    participant Window as Process Explorer
    Caller->>Snapshot: Request window snapshot
    Snapshot->>Window: Register closed and destroyed listeners
    Snapshot->>Window: executeJavaScript
    alt Renderer responds while window is live
      Window-->>Snapshot: DOM snapshot or execution error
    else Window closes or renderer is destroyed
      Window-->>Snapshot: closed / destroyed
      Note over Snapshot: Settle without awaiting the abandoned script
    end
    Snapshot->>Window: Remove both lifecycle listeners
    Snapshot-->>Caller: Snapshot, absent-window result, or live execution error
  ```

## Devices and environments

In the narrow environment popover, workspace and executor metadata form one
compact two-line item. Lead with a folder icon and the recognizable workspace
directory name. For local execution, show the executor name beside a laptop
icon. For cloud execution, show the device IP beside a cloud icon. Keep
execution-location and field labels available to assistive
technology and tooltips instead of repeating them visually. Keep the complete
workspace path available through the tooltip, accessible name, and copy action.
Copy feedback must not change the row's geometry.

In [Cloud Work](../../../wework/dsh/ui-cloud-work/src/CloudWorkDevices.tsx), Online, Offline
and All filter the same device list. Pair each label with a `14px` line icon
and a secondary count in tabular numerals. At a control content width of
`275px` or less, reduce the gap from `6px` to `4px`. At `255px` or less, hide
the icons and retain labels and counts. Switch between short, long and empty
lists during review. The page must stay horizontally aligned as scrollbars
appear or disappear. The filter row and list origin must stay at the same
height when the selected device details change.

- 设备刷新须分别维护本地结果与云端快照。本地刷新不能清除已加载的云端设备；
  云端成功返回的新结果（包括空列表）才更新云端设备，保持选择框和有效选择稳定。
  Device refreshes preserve the loaded cloud snapshot when updating local devices.
  A successful cloud response, including an empty list, updates cloud devices so
  device controls and valid selections remain stable while refreshing.

## Smart app discovery

智能工作台默认开放，不显示实验标识。「实验性功能」开关不影响工作台菜单、应用页、
固定标签、启动和运行状态。关闭开关后保留已打开的标签页和运行中的工作台。
市场访问仍需云端连接，离线时可管理和运行本机工作台。

Smart apps are available by default without an experimental badge. The
Experimental features setting leaves the menu, Applications page, fixed tabs,
startup and runtime behavior unchanged. Existing tabs stay open and running
workbenches continue to run when the setting is turned off. Marketplace access
requires a cloud connection. Local workbenches remain usable offline.

智能工作台列表由 `useSmartAppCatalog` 按 API 实例、页面模式、查询、来源和标签
隔离作用域。本机安装列表与云端目录各自持有请求身份、数据、加载和错误状态，
并行读取并独立发布；任一来源变慢或失败都不能隐藏另一来源的有效卡片。
同作用域后台刷新保留卡片和模型选择器，只有更新的本机数据才能更新模型值；
切换作用域时隐藏旧数据，迟到响应不能覆盖当前内容。失败保留该来源的有效数据，
显示错误和重试入口，不能伪装为成功空列表。本机变更完成后刷新原页面模式的当前查询，
仅等待本机读取完成即可恢复操作，云端刷新继续在后台运行。
已确认的本机生命周期事件只使本机旧请求失效并更新本机数据，不能取消云端读取。
独立展示不代表操作可以使用未知本机状态：本机读取尚未完成、正在刷新或失败时，
保留现有卡片和模型值，禁用安装、更新、模型绑定和移除等依赖本机事实的操作。
对话框确认与异步下载完成后重新检查当前作用域和请求身份；就绪后使用当前安装状态，
详情与安装准备对话框绑定发现作用域；切换时立即隐藏旧对话框，同作用域刷新保留详情。
运行中的更新仍须用户确认停止。
原生安装在串行操作内、写文件及注册表前检查实时运行状态，
防止另一窗口启动工作台后被覆盖。

`useSmartAppCatalog` isolates discovery by API instance, page mode, query, source
and tag. Local installations and the cloud catalog each own their request
identity, data, loading and error state. They load concurrently and publish
independently. A slow or failed source cannot hide valid cards from the other.
Same-scope refreshes keep cards and model controls mounted, and only newer local
data can update model values. Scope changes hide previous data and reject late
responses. Failures preserve the affected source's valid data with an error and
retry action, never a successful empty result. Completed local mutations refresh
the current query of their original page mode and await only local discovery.
Cloud revalidation continues in the background. Confirmed local lifecycle events
invalidate only older local reads and update local data. Cloud discovery continues.
Independent discovery does not make unknown local state safe for mutations.
Initial, refreshing or failed local reads retain cards and model values but disable
install, update, model binding and removal. Dialog confirmation and completed
downloads recheck the current scope and request identity. Ready actions use current
installation facts. Details and prepared install dialogs belong to their discovery
scope. Switching scopes immediately hides them, while same-scope refreshes retain
details. A running update still requires stop confirmation. Native
installation checks live runtime ownership inside its serial operation before
writing files or the registry, preventing an app started in another window from
being overwritten.

```mermaid
flowchart TD
    Owner[API instance + mode + query + source + tag] --> Local[Read local installations]
    Owner --> Selection[Details and prepared install dialogs belong to this scope]
    Owner --> Cloud[Read cloud catalog and tags]
    Local --> LocalCurrent{Local request ID and scope current?}
    Cloud --> CloudCurrent{Cloud request ID and scope current?}
    LocalCurrent -- Yes, success --> LocalData[Publish local cards and model state]
    CloudCurrent -- Yes, success --> CloudData[Publish cloud catalog]
    LocalCurrent -- Yes, failure --> LocalError[Keep local data with error and retry]
    CloudCurrent -- Yes, failure --> CloudError[Keep cloud data with error and retry]
    LocalCurrent -- No --> Discard[Discard late response]
    CloudCurrent -- No --> Discard
    Mutation[Local mutation completes] --> Mode{Original mode still active?}
    Mode -- Yes --> Owner
    Mode -- No --> Ignore[Ignore old-mode refresh]
    Event[Confirmed local lifecycle event] --> Invalidate[Invalidate older local requests only]
    Invalidate --> Existing{Current scope has local data?}
    Existing -- Yes --> LocalData
    Existing -- No --> Local
    Local --> ReadOnly[Keep cards; disable local mutations while pending]
    LocalError --> ReadOnly
    LocalData --> Ready{Current local read succeeded?}
    Ready -- No --> ReadOnly
    Ready -- Yes --> Action[Read current installation facts at action time]
    Action --> Kind{Install or update?}
    Kind -- No --> Other[Perform selected local operation]
    Kind -- Yes --> Running{Running update?}
    Running -- Yes --> Stop[Confirm and stop]
    Running -- No --> Install[Install]
    Stop --> Install
    Install --> Native[Serial native owner rejects live running target before writes]
```

## Notification inbox and unread count

完整桌面工作台的状态栏固定在窗口底部。云端或本机服务需要关注时才显示提示。中间留空，右侧依次显示模型额度、离开模式、铃铛与反馈问题。工作台就绪后自动显示云端余额和各来源的剩余额度。每组取各周期的最低值。同一来源的各组余量不同时显示范围。摘要放不下时只显示额度图标。点击可查看所有额度和重置时间，也可手动刷新。
咖啡杯上的勾选标记表示离开模式已开启。本机所有窗口共享此状态，最小化到托盘时保持，退出应用时关闭。开启期间独立阻止空闲休眠，本机后续模型请求暂停向用户提问，保留已有问题和原有审批要求。
切换页面时保留同一组入口，通知面板在铃铛上方打开。精简会话窗口进入完整版后才显示状态栏。

The full desktop workspace shows cloud and local service warnings when action is
needed. Keep the middle clear. Model quota, Away mode, the bell and feedback stay on the
right across pages. Once ready, the workspace shows the cloud balance and
one reading per source. Take the lowest remaining percentage across each
group's periods and show a range when groups differ. When the full summary
cannot fit, show only a quota icon. Open it for the full list, reset
times and manual refresh.
A checkmark on the coffee cup indicates Away mode. All windows on this computer
share the mode. It stays on in the tray and turns off when the app quits.
While active, it prevents idle system sleep independently of task activity and
suppresses user questions on subsequent local model requests. Preserve pending
questions and all approval requirements.
The inbox opens above the bell. A focused conversation gains the status bar
when expanded to the full workspace.

The status bar bell is the product's single notification inbox. Its badge is the
sum of unread items from every registered source. The macOS Dock badge mirrors
that sum. It does not count tray-menu rows. A tray preference may hide the
unread-task section in the tray, but must never change the bell or Dock total.

The bell links to the singleton **Needs your input** workspace tab. The bell's
shortcut counts pending requests, including approvals. The total above the
Pending list also includes project Issues awaiting action. Keep both counts
independent of unread notifications. Reading or dismissing a notification never
answers a question or grants approval.

In-app reminders, the tab and the original conversation share request identity
and response state. Reuse the inline reply control for eligible questions.
Approvals, authorization and complex forms use their original context and
dedicated controls. An ordinary reply must never authorize execution.

```mermaid
flowchart LR
  Runtime[Visible runtime tasks and lifecycle read state] --> Tasks[Task updates]
  Cloud[Persistent cloud inbox and server read state] --> Collaboration[Collaboration]
  Cloud --> General[Other notifications]
  Runtime --> Alerts[Stand-in alerts]
  Tasks --> Bell[Category popover and total badge]
  Alerts --> Bell
  Collaboration --> Bell
  General --> Bell
  Bell --> Dock[macOS Dock count]
  Runtime --> Tray[Optional unread-task tray section]
```

- Deduplicate by identity before summing unread counts. Key runtime tasks by
  device and task address and persistent notifications by server ID. A runtime
  row contributes its unread message count when supplied, otherwise one per
  unread task. Use the server total for cloud notifications. Sources that
  represent the same event must share an event identity and count it once.
- Only visible runtime tasks count. A stored lifecycle key whose task has been
  removed from the runtime work list must not produce a notification or badge.

## Categories and read actions

- The bell opens a compact category index, inspired by message inboxes. Show
  Task updates, Stand-in alerts, Collaboration, and Other notifications as separate rows with
  each category's unread count and latest title. Selecting a row opens only
  that category's entries. Never interleave unrelated events in one list.
  Keep the popover approximately 374px wide, with one 48px header and compact
  two-line category rows. Use a neutral 32px icon surface, short timestamps,
  and a count on the trailing edge. Do not add a second title bar, an overview
  dashboard, or an explanatory footer inside the popover. In category details,
  place each unread indicator in the same layout row as its title so the dot
  stays vertically centered as text and row height change.
  Sort entries within each category by event time, newest first. Cloud category
  counts and pagination must be computed by the server, not inferred from the
  first page. Cloud `assignment`, `mention`, `execution` and
  `issue_dispatch_assignment` events
  belong to Collaboration. Every other cloud kind belongs to Other notifications
  until given an explicit category in the product contract. Stand-in messages and
  local processing results count under Stand-in alerts. An unread cloud assignment
  takes precedence over its local result until acknowledged.
- Make the full notification entry open its destination, including the icon,
  padding, and empty space below the title. Inline actions and input controls
  handle their own interaction without navigating. Paint hover backgrounds
  behind content so text and icons retain their contrast.
- Keep source-specific navigation and
  read operations. Opening a task marks its lifecycle state read. Opening a
  cloud entry acknowledges its server record. Opening the popover alone does not
  mark anything read. “Mark all read” acknowledges every available source.

## System notification routing

- System notifications carry the same `wework://` destination as the in-app
  entry. Task completion targets the device-owned runtime conversation. Project
  assignment targets the backend project Issue. Register the native click action
  before showing the notification, restore and focus the main window, and retain
  the destination in the host scheme queue until the renderer navigates. Cloud
  destinations remain pending while authentication is restored. Only the main
  window consumes and acknowledges the global host scheme queue. Popout and
  workspace windows must not take requests, even when their hidden renderers
  remain mounted. Do not route
  new system notifications through task-only tray events. Regression coverage
  must check the notification capability's native click callback and its exact
  destination, plus navigation to a newly created task after its first turn
  when the main window is hidden. Retain the native notification's JavaScript
  object until click, close, or delivery failure. Electron's platform delegate
  does not keep that wrapper alive. Garbage-collection regression coverage must
  verify that delayed clicks survive and terminal events release the wrapper.
  Notification navigation must select an existing tab for the same device and
  task first. Otherwise reuse the active tab of the destination kind, its fixed
  default tab, or another tab of that kind. Create a tab only when that kind has
  no existing tab. Repeated notification clicks must not accumulate tabs.

  ```mermaid
  flowchart LR
    TaskCompletion[Runtime completion with task URL] --> Native[System notification]
    Assignment[Project assignment with Issue URL] --> Native
    Lifetime[Host retains JavaScript notification until terminal event] --> Native
    Native -->|Click| Queue[Host scheme queue]
    Queue --> Main[Restore and focus main window]
    Queue --> Bridge[Main-window WeworkSchemeBridge]
    BellEntry[In-app notification link] --> Bridge
    Bridge -->|Navigate then acknowledge| Tabs[Destination workspace tab]
  ```

## Delivery preferences and new sources

- The bell's settings view is the single notification-preference surface.
  Preferences are account-scoped and grouped by Task updates, Stand-in alerts, Collaboration,
  and Other notifications. Each category exposes only channels that it can
  actually deliver. Configure in-app, system and IM independently. Disabling in-app
  delivery prevents new unread items and acknowledges existing unread items in
  that category without deleting notification history. The sidebar IM control
  may open this settings view. Tasks share the account’s existing private IM
  connections without a recipient picker. The sidebar must not maintain a
  second notification toggle.
  This switch governs proactive desktop-task notifications. A conversation
  started in private IM still asks questions and receives answers in its
  originating chat, independently of that notification preference.
- Preserve the current local task list and read actions while disconnected.
  Show cloud unavailability in the popover rather than disabling the whole bell.
  Never discard already loaded cloud items because a refresh fails.
- Keep the compact, neutral status bar bell and row design. Unread rows have a
  quiet neutral fill. Read rows have no fill. Cap the visual count at `99+`,
  keep its exact numeric value for the Dock, and give every action a stable
  test ID and accessible name.
- A new notification source must provide stable event identity, timestamp,
  title/body, destination, unread state, read-one and read-all operations, plus
  an account scope. Register it with the feed before adding another badge.
