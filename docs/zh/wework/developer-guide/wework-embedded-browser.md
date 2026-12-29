---
sidebar_position: 38
---

# 内置浏览器

Wework 的内置浏览器用于在桌面工作台右侧面板中展示可交互网页，并让本地运行时通过 Electron browser view bridge 控制同一个页面。它不是截图预览，也不会新开外部 Chrome 窗口。

## 架构

内置浏览器由三层组成：

- Wework Electron 主进程管理嵌入页面的导航、页面状态、截图和逻辑 label；React renderer 创建并定位对应的 `<webview>` 宿主。
- Wework React 工作台负责把浏览器面板挂载到右侧 workspace pane，并维护面板、任务、浮层和批注状态。
- `executor/src/browser_mcp` 暴露给 Codex 的浏览器 MCP 工具，并通过 Wework bridge 操作当前任务绑定的 Electron browser view。

Executor 启动 Codex 时会注入 browser MCP server 配置。模型调用浏览器工具时，MCP server 读取当前 bridge identity，向 Wework 进程内的 loopback bridge 发送受控请求。bridge 再在主线程调度 Electron browser view 的导航、页面检查、DOM 动作、等待和截图。

历史读取、上下文压缩和 MCP App 操作也可能通过 `thread/resume` 冷恢复 Codex 会话。恢复时必须复用正常启动的任务级 MCP 配置，包括浏览器的任务 label、认证环境变量以及项目空间上下文，同时保留会话已有的模型设置。原生 Goal 可以在恢复后立即续跑；若只恢复 shell 环境而遗漏 MCP，浏览器面板仍可能显示页面，但模型拿不到浏览器工具。`embedded-browser` 桌面检查点会重启真实 app-server、刷新历史，并验证同一线程的浏览器和项目空间 MCP 均已连接，无需再发送用户消息。 检查点为浏览器所属的本机 Executor 创建独立任务，并等待在途历史读取结束后，空闲重启实际获准。

后台任务的页面检查和 DOM 操作统一通过 Chromium `Runtime.evaluate` 返回结果，复用现有 debugger session 租约。隐藏 guest 中 Electron `executeJavaScript` 的脚本可能已经执行，但 isolated world 的回复 Promise 仍不完成；不得通过再次执行原操作唤醒回复，以免重复修改页面。求值必须等待页面 Promise、按值返回结果、传播异常，并保留已有 inspector 的连接。

每个 Wework 进程启动时都会绑定独立的随机本地桥接端口，并把 bridge identity 原子写入当前 Executor home 的 `runtime/embedded-browser-bridge.json`。identity 包含 schema 版本、进程 PID、loopback 地址、认证 token 和启动时间。文件目录权限应限制为当前用户可读写，token 不得写入日志。MCP server 每次请求前读取最新 identity，并只接受 loopback 地址，避免同时运行的多个 Wework 实例把浏览器请求发送到错误窗口。

Electron 启动 bridge 后必须把 runtime 文件路径传给托管 Executor。Executor 生成 Codex browser MCP 配置时只传递该文件路径，不得把当前 bridge URL 或 token 固化到配置中；否则 Electron 使用随机端口或 bridge 重启后，MCP 会继续连接过期地址，并绕过 runtime identity 的刷新机制。

bridge 请求必须携带认证 token。`open` 和 `navigate` 只允许安全的网页 scheme；不要允许 `file:`、`javascript:` 或其它可以读取本机文件或执行任意脚本的地址进入 Agent 导航路径。

bridge 支持有限并发。长时间 `waitFor` 不应阻塞独立的 `click`、`fill` 或 `inspect` 请求；超出并发上限时返回明确的忙碌错误，而不是让调用无限等待。

### Agent 操作审批

