---
sidebar_position: 4
---

# 输入与提交 · Composer and submission

每次编辑、上传和提交都归属具体会话的输入框。桌面和 Web 共用编辑与选择逻辑，宿主提供设备与文件能力。

Each edit, upload and submission belongs to a specific conversation editor. Desktop and Web share editing and selection behavior. Hosts provide device and file services.

[设计规范 · Design guide](../../../wework/DESIGN.md)

- [Context and selectors](#context-and-selectors) · [Input and submission](#input-and-submission) · [Editing and transfers](#editing-and-transfers) · [Image preview and markup](#image-preview-and-markup)
- [Model and permissions](#model-and-permissions) · [Autocomplete and file search](#autocomplete-and-file-search) · [Plugin picker and trials](#plugin-picker-and-trials) · [Device inventory](#device-inventory)
- [Bound conversations and plugin sources](#bound-conversations-and-plugin-sources) · [Context usage](#context-usage) · [Quick phrases](#quick-phrases)

## Context and selectors

- In an active thread, work-item and goal context belongs inside the input
  surface before the editor, not in a separate bordered rail. Context-bearing
  composers remain expanded so context and model recovery stay reachable.
  Keep contextual actions and input-leading chips independent.
- 目标与协作上下文同时出现时保持左右分栏，为右侧协作区域保留宽度；长目标在左侧截断，
  不得把协作入口挤出输入框。
  When goal and collaboration context are both present, keep them in separate
  left and right columns with reserved width for collaboration. Truncate long
  goals within the left column so collaboration controls remain inside the composer.
- Desktop project, quick-phrase, model, execution-mode, and branch selectors
  use the same `text-sm` role at regular weight. Mobile variants may retain
  their larger touch-oriented typography.
- New workbench tasks and active conversations share one footer picker for
  execution tool, model, and supported reasoning effort. Keep the project row
  free of tool selectors. Preserve fixed tool bindings and existing handoff
  eligibility. Issue and collaboration drafts keep their own tool controls.
- On wide layouts, keep the searchable, pinnable tool list on the left. Show
  one continuous list of models grouped by execution tool on the right.
  Scrolling highlights the visible group on the left while preserving the
  selected tool and model. Clicking a model selects both in one action.
  Choosing a tool on the left jumps to its group. Keep native CLI tools
  without selectable models accessible from the tool list and the setup
  action below it. In narrow layouts, show the tool list and models in
  sequence and preserve the draft and selection on Back.
- Keep local setup scoped to the selected device. After connecting OpenCode
  or adding an ACP tool, select the new tool only when its models are ready.
  Preserve the draft and leave the prior selection intact on failure.
- Keep the installed local default tool discoverable when it lacks a usable
  model. Its setup action opens model settings without selecting a launch
  target. A native CLI entry must not hide model setup guidance.
- Choosing a tool keeps the picker open. Choosing a single model closes it.
  Reasoning and speed adjustments keep it open for consecutive changes.
- Start each regular new task in single-task mode. Place a small icon to the
  right of **All tools** above the scrolling list in the left pane. Keep it
  there when tools are pinned or filtered. Show **Multi-select** on hover
  and use it as the accessible name.
  Exclude goal drafts, existing conversations, and tools offering only a
  native CLI without selectable conversation models.
- Open **Parallel tasks** with a row showing the execution tool and model
  for each task. Open the same picker when users click **Add task** or an
  added row. On wide layouts, let users choose directly from any tool group.
  Choosing a model adds or replaces one row and returns to the list.
  Allow up to four tasks across
  tools, including the primary task. Allow users to replace or remove each
  added task. Preserve these tasks while editing **Primary model settings**.
- **Switch to single task** keeps the list for later use. Restore the last
  list for the same account and device when the user explicitly selects
  **Multi-select**. Flag unavailable entries and require the user
  to replace or remove them before sending.
- Use each selection's provider and model for its own task. Preserve the
  user's permissions across tasks and never escalate access automatically.
  Check each execution tool before launching any task, including tools
  using a native default model. Block unsupported sandbox modes and ask
  the user to review commands when Claude Code cannot provide AI review.
- Keep the last successfully loaded local model catalog visible when a
  background refresh fails. A transient catalog or authentication-status
  request must not remove the model currently attached to an active thread.
- When no valid local catalog has ever loaded and the selected model is
  unavailable, keep the model selector visible with an explicit disabled
  unavailable entry so the user can understand the state and choose another
  model. Reserve the blank loading placeholder for the initial pending load.
- On the home screen only, render the project selector as a separate background
  layer above the input surface, with the foreground Composer overlapping its
  lower edge. Do not merge the selector into an internal top toolbar.
- The home placeholder is the short “随心输入”. The active-thread placeholder
  is contextual, such as “要求后续变更”. Do not add explanatory helper copy.
- The left footer begins with Add and the quiet “自定义” control. The right
  footer holds the model picker, microphone, and circular submit control in
  that order. The submit control is neutral gray when unavailable and must not
  be green.
- Collapse low-priority footer labels when the composer container is narrower
  than roughly `440px–475px`.

## Input and submission

Task conversation composers use a shared body for sizing, attachments,
disabled/supervisor/context rows, drag feedback, live-value submission and
toolbar placement. Both hosts use the same autocomplete controller. Native
extension services enter through explicit ports. Remaining host tool menus
must connect those same capabilities without forking the body or its rules.
Keyboard and toolbar submissions use the same eligibility checks and read
the live editor value. Side conversations accept an image without text on
the first turn and on follow-ups. Goal drafts still require an objective.
Transfers must preserve edits made while resolving files and show failures
in the composer.

在助理会话中，“引用消息”和“引用选中文字”都保存发言人和当时的文字。
每个会话保留一段待发送的引文，替换或取消引用时保留草稿。
输入框上方的预览和已发送气泡都显示发言人，长引文默认显示两行，点箭头可展开或收起。
新回复始终单独显示在引文下方。再次引用这条消息时只取新回复。

In assistant chats, **Quote message** and **Quote selection** capture the
author and a snapshot of the text. Each chat holds one pending quote.
Replacing or removing it preserves the draft. The preview and sent bubble
show the author and up to two lines of text, with a chevron to expand or
collapse long quotes. The reply stays visible below the quote. Quoting the
whole reply again captures only the new text.

沿用现有消息字段，无需更改表结构。Markdown 引文以 `> [!QUOTE] assistant`
或 `> [!QUOTE] user` 开头，正文逐行转义并加上 `> ` 前缀，空行后接新回复。

Use the existing message field without a schema change. Start the Markdown
quote with `> [!QUOTE] assistant` or `> [!QUOTE] user`. Escape and prefix
each quoted line with `> `, then separate the reply with a blank line.

```mermaid
sequenceDiagram
    participant Composer as Side chat composer
    participant Chat as Temporary chat
    participant Runtime as Owning executor
    opt Quote a message or selection in an assistant conversation
        Chat->>Composer: Preview the author and text in this chat, preserving the draft
    end
    Composer->>Chat: Submit text or images from this draft
    Chat->>Chat: Show or enqueue the reply before waiting for quote or attachment preparation
    opt Reply with a quote
        Chat->>Chat: Finish pending text extraction in the reserved queue position
        Note over Chat: On failure, show the error and keep the reply for editing without sending it
        Chat->>Chat: Prepend the Markdown quote and resolve mentions only from new input
        Note over Chat: No history read, attachment transfer or approval comes from the quote
    end
    opt Remote executor or enabled peer App
        Chat->>Chat: Upload local files and retain their attachment IDs
    end
    alt First message
        Chat->>Runtime: Create side task with source, attachments and required message field
    else Follow-up
        Chat->>Runtime: Send or guide with attachments (peer App HTTP sends require a message label when text is empty)
    end
    Runtime-->>Chat: Report acceptance, queue state or failure
    opt Rejected side chat reply
        alt Draft unchanged
            Chat->>Composer: Restore submitted text, quote and attachments together
        else User started another draft
            Chat->>Chat: Keep the failed reply editable without automatically sending it
            Note over Chat: Carry failed drafts into the chat when a later submission opens it
        end
    end
```

```mermaid
flowchart LR
  PC[PC task composer adapter] --> Body[Shared project composer body and input rules]
  Web[Web task composer adapter] --> Body
  Body --> Attachments[Shared attachment badges]
  Body --> Editor[Shared ComposerAutocompleteInput]
  Editor --> RichEditor[Shared ProseMirror editor and input events]
  Editor --> Autocomplete[Shared catalog, mention and slash controllers]
  Autocomplete --> Ports[Host catalog, file and extension services]
  Body --> Toolbar[Shared toolbar and host capability ports]
```

Issue activity composers follow the per-frame geometry and acceptance contract
in [任务动态评论框交互规范](../../zh/wegent/user-guide/coding/issue-comment-interaction.md)
and its [English version](../../en/wegent/user-guide/coding/issue-comment-interaction.md).
Do not claim pinned scrolling is verified from a static screenshot or CSS declaration alone.

## Editing and transfers

`ComposerProseMirrorEditor` and its schema, Markdown parser/serializer,
editing commands, mention/link node views and diagnostics belong to the shared
composer module. Both hosts use the same tables, lists, selection, undo/redo,
structured paste and caret handling. `ComposerEditorServices` supplies window
focus subscriptions, platform empty-caret policy and catalog icon lookup.
The browser adapter uses DOM focus events and preserves its native empty caret.
Desktop mention adapters resolve the actual plugin inventory and appearance.
Mention parsing, registration and DOM rendering remain shared. Never register
a global host resolver that could leak between independently hosted editors.
`LinkEditPopover` owns URL/text editing, validation and delete/open actions,
and keeps theme tokens when switching between its action and input views.
Shared composer CSS owns the same typography, table layout and caret animation.
`useComposerInputEvents`, `useComposerTransfers` and `useComposerLinkEditing`
own keyboard/IME submission, atomic mention deletion, selected-text/file paste
and drop, and link replacements. The native autocomplete composer and shared
`ComposerTextInput` consume these same controllers. Desktop transfer services
resolve real workspace paths. Escape delegates to message cancellation when
no autocomplete menu is open.

## Image preview and markup

The Codex image viewer places a light translucent layer over the conversation,
with zoom, image actions and close controls across the titlebar and a movable
dark editing toolbar at the bottom. Keep the image itself unrounded in the
full-screen editor. Read-only conversations expose the viewer without edit
actions. Opening the image in Files passes the originating image editor and any
draft attachment ID to the existing attachment preview panel. The editor
resolves current permission and conversation scope from the original owner.

Markup opened from a composer thumbnail saves an edited PNG in the same draft
attachment slot in either viewer. Positional comments travel with that
attachment and are numbered in image order when the composer sends a message
or starts a goal. Other edit submissions enter the owning conversation as
independent messages, including when the owner is a temporary chat.
Markup has its own drawing tools and undo history. The pen and both erasers use
the pointer samples coalesced by Chromium. The pen uses stylus pressure or
pointer speed and draws tapered segments with round joins. The preview and PNG
export use the same aspect-preserving coordinates, paths and per-mark erasures. Export
composites erased marks over the source image without modifying its pixels
outside the remaining marks. The message carries any instructions entered in the viewer.
The standalone comment mode and the comment tool in markup show an unnumbered
pin until the user saves it. Sending includes a localized image heading with
numbered image-relative coordinates in the user message. Comment-only
submissions use the original image. After the conversation accepts the message
and the image is available for dispatch, remove only the admitted composer
attachment group from its draft.
Erase uploads the original and a black-and-white selection mask. Background
removal and resizing send the image with the selected edit instruction.

```mermaid
sequenceDiagram
    participant Viewer as Desktop image preview
    participant Panel as Files panel
    participant Pane as Owning conversation pane
    participant Runtime as Selected executor and model
    opt Open in side panel
        Viewer->>Panel: Pass image, originating editor and draft attachment ID
    end
    Viewer->>Viewer: Normalize pointer samples and saved comment positions
    alt Save markup on a composer attachment
        Viewer->>Pane: Export PNG and save position comments on the draft attachment
        Pane->>Pane: Replace the original draft attachment after staging
        Pane->>Pane: Admit images, numbered coordinates and composer text on send or Goal
    else Submit an image edit
        Viewer->>Pane: Submit edit instruction and pending attachments
        Pane->>Pane: Admit message or queue entry and preserve unrelated draft contents
        opt Comment-only send from a composer attachment
            Pane->>Pane: Retain the source image for dispatch and remove its admitted attachment group from the draft
        end
        Pane->>Pane: Stage original image, marks or selection
    end
    Pane->>Pane: Display image and coordinate text in the user message
    Pane->>Runtime: Dispatch through task transport
    Runtime-->>Pane: Render response and any generated image
```

## Model and permissions

Model selection presentation, family/control rules, reasoning and power
sliders, speed selection, mobile sheet, permission menu and confirmation
belong to `@wegent/collaboration/controls`. Model and permission types belong
to `@wegent/chat-core`. The desktop adapter supplies locale, viewport, saved
keyboard shortcut, settings navigation and native browser occlusion. These
effects must not be imported by shared controls. Hosts must persist the
selected parameters into the actual execution request before enabling the
controls in a new entry point.

Composer execution settings must configure the current comment's execution
context. A project-wide configuration action is not a substitute for that
command. Only enable the control when its matching host service is available.

## Autocomplete and file search

Both task composers use `ComposerAutocompleteInput`. Trigger parsing, candidate
construction, catalog loading, menu selection, keyboard/IME behavior, and the
slash model menu have one implementation. Desktop wrappers supply native
bindings, extension contributions, plugin usage and logo services. Web supplies
the bound device and workspace to the existing runtime skill and file APIs.
Catalog snapshots remain host/task scoped. Authoritative empty responses and
metadata changes invalidate old requests. Unavailable file picking must stay
disabled for both mouse and keyboard without consuming the draft trigger.
Menu options and search inputs use at least 44px targets below 768px. Desktop
sizing remains unchanged. File
mention search uses one shared request lifecycle. An empty query or absent
search capability is idle, stale responses cannot replace a newer query, and
retry repeats the failed file search as well as refreshing catalog candidates.

```mermaid
flowchart LR
  PC[PC adapter] --> Editor[Shared autocomplete controller]
  Web[Web adapter] --> Editor
  Editor --> Menus[Shared mention, slash and model menus]
  Editor --> Parser[Shared trigger parser and command filtering]
  Editor --> Catalog[Shared catalog and candidates]
  Catalog --> CatalogPort[Host skill and app catalogs]
  Editor --> Search[Shared workspace mention search]
  Search --> FilePort[Device-addressed file search port]
  Menus --> Selection[Caller selection handlers]
  Selection --> Editor
```

## Plugin picker and trials

The plugin picker surface lives in the shared composer package. It shares the
catalog controller with slash autocomplete. Both desktop entry points use
one catalog adapter. Hosts supply sorting, logo resolution, selection effects
and marketplace navigation. A completed empty catalog clears the menu and
preview icons. Failed refreshes retain loaded rows with a visible retry action.
Do not use timed retry loops or republish stale React state on every update.
Icon slot centering, borders and logo fit belong to shared CSS. Avoid conflicting
border utilities. Their result otherwise depends on the host CSS import order.
Anchor the menu in a themed portal so adjacent drawers cannot clip it. Escape
closes the picker and restores trigger focus. Preserve desktop sizing and use
44px controls on mobile.

插件选择必须直接调用所属输入框的引用，不能通过 window 广播插入事件；
同时打开的其他抽屉与主输入框必须保留各自草稿和光标。快捷短语在插件菜单前，
插件菜单必须使用共享工具栏的 compact 状态，在窄抽屉中收起文字和图标预览。
侧边对话遵循 PC TemporaryChatPanel 的 iconOnly 设置，在宽抽屉中也只显示插件图标。

Plugin selection calls its owning editor handle directly, never a window-wide
insertion event. Other mounted drawers and the main editor retain their drafts
and selections. Quick phrases precede the plugin menu. Pass the shared toolbar's
compact state to the picker so narrow drawers collapse its label and previews.
Side conversations use TemporaryChatPanel's icon-only picker even in a wide drawer.

试用提示使用共享 PluginTrialTemplateStrip；选择、关闭和填入的状态属于当前
输入框。主工作台通过显式状态接口展示提示，侧边对话持有独立提示状态，不能继承
主工作台的试用模板或填入回调。填入直接更新当前编辑器并恢复焦点，不自动发送。
模板替换必须保留对应插件的引用，即使引用不在草稿开头。

Trial suggestions use the shared PluginTrialTemplateStrip. Selection, dismissal
and application belong to the current composer. The main workbench exposes an
explicit state interface. Side conversations own separate guide state and must
not inherit the main workbench's templates or application callback. Applying a
template writes to the current editor, restores focus and never auto-sends.
Preserve the selected plugin reference even when it is not at the draft's start.

```mermaid
flowchart LR
  Host[Host plugin catalog and selection effects] --> Picker[Shared PluginPickerMenu]
  Picker --> Catalog[Shared catalog controller and store]
  Slash[Shared slash autocomplete] --> Catalog
  Picker --> Portal[Themed anchored portal]
  Picker --> Host
  Host --> Handle[Owning composer handle]
  Handle --> Insert[Shared insertion at the live selection]
  Host --> TrialState[Current composer guide state]
  TrialState --> TrialUI[Shared PluginTrialTemplateStrip]
  TrialUI --> Handle
```

## Device inventory

Composer directory reads use the addressed task. The browser calls
`runtime.composer.catalog.read`. The executor resolves workspace and project
plugin IDs from its task store, never from a stale client workspace string.
It reads paginated `app/list`, `plugin/installed`, `skills/list` and the local
Wegent plugin store. It must not call `plugin/list`, install/sync mutations or
resume persisted work merely to populate a menu. A malformed page, repeated
cursor or source failure rejects the snapshot rather than publishing a partial
installed catalog. Explicit refresh reaches both app and skill providers.
PC and browser responses use the same app/skill decoders. Installed-plugin
matching, enabled-state filtering, references and skill-only entries also live
in shared core. Desktop adapters supply package logos and trial presentation.

PC 与 Web 通过共享 `buildComposerPluginInventory` 合并实际设备的安装版本、
项目启用范围和可见插件。图标、简介与试用模板通过共享展示函数生成；宿主只提供
图片地址转换和已有市场元数据。加载失败必须向调用方报告，不能改成空列表或绕过
安装筛选。成功的空列表替换旧缓存。PC 离线时明确不请求云端；图标补全复用同一次
安装快照，不再次读取库存或恢复已移除条目。

PC and Web use `buildComposerPluginInventory` for actual-device release membership,
project enablement and visible apps. One presentation factory produces logos,
descriptions and trial templates. Hosts supply image URL resolution and available
marketplace metadata. Report inventory failures to the caller instead of treating
them as empty or bypassing membership. A successful empty result replaces stale
cached apps. Offline PC skips cloud reads explicitly. Logo hydration reuses the
same installation snapshot and cannot restore removed entries.

```mermaid
flowchart LR
  PC[PC reads: apps and complete local inventory] --> Inventory[Shared device and project inventory]
  Web[Addressed Web catalog snapshot] --> Inventory
  Cloud[Connected account: device-scoped installs] --> Inventory
  Inventory --> Presentation[Shared description, logos and trial templates]
  Host[Host image resolver and market metadata] --> Presentation
  Presentation --> UI[Shared picker and autocomplete]
```

## Bound conversations and plugin sources

已绑定任务的 PC 侧边对话与 Web 共用 `createRuntimeComposerPluginSource`。
`composerCatalogApi` 根据现有设备路由选择本机 IPC 或云端中继，并在开启远程任务访问的
桌面 APP 设备上按当前安装同意放行 `runtime.composer.catalog.read` 与
`runtime.composer.plugin_image.read`（未授权或撤销时保持拒绝）。每个侧边输入框提供独立目录上下文，菜单和斜杠候选使用同一来源、
同一缓存，不能继承主输入框的任务目录。切换任务先清空旧候选并作废旧请求，再读取
新任务目录；不能重置草稿来实现目录隔离。插件图片优先通过已注册插件图片接口读取（旧版云/远程执行器回退到同一设备的分块文件接口），
亮色与暗色图片路径相同时合并读取。尚未创建任务的输入框继续使用项目控制器的目录，
但缓存也独立；任务绑定后改用任务目录。

Bound PC side conversations and Web share `createRuntimeComposerPluginSource`.
`composerCatalogApi` uses existing local IPC or cloud relay routing, allowing
`runtime.composer.catalog.read` and `runtime.composer.plugin_image.read` on
desktop App devices only with current installation-local remote-task consent. Each side composer supplies its own catalog
context. Picker and slash share its source and store, never the main task's
catalog. A task change clears candidates and invalidates old requests without
resetting the draft. Plugin images use the registered plugin image RPC (falling
back to the addressed chunk reader on legacy cloud/remote executors). Identical
light/dark assets share one request. Before a task exists, project controls still
supply the catalog into an isolated store. Binding switches to the task source.

```mermaid
flowchart LR
  Address[Side conversation device and task] --> Route[Existing executor device route]
  Route --> Local[Local IPC]
  Route --> Remote[Cloud runtime relay]
  Local --> API[Shared catalog API and decoder]
  Remote --> API
  API --> Source[Shared task catalog source]
  Source --> Scope[Composer-owned catalog context]
  Scope --> Picker[Shared plugin picker]
  Scope --> Slash[Shared slash candidates]
  Source --> Images[Shared device image reader]
```

Web 的任务输入框与 PC 共用插件菜单、安装记录转换、个人插件优先级、
设备库存合并、项目启用规则、使用频率排序和光标位置插入逻辑。Web 的菜单与
斜杠候选共用任务作用域库存，同时发起的读取合并为一个请求。设备本地图片
通过指定设备的文件读取接口转换为图片数据，不能把绝对文件路径当作 Web URL。
更换任务必须重建库存，旧任务响应不得发布到新任务。

The browser task composer and PC share the picker, installed-record normalization,
personal-plugin preference, device inventory merge, project enablement, usage
sorting and caret insertion. Browser picker and slash share a task-scoped store
and coalesce simultaneous reads. Device-local images are read through the addressed
file port. Absolute device paths must not be used as browser image URLs. Switching
tasks creates a new store, isolated from previous task responses.

```mermaid
flowchart LR
  PC[PC native catalog adapter] --> Decode[Shared app and skill decoders]
  Browser[Web task composer] --> RPC[Device-addressed catalog RPC]
  RPC --> Task[Executor task store: workspace and plugin scope]
  Task --> Sources[Codex read APIs and local plugin store]
  Sources --> Decode
  PC --> Normalize[Shared installed-plugin normalization and merge]
  Browser --> Cloud[Device-scoped cloud installations]
  Sources --> Normalize
  Cloud --> Normalize
  Normalize --> Match[Shared installed-plugin matching and references]
  Match --> Picker[Shared picker and slash menus]
  Browser --> Assets[Addressed device image reader]
  Assets --> Picker
  Decode --> Skills[Shared skill autocomplete]
```

## Context usage

Context usage belongs to the addressed conversation. Both hosts use the shared
usage indicator, metrics and revision-aware usage store. A live usage event
supersedes an earlier transcript request. Loading older history must never
replace current usage. Side conversations must not inherit the main composer's
usage. The compaction action follows the same addressed send path as the PC.
Hover-ring CSS belongs to the shared composer stylesheet. Tooltip hover bridges
must anchor above the trigger's full height so a 44px mobile target stays clickable.

```mermaid
flowchart LR
  Task[Bound device and task] --> Transcript[Latest transcript]
  Task --> Live[Scoped usage events]
  Transcript --> Usage[Shared revision-aware usage store]
  Live --> Usage
  Usage --> PC[PC composer adapter]
  Usage --> Web[Web conversation session]
  PC --> Indicator[Shared context usage indicator]
  Web --> Indicator
  Indicator --> Send[Addressed compact command]
```

## Quick phrases

Quick phrase menus and editing controls belong to the shared composer package.
Desktop preferences and Web account preferences remain explicit host storage
ports. Agent quick-launch strings are a separate product and must not be used
as composer preferences. The shared menu owns search, keyboard selection,
attachment-stash presentation, portal theme and action errors. Hosts own file
URL resolution, persistence, telemetry and settings navigation.

```mermaid
flowchart LR
  Desktop[Desktop preferences adapter] --> Menu[Shared quick phrase menu]
  Account[Web account preferences adapter] --> Menu
  Menu --> Selection[Composer insertion and mode selection]
  Menu --> Editor[Shared quick phrase editor]
  Editor --> Desktop
  Editor --> Account
```
