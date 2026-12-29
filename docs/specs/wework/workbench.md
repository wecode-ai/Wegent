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
  Keep Search beside the primary action.
  Place the task view split button in More tools with separate focus and
  pointer targets for the selected action and its menu.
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
- 桌面主窗口左上角保留系统窗口按钮的安全区，侧栏开关旁显示一项待办。提示条用浅色底、小来源图标和灰色摘要，下沿的小尖角对准下方「待处理」页签的中心。条内不重复「待处理」字样，也不加尾部箭头。悬停时显示来源详情。侧栏展开时，若没有待办或已进入待处理视图，原位置显示 Wework。收起侧栏时两者均隐藏。工作台用单色四格图标，位于右上角铃铛左侧。
- Leave native window controls clear. Show a single pending preview beside
  the sidebar toggle. Use a small source icon and a gray summary on a lightly
  tinted background. Aim a small pointer on the bottom edge at the center of
  the Pending tab below. Omit the duplicate Pending label and trailing arrow.
  Show the source on hover.
  Show Wework in its place when Pending is open or the queue is empty.
  Hide both when the sidebar is collapsed. Place the monochrome four-square
  workspace launcher immediately left of the upper-right bell. Keep it
  accessible when the sidebar is collapsed. The right header shares one row
  between the title or tabs, page tools, launcher, notifications and feedback.
  Opening another page shows tabs. Closing the last extra page restores the title.
- 打开右栏时，标题区与正文的分隔线随栏宽同步移动。协作单页模式将「我的工作」和右侧「助理」放进各自顶栏，避免重复显示页面名称。
- Keep each open side panel aligned with its header through resizes. Show the online device count and Plugins beside the account. Pinned tools stay available in More tools.
- 左侧栏第一行依次为任务、助理、协作、待处理。任务和协作视图的第二行分别显示新建任务和新建事项。助理视图不设常驻主操作，交办工作放在更多工具中。待处理视图省去返回行，直接切换视图即可离开。新建任务、交办工作和新建事项在右侧打开。待处理入口旁的数字只统计仍需处理的工作。
- 主窗口仅在「助理」的「个人助理」标题行提供时钟和「更多工具 → 已安排」，窄屏时从菜单进入。主窗口的「全部忽略」收进「待处理 / 已处理」选择器右侧的「更多工具」，其他窗口保留列表顶部的按钮。
- Use a 32px switcher for Task, Assistants, Collaboration and Pending. In Task
  and Collaboration, leave 6px before the 36px primary action row. Use weight
  600 and a 12px gap between the action icon and label. In Assistants, place
  Delegate work only in More tools. Hovering the pending preview can expose
  a quick response. Activating it opens the source context in Pending.
  Omit the return row in Pending. Use the switcher to leave the queue.
  Pending counts are independent of notification read state.
- In the main window, offer the clock and More tools → Scheduled only beside
  Personal assistants in Assistants. Keep the menu entry on narrow screens.
  Place Dismiss all in More tools to the right of the Pending / Handled selector.
  Other windows retain the button above the list.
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

- 双击侧栏会话时，在独立窗口中先显示任务标题、对话、输入框和「完整版」。展开时保留同一任务、草稿和阅读位置，不改变其他窗口的侧栏偏好。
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

The title-bar bell is the product's single notification inbox. Its badge is the
sum of unread items from every registered source. The macOS Dock badge mirrors
that sum. It does not count tray-menu rows. A tray preference may hide the
unread-task section in the tray, but must never change the bell or Dock total.

The bell links to the singleton **Needs your input** workspace tab. The bell's
shortcut counts pending requests, including approvals. The tab's Pending count
also includes project Issues awaiting action. Keep both counts independent of
unread notifications. Reading or dismissing a notification never answers a
question or grants approval.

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
- Keep the compact, neutral title-bar bell and row design. Unread rows have a
  quiet neutral fill. Read rows have no fill. Cap the visual count at `99+`,
  keep its exact numeric value for the Dock, and give every action a stable
  test ID and accessible name.
- A new notification source must provide stable event identity, timestamp,
  title/body, destination, unread state, read-one and read-all operations, plus
  an account scope. Register it with the feed before adding another badge.