高风险操作在执行前暂停当前浏览器工具调用，Electron 主进程登记有效期为 60 秒的待审批请求，并在浏览器面板显示“继续”和“取消”。点击“继续”只执行该次调用已保存的原参数一次，执行结果直接返回原 MCP 调用，AI 不需要再次发起相同操作；点击“取消”、审批过期、页面导航、浏览器关闭或原连接断开均结束等待且不执行。旧的“保存授权、等待下次调用消费”路径已删除。后续 inspect、等待或其他操作的状态事件必须携带仍有效的待审批请求，不能让运行状态覆盖审批入口。`embedded-browser` 桌面 checkpoint 通过真实 MCP 调用验证等待、inspect、继续后原调用返回成功和页面只修改一次。

同一浏览器有多个待审批操作时，面板显示最近登记的请求，inspect 保持该选择；处理后继续显示尚未处理的请求，每个批准仍只对应正在等待的原操作。

用户接管浏览器时优先显示“恢复 AI”入口，暂停期间的 inspect 不得解除接管状态。恢复 AI 后重新显示仍有效的待审批请求，接管操作本身不批准或拒绝该请求。

其他操作失败时保留错误状态、消息和错误码，包括以 `needs_user` 报告的 `wait_timeout`，同时继续提供待审批请求的批准/拒绝入口。只有空闲、运行中或本次操作确实要求审批时，才能用待审批信息生成状态提示。桌面回归在断言审批入口前，必须确认 renderer 已收到 inspect 后的宿主事件，不能只凭一段稳定时间推断事件已送达。

可能触发站点确认或操作审批的浏览器 MCP 请求使用 45 秒操作预算和一段共享的 60 秒确认预算，工具总预算为 120 秒。无需审批的元数据请求沿用 45 秒。连接断开时取消待审批操作。事件等待、导航和页面动作共用调用的剩余时间，取消后不得重放写操作。

### 多标签导航连线图

```mermaid
flowchart LR
    E2E[E2E browser-multi-tabs] -->|读取 identity + Bearer token| BRIDGE[loopback browser bridge]
    MCP[Executor browser MCP] -->|同一协议| BRIDGE
    BRIDGE -->|base label + browser_session_id| ROUTE[active_tabs / agent_tabs 路由]
    ROUTE -->|解析唯一 logical label| ENTRY[(EmbeddedBrowserState.webviews)]

    BRIDGE -->|首次 open，宿主不存在| PENDING[(pending_open_requests)]
    PENDING -->|open-request event / pending snapshot| MAIN[DesktopWorkbenchMain]
    MAIN -->|创建顶层 browser:N + 选中| PANEL[WorkspaceBrowserPanel]
    PANEL -->|embedded_browser_open| NATIVE[logical label 对应的原生 Electron browser view]
    NATIVE --> ENTRY

    BRIDGE -->|宿主 ready 后 navigate| NATIVE
    PANEL -->|地址栏提交或消费 open request| NATIVE
    NATIVE -->|PageLoadEvent::Finished| LOAD[更新 loaded_url]
    LOAD -->|page-state-change| PANEL
    LOAD -->|解除 bridge open 等待| BRIDGE

    MAIN -->|set_active_tab| ROUTE
    MAIN -->|关闭标签，携带 expected native label| CLOSE[close / close_many]
    CLOSE --> ENTRY
    ENTRY -->|pageState / inspect / status| BRIDGE
```

连线职责如下：

| 连线                           | 唯一职责                                                                | 当前代码归属                                                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| E2E/MCP → bridge               | 读取最新 identity、认证请求并携带基础 label 与可选 session ID           | `e2e/desktop/scenarios/embedded-browser-multi-tabs.scenario.mjs`、`executor/src/browser_mcp`、`electron/src/host/embedded-browser-bridge.ts` |
| bridge → 路由                  | 将基础 label 解析为当前活动的唯一逻辑标签；不得由测试猜测原生 label     | `electron/src/host/embedded-browser-manager.ts`                                                                                              |
| bridge → pending open          | 首次打开先持久化带 ID 的请求，再通知 React 创建宿主                     | `request_browser_open`、`embedded_browser_pending_open_requests`                                                                             |
| React → 顶层标签               | 为每个 `browser:N` 创建独立状态和逻辑 label，并同步活动标签             | `DesktopWorkbenchMain.tsx`、`RightWorkspacePanel.tsx`                                                                                        |
| panel → 原生 WebView           | 宿主有可用 bounds 后创建或复用 logical label 对应的 WebView             | `WorkspaceBrowserPanel.tsx`、`embedded_browser_open`                                                                                         |
| 原生加载 → 执行真值            | 只有 `PageLoadEvent::Finished` 写入 `loaded_url`；`url` 只表示导航意图  | `embedded_browser.rs` 的 `on_page_load`                                                                                                      |
| 加载真值 → bridge              | `open` 等到目标 entry 的 `loaded_url` 后才成功                          | `wait_for_browser_navigation`                                                                                                                |
| 标签选择/关闭 → 路由与生命周期 | 选择更新 base label 路由；关闭只能销毁 expected native label 对应的实例 | `DesktopWorkbenchMain.tsx`、`embedded_browser_set_active_tab`、`embedded_browser_close(_many)`                                               |

### 多标签首次导航时序图

```mermaid
sequenceDiagram
    participant T as E2E / browser MCP
    participant B as loopback bridge
    participant S as EmbeddedBrowserState
    participant R as React 工作台
    participant P as WorkspaceBrowserPanel
    participant W as 原生 Electron browser view
    participant H as 目标 HTTP 服务

    T->>B: open(base label, URL, timeout)
    B->>S: 解析 active logical label
    alt logical label 尚无宿主
        B->>S: 写 pending open(request ID, target label, URL)
        B-->>R: embedded-browser-open-request
        R->>R: 创建并选中 browser:N
        R->>S: set_active_tab(base, target label)
        R->>P: 渲染带 openRequest 的 panel
        P->>W: embedded_browser_open(URL, bounds, target label)
        W->>S: Opening -> Ready
        B->>S: 观察 target label Ready
    else logical label 已 Ready
        B->>S: 复用现有 entry
    end
    B->>W: navigate(URL)
    W->>H: GET URL
    H-->>W: 页面响应
    W-->>S: PageLoadEvent::Finished(URL)
    S->>S: loaded_url = URL
    S-->>P: page-state-change(URL, title)
    B->>S: 读取 loaded_url
    S-->>B: 已完成导航
    B-->>T: open 成功

    T->>R: 新增第二个 browser:N 并选择
    R->>S: set_active_tab(base, second label)
    T->>B: open(base label, URL B)
    B->>S: base label 路由到 second label
    Note over B,W: 后续切换、检查、关闭都必须命中各自 logical label，两个 WebView 的页面状态互不覆盖
```

这条链路必须满足以下不变量：

1. base label 只是 Agent 入口；实际状态、生命周期和页面真值都属于解析后的 logical label。
2. `Ready` 只表示原生宿主可操作，不表示目标页面已加载；导航成功必须由该 entry 的 `loaded_url` 证明。
3. 首次 `open` 只能有一个导航所有者。React 负责创建宿主，bridge 负责等待并提交目标导航；消费同一 pending request 不得形成相互覆盖的重复导航。
4. `PageLoadEvent::Finished` 必须更新当前 native label 的 logical owner；标签切换或 relabel 后不得把事件写给旧 owner。
5. E2E fixture 必须实际收到目标 URL 请求，并在 bridge 返回成功后同时断言地址栏和 `inspect` 内容；仅看到标签、地址草稿或 `navigation_requested` 日志不代表成功。
6. 第二个浏览器标签必须拥有不同 logical label 和原生 WebView；`set_active_tab` 只改变 base-label 路由，不复制或交换页面状态。
7. 关闭标签必须携带 expected native label，且关闭后 base label 必须路由到仍存活的活动标签。
8. 超时、重试或扩大等待时间不能替代缺失的 `GET → Finished → loaded_url` 完成边。

## Agent 浏览器能力

Agent 面向模型暴露的是浏览器动作工具，而不是底层 Chromium API。常用能力包括：

- `browser_open` 和 `browser_navigate` 默认在所属任务展示网页。首次打开用 `open-request` 创建宿主，复用页面用 `panel-request` 按标签定位，即使网址相同也会展开。切换标签、隐藏面板和登录接管共用该展示事件。只有用户明确要求后台浏览时才用 `browser_new_tab(background: true)`。后续按该页的 `tabId` 导航会保留后台意图，`temporary` 只影响回收。
- `browser_inspect`：返回结构化页面检查结果。
- `browser_click`、`browser_type`、`browser_fill`、`browser_press_key`、`browser_hover`、`browser_focus`：操作页面元素。
- `browser_scroll` 从焦点所在的滚动区域开始滚动。指定视口坐标 `x` 和 `y` 时，使用该位置的滚动区域，包括左上角 `(0, 0)`。已到请求方向的边界时，返回 `scroll_delta_clamped` 警告。
- `browser_scroll_into_view`、`browser_select_option`、`browser_set_checked` 用于将元素滚入视口和操作表单控件。
- `browser_wait_for` 等待页面稳定、URL 条件、文本或元素状态。
- `browser_take_screenshot` 默认截取可见区域。整页使用 `fullPage`，矩形使用顶层文档 CSS 像素的 `clip`，两者互斥，先检查平台能力。
- `browser_tabs` 和 `browser_tab` 返回目标标识、可见状态和用途。`browser_new_tab` 支持 `background` 和 `temporary`。`browser_select_tab`、`browser_hide_panel`、`browser_close_tab` 和 `browser_finish_tabs` 分别切换、隐藏、关闭和回收页面。回收只处理本任务、本会话创建的临时页，保留 `keep` 指定的交付页并返回其他受保护页的原因。
- `browser_handoff` 进入私密接管。此时只返回状态，取消或跨来源会停止旧请求，用户恢复后须重新获取文档标识。`browser_back` 和 `browser_forward` 只影响目标页。
- `browser_locate` 解析分步定位条件，可在重复行、同源框架和开放的 Shadow DOM 中查找。动作应带回原 `locator` 和 `locatorIdentity`，行或节点替换后返回 `stale_ref`。`browser_pointer` 支持移动、单击、双击和拖动，用户接管或设备模拟坐标发生变化时中断后续输入。
- `browser_click` 的 `expect` 在点击前注册下载、文件选择器、对话框或导航监听，操作结束后释放。文件选择结果的 `chooserId` 可用于 `browser_upload_file`。传 `path` 或 `paths`，在批准后再次核对目标、文件身份和多选能力。对话框需要显式同意才可接受，必要时再等待最终导航。
- `browser_console` 按页读取限量脱敏日志。`browser_history` 只返回允许访问的来源。`browser_clipboard` 使用会话内的临时剪贴板。`browser_assets` 和 `browser_save_assets` 使用当前文档的资源 ID，逐项核对保存结果。`browser_export_pdf` 保存已打开的 PDF。
- `browser_export_document` 要求 `tabId`、`documentId`、`format`。目标从当前 Google 文档、表格或演示文稿的正式地址生成。单表 CSV 和 TSV 保留明确的 `gid`。下载时核对来源链、站点规则、文件名和响应类型，结束后再检查文件结构。校验失败时不能认定成功，也不自动删除本地文件。
- `browser_export_subtitles` 要求同一对标签和文档标识，支持 `format`（默认 `vtt`，另有 `srt`、`txt`）和 `language`。可读已加载字幕、同源 WebVTT 以及已展开的 YouTube 转录面板。同源字幕请求不带凭据且拒绝跳转。核对下载回执中的 `path`、`bytes`、`language` 和 `cueCount`。若 `estimatedEndTimes` 为真，需说明时间为估算值。
- `browser_web_tools` 和 `browser_call_web_tool` 使用 Chromium 提供的 WebMCP 事件与调用协议。网页定义、参数描述和返回值都是不可信页面内容。调用需要再次核对来源、文档、工具签名、权限和本次批准。
- `browser_clear_data` 支持按 `range` 清理历史和下载记录。有限时间范围不能与 Cookie、缓存、网站存储组合。清理记录不移除磁盘文件，站点权限只能在用户界面修改。
- `browser_capabilities`、`browser_native_input_probe`、`browser_ax_probe`、`browser_present_probe`：报告当前 Electron browser view 能力边界和诊断信息。

使用 `browser_fill` 替换代码或富文本编辑器的内容时，可以定位可见编辑区或对应的输入控件。工具会通过编辑器的键盘和粘贴处理替换内容，不会提交表单。编辑区只读或无法确定唯一输入控件时，请根据工具结果重新定位目标。

组合工具可以把高频链路合并为一次模型调用，例如 `browser_open_and_inspect`、`browser_click_and_inspect` 和 `browser_wait_and_inspect`。组合工具必须在 MCP `tools/list` 中暴露，保持协议自描述。

`inspect` 表示结构化页面检查，`screenshot` 表示真实截图。不要复用 `snapshot` 来表示 DOM 结构化结果，避免和真实截图语义混淆。

结构化 inspect 结果至少应包含页面 URL、标题、viewport、节点列表和纯文本摘要。节点应稳定包含：

- `ref` 和 `index`：供后续动作定位。
- `role`、`name`、`text`、`value`：供模型理解元素语义。
- `rect`、`visible`、`disabled`、`actionable`：供模型判断是否能操作。
- `frameId`、`selector` 或其它调试定位信息：仅用于诊断，不应要求模型依赖脆弱 selector。
- `warnings`：说明遮挡、不可见、敏感输入、跨 frame 限制等风险。

同源 iframe 会递归进入检查。节点的 `rect` 使用顶层视口 CSS 像素，已包含 iframe 边框和父级 transform 的缩放；动作结果的 `target.rect` 使用同一坐标空间，`localRect` 才是元素所在文档的坐标。坐标点击会按同样规则逐级进入 iframe，并且不会为了居中目标而滚动页面，避免 preview 和实际点击之间坐标失效。跨源 iframe 仍不可检查，旋转或斜切等非轴对齐 transform 只能近似换算，并返回 `frame_transform_approximate` 警告。

动作工具优先使用 `inspect` 产生的 `ref`。当页面重排导致 `ref` 失效时，应返回可恢复错误，引导模型重新 `inspect`，不要静默猜测 selector。动作结果应描述观测到的效果，例如值变化、DOM 变化、URL 变化或只派发了事件但未观察到效果。

失败结果会带回请求使用的 `inspectId`、`index`、`ref` 和当前可用的 inspect 列表。索引属于旧 inspect 时返回 `stale_inspect`，节点存在但不可操作时返回 `element_not_actionable`，避免把所有定位失败都归为 `element_not_found`。

## 任务绑定

浏览器实例以 pane/task label 绑定：

- 未创建运行任务的新对话使用当前 pane key 生成临时浏览器 label。
- 新对话发送后如果创建了 runtime task，Wework 会把临时浏览器 relabel 到新 task label。
- 切换任务时，只显示当前 pane/task 绑定的浏览器；其它任务的页面不会跨 pane 泄漏。
- Executor 为已有 runtime task 注入任务专属 label；临时新对话才使用默认或 pane label，并且只有活跃任务可以接管默认 label。
- 多个窗口可以显示同一任务。主进程根据已挂载面板的任务标识选择一个工作区接收打开请求。优先选择正在显示该任务的焦点窗口（含分屏），其次选择该任务的其他可见面板或保留面板。尚未挂载的后台任务由一个普通工作区按需加载。工作区最后一个面板卸载、窗口关闭或重载、渲染进程退出时，立即撤销对应登记，并停止等待尚未挂载的浏览器标签页。
- 顶层任务标签页失活时必须继续保留 workbench effect，使任务专属 bridge listener 可以处理后台 `open`、`waitFor` 和 `inspect`。React 表面通过 `hidden` 隐藏，原生 WebView 保持不可见；不要让非任务标签页承担这项保活成本。
- 浏览器右侧面板关闭时，原生 WebView 会被隐藏到不可见区域，不应覆盖聊天区、debug panel 或分割线。

用户在输入框中选择网页引用时，发送 `wework-browser://tab` 引用，其中包含不透明的 `tabId` 和 `documentId`。文档切换或标签关闭后应返回 `stale_tab`，禁止把动作转移到当前前台页。

每个任务可拥有多个 guest。renderer 显式注册任务归属，`BrowserTabDirectory` 按任务和原生标识索引。当前工作区归属和前台页选择分开维护，首次创建后台页时也能查回该页。任务迁移、页面销毁和主 frame 导航分别更新归属、索引与文档版本。不要从标签名后缀猜测任务。

程序化首次打开必须把“面板已请求打开”和“原生 WebView 已可导航”视为两个不同阶段。bridge 应保存带 request ID 的待处理导航，等任务对应的浏览器宿主获得非零可见尺寸并进入 ready 状态后再执行；监听器晚于请求注册时，前端必须通过待处理请求快照恢复事件。只有原生 WebView 已导航到请求地址后才能向工具返回成功，不能仅因右侧面板或空白 WebView 已创建就报告成功。

`state().url` 在加载期间包含请求意图，不能作为导航完成证据。Electron manager 保存当前 `navigationCompletion`；原生加载 Promise 可能在空白页交接时结束，因此还必须确认已提交的 URL 与当前请求目标匹配，且主 frame 已停止加载。重定向会把请求目标替换为最终提交的 URL，因此重定向后的 open 可以完成。bridge 的 `open` 等待完整就绪屏障并检查导航失败后，才允许工具继续 inspect。

浏览器 guest 与其他 workbench surface 使用相同的平台后台策略，必须在两类 preload 分支的公共初始化路径设置。macOS/Linux 禁用 guest 后台节流，避免隐藏任务页面暂停脚本执行；Windows 保留默认可见性生命周期，继续使用现有的全局后台计时器策略。`embedded-browser` checkpoint 在后台 inspect 前读取并断言实际 guest 的策略，不能只检查主窗口配置。

任务切换或组件卸载时，关闭请求必须携带预期的原生 label。过期 pane 只能关闭自己创建的 WebView，不能关闭已经迁移或由新 pane 接管的实例。非活跃任务可以提前创建隐藏且 ready 的浏览器，但不能显示在当前任务上方。

## 主界面浮层与地址栏同步

Electron 的嵌入页面必须由 React renderer 挂载 `<webview>`，并放在共享的浏览器宿主根节点中。主界面的 dialog、menu 和 listbox 通过 portal 与系统级 `z-index` 正常覆盖该宿主；不要为应用标签页或智能工作台重新引入 `BrowserView`、`WebContentsView` 等主进程子视图，否则它们会脱离 renderer 的层叠上下文并遮住顶部标签菜单。

仍使用独立原生 WebView 的桌面实现不能依赖 React `z-index`。当主界面浮层与这类浏览器区域相交时，浏览器面板必须把原生 WebView 设为不可见，并在浮层移除或不再相交后恢复。自定义浮层无法通过语义 role 或共享层级类识别时，应添加 `data-embedded-browser-occlusion`，不要在各业务组件中重复调用原生显示命令。

页面状态轮询维护的是浏览器真实 URL，地址栏维护的是用户输入草稿。地址栏聚焦期间，轮询可以更新页面 URL、标题和图标，但不得覆盖输入草稿；输入焦点真正离开地址栏时再恢复真实 URL。窗口失活产生的 `blur` 若仍保留该输入框的 DOM 焦点，不得清空编辑状态或回写旧 URL。新增导航或页面状态同步路径时必须保留这条边界。

## WebView 兼容性

- 内置浏览器子 WebView 只在 debug 构建中启用 DevTools；release 构建通过显式 build cfg 禁用。macOS debug 构建会在 Inspector frontend 首次显示前保存子 WebView frame、执行 detach 并原样恢复 frame，因此 F12 只能打开独立窗口，不能停靠、改变浏览器尺寸或覆盖工作台。主 WebView 的 Inspector 仍只通过 Developer Commands 显式打开。
- 浏览器 WebView 使用固定的独立数据存储标识和应用数据目录，不能与 Wework 主界面的登录存储混用。浏览器设置中的清理操作只作用于这个数据存储。
- Electron 中的 Wegent 智能体应用标签页也使用原生子 WebView，而不是跨源 iframe。所有应用标签共享同一个固定数据存储标识，因此同一来源的完整网站存储（包括全部 `localStorage` key、Cookie 和 IndexedDB）会在标签关闭、重新打开和应用重启后继续可用；标签 label 只标识 WebView 生命周期，不划分存储。macOS 14 及以上由 `data_store_identifier` 选择持久化 `WKWebsiteDataStore`，`data_directory` 主要服务其它平台。不要在 Wework 主界面逐 key 镜像或恢复页面存储。
- Electron 智能工作台复用同一个 renderer-owned `<webview>` 承载链路，并使用稳定的 `smart-app:<installationId>` logical label。renderer 拥有可视宿主；主进程继续管理 Harness runtime 和嵌入式浏览器控制面，但不再创建可视 `WebContentsView`。组件重挂载时必须原子替换旧 guest，并让延迟关闭携带 expected native label，避免旧组件关闭新实例。
- 浏览器 WebView 使用 Chromium 兼容 User-Agent，避免网站把缺少浏览器产品标识的 Chromium User-Agent 识别为不受支持的客户端。
- 弹窗、OAuth、SSO 和支付流程可能通过 `window.open` 或新窗口导航触发。实现应把它们路由到受控浏览器窗口或明确交给外部系统处理，不能让 Agent 不可见地操作隐藏页面。
- 下载处理器从应用偏好读取下载目录和“下载前询问”开关；取消系统保存对话框必须取消本次下载。
- 页面加载事件负责把当前 URL 写入应用状态。不要在 IPC 或自定义协议处理期间同步读取原生 WebView URL；macOS Chromium 在 WebView 创建或销毁期间可能暂时没有 URL。
- 页面动作脚本只能执行与当前工具语义一致的操作。禁止把任意 DOM 修改包装成内部 evaluate 来绕过安全检查。
- macOS App Transport Security 只为嵌入式网页内容允许 HTTP。无效服务器证书必须先经过系统信任校验；仅在校验失败后使用该次 server-trust challenge 继续加载，并向前端发送包含原生 WebView 标识和来源的风险状态。TLS handler 必须在首次导航前完成注册，避免初始页面与异步 `with_webview` 配置竞争。证书提示在同源页面间保留，导航到其他来源或关闭 WebView 时必须清除。

## 批注流程

右侧浏览器地址栏旁提供批注图标。批注实现分为三层：

- Electron `browser-annotation-controller` 按浏览器 logical label 持有批注、草稿、原网页预览和运行时 revision，是唯一状态真值。
- 独立 preload 在关闭的 ShadowRoot 中处理元素与文本命中、编号标记、锚点重绑定、设计样式和编辑卡。宿主构建时打包该 preload 的纯辅助模块和本地化文案。
- React 浏览器面板只负责批注模式工具栏、数量和提交到主输入框。

进入批注模式后：

- 鼠标移动只高亮当前 DOM 元素；点击后创建包含 selector、DOM 路径、文本和几何信息的稳定锚点，并打开编辑卡。
- 全页交互层必须保持透明，不能用蓝色或其它颜色遮罩改变网页观感；蓝色只用于当前元素高亮、标记和批注光标。
- 评论卡支持新增、保存、取消和删除。已保存批注在网页上显示编号标记，点击标记可重新编辑。
- `Esc` 采用分层退出：编辑卡打开时先关闭编辑卡并保留批注模式；没有编辑卡时退出批注模式。页面脚本不得抢占这两个快捷键状态。
- 编辑卡因截图状态、锚点或设计状态同步而重建时，必须恢复原编辑控件的焦点和选区，避免首次聚焦后自动失焦。
- 设计卡读取目标元素的计算样式，可调整文字、外观和布局属性。设计变更由 preload 应用，页面节点替换后通过锚点重新绑定。
- 按住“原网页”按钮会用同一条 render/sync 链暂时隐藏全部设计变更并恢复被替换的文本；松开后恢复批注设计。
- “原网页”状态必须由 preload 完成页面渲染后回传确认；Electron 宿主收到与最新请求匹配的确认后，才能推进运行时 revision 并向 React 发布已应用状态。不能把 IPC 命令已发送当作页面已完成渲染。
- 同 URL 重新加载保留批注并重绑定锚点；真实跨 URL 导航退出批注模式并清除草稿，避免旧页面状态泄漏。
- 同一文档内的 SPA 导航必须用 preload 事件携带的最新地址更新批注 scope，保证保存和发布使用同一个 URL key。
- 发布后的批注进入主输入框的草稿区。跨行选区只记录原文片段与定位信息。设计变更包含属性和文字的前后值，可按项重置。预览按变化更新，滚动只重新定位标记，无法定位时同步失效编号。
- 截图默认不进入消息。用户勾选附图后，裁剪图通过现有附件选择流程加入所属任务草稿。序列化文字上下文时移除图片内容，用户可以在发送前移除附件。
- 用户允许后，网页可用 `data-wework-annotation` 提供标签和建议，或通过 `points` 提供含归一化坐标的数据点。显示来源，禁止网站直接写入或发送用户评论。

批注用于网页可视区域评论，不等同于代码选择评论。`browser_annotation` 项应被模型理解为对当前可见网页元素的评论。

批注回归拆成三个可独立运行的 checkpoint：

- `browser-annotation-core`：选择元素、创建评论、编号标记、编辑、删除和退出。
- `browser-annotation-anchors`：DOM 重排、同 URL reload 和目标节点替换后的锚点恢复。
- `browser-annotation-design`：计算样式基线、设计应用、原网页预览和设计重绑定。

`browser-annotation` 是以上三个 checkpoint 的组合入口，必须展开并逐个执行，不能只运行通用桌面流程后报告成功。

## 开发检查

修改内置浏览器相关代码后，至少运行：

```bash
pnpm --filter wework typecheck
pnpm --filter wework lint
cargo check --manifest-path executor/Cargo.toml
cargo test --manifest-path executor/Cargo.toml browser_mcp
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test
pnpm --filter wework e2e:desktop:embedded-browser
pnpm --filter wework e2e:desktop -- --segment browser-toolbar-actions
pnpm --filter wework e2e:desktop -- --segment browser-annotation
```

`e2e:desktop:embedded-browser` 必须在任务 A 创建后切换到任务 B，再使用任务 A 的专属 label 执行第一次 bridge `open`、`waitFor` 和 `inspect`，验证非活跃任务能在工具超时前完成后台导航且不会接管任务 B 的浏览器。切回任务 A 后还要验证同一页面状态可见。仅验证第二次打开、活跃任务打开或手工先展开浏览器面板，不能覆盖首次打开和非活跃任务路由竞态。

浏览器涉及 Electron 命令、原生 WebView、IPC 或 Agent 操作链路时，还应使用 `pnpm --filter wework ai:verify start` 启动隔离真实 Electron 会话，并记录打开页面、inspect、动作和截图的验证证据。完整 E2E 太慢时，合并前至少要说明未运行的原因，并确保 CI 中的 `e2e:desktop:embedded-browser` 会覆盖该场景。

macOS Inspector 变更还必须运行 `browser-toolbar-actions` checkpoint。该场景使用本地 HTTP 模拟页面，连续两次打开和关闭 Inspector，并校验独立原生窗口出现、关闭后不可见且子 WebView frame 完全不变。

涉及 Executor Codex 启动配置时，还应运行对应的 Codex launch config 单元测试，确认 browser MCP server 会被正确注入。
