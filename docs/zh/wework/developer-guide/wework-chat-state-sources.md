---
sidebar_position: 18
---

# Wework 聊天状态信源

本文记录 Wework 聊天链路的状态信源和维护规则。目标是让 UI 只读取明确的单一派生状态，避免发送按钮、消息流、队列和 runtime 任务状态互相覆盖。

## 核心原则

1. `RuntimeTaskMachine` 是单个任务执行、turn、Goal 和未读生命周期的聚合根；reducer 只是状态机内部的转换实现。
2. `RuntimeTaskLifecycleStore` 管理所有任务状态机并路由 executor、UI 和 transcript 事件，是前端任务生命周期的唯一信源。
3. `RuntimeTaskLifecycleProvider` 只把 Store 订阅适配给 React，不持有、不缓存、也不派生生命周期状态。
4. `useWorkbenchPaneSession` 管理消息、排队输入等 pane 内容，但任务和 turn 生命周期事实全部读取 Store。
5. `runtimePaneStatus.ts` 只是把生命周期快照投影到现有 pane 展示字段的只读适配层，不能自行推断执行或 turn 状态。

侧栏优先级筛选中的显式 `interactionStatus` 也只读取生命周期 Store 的投影；
任务列表旧快照不能在视图层重新覆盖已经接受的用户回复。

## 单任务刷新与列表开销

`runtime.work.changed` 和跨窗口任务变更共用串行刷新队列：读取未结束时，
后续事件只标记一次待刷新；结束后再读取最新快照，不并发发出多份完整列表。
队列销毁后不再补发请求，读取错误保留在诊断日志中，下一次事件可重新刷新。

`runtime.tasks.list`（包括通知中心的缓存待办轮询）只读取 Runtime 任务清单，
不能逐条打开 Issue 数据库、申请写事务或回写 Issue 状态。
Issue 状态投影由执行生命周期、绑定完成和显式 `todos.list` 协调负责。
`inventory_read_tests` 使用合成的大历史库验证缓存扫描不写入 Issue 库且生命周期
仍能同步状态；桌面 `idle-executor-requests` 检查点另验证变更事件突发不会产生重叠列表读取。

Goal 更新、清除和轮次结束后的状态确认只刷新对应执行：存在单任务查询能力时，
`refreshRuntimeTask` 调用拥有者的 `runtime.tasks.get`，不能为每次事件读取整台设备的
`runtime.tasks.list`。不存在的任务返回空，读取失败直接传播，不能再用全量列表重试。
项目授权会话继续保留原有项目读取路径；标题、置顶和督导事件仍优先于请求期间返回的旧快照。
单任务摘要必须保留已有的 `origin` 与 `changeRequests` 展示上下文，否则状态刷新会移除
助理通知、处理记录或 PR 关联。执行配置和会话正文仍不得进入该摘要。
点查询和列表查询复用同一工作区 Git 投影，保留当前分支与远端信息，避免状态刷新移除侧栏 PR 状态。

本地项目 `todos.list` 批量解析历史 runner 绑定，不在逐行映射任务时重复扫描执行记录。
显式绑定保持不变；单一历史设备补充绑定，多设备保留冲突信息。该读取不写入数据库，
也不引入索引或数据迁移。`runner_history` 单元测试覆盖大任务集，桌面 `goal-state-sync`
检查点验证连续 Goal 更新会获得对应任务的真实单任务查询响应。

## 助理逻辑会话与执行会话

主助理、角色聊天和后台统筹保留稳定的 Runtime task ID；原生 Codex
`threadId` 只是当前执行会话。切换时，在同一个 Runtime 索引更新中保存旧线程的
`conversationSessions` 边界和新的当前线程，不复制原生消息，也不创建第二份聊天数据库。
没有分段信息的既有 task 按原线程直接读取，第一次切换时才登记历史分段。

第一阶段不自动轮换、不生成摘要。显式调用已有 `runtime.tasks.send`，传入
`startNewSession: true`、`expectedThreadId` 及新会话的首条消息；助理 conversation
入口通过 `options` 传递这两个字段。请求仍使用现有发送锁、命令去重和串行调度。
正在执行、排队、等待问题或审批、存在活动 Goal，以及当前线程已变化时拒绝切换。
普通任务不支持这个助理专用选项。调用方负责提供新会话需要的业务上下文。

`runtime.tasks.transcript` 和搜索仍是唯一历史入口。分页游标绑定逻辑 task、原生线程
和方向，跨分段时继续调用同一个原生历史读取器。消息的 `sessionThreadId` 保留原执行
归属，响应的 `threadId` 指向当前执行会话。旧分段读取不得恢复原生执行、合并当前
缓冲区或改变当前生命周期；旧线程的迟到通知不得更新当前分段。已关闭分段不另列为任务。
业务消息和工作结果始终投递到稳定 task，队列在执行时解析当前线程。

审批和结构化问题保留现有原生线程、轮次与请求绑定，不迁移、不重建，也不能因切换
获得新的权限。长期记忆仍沿用原有分域、修改和遗忘规则。`stand-in-sessions` 桌面
检查点使用真实 Electron、Executor 和 Codex，仅模拟模型，覆盖待回答问题阻止切换、
回答后新上下文、跨段历史与搜索、旧游标、工作结果回报、后续消息及应用重启。
主助理技术操作沿用自动审查；人工操作审批继续由既有 `stand-in-action-confirmation`
检查点验证，不为会话分段改写审批策略。

## 待处理事项的成员与错误清理

归档操作成功后，必须通过共享生命周期 Store 移除任务，再清理发起视图的任务列表。
这项已确认的用户操作不受后台快照写入拥有者限制；不能通过非拥有者的只读视图
调用移除，否则待处理页内嵌会话仍会从共享生命周期恢复旧问题。后台快照写入保护保持不变。
执行器持久化归档结果后发送已有的 `runtime.work.changed` 事件，促使其他订阅视图
刷新自己的任务清单；只清理发起视图不足以使内嵌待办会话的旧清单失效。

待处理事项的扫描候选来自当前任务信源和设备待办清单，历史问题缓存不能重新引入
已经归档或移除的任务。设备清单读取成功后，移除不再属于候选任务的问题缓存、
历史读取成功标记和对应错误；设备读取失败或离线时，保留该设备的已有清单，
不能把连接失败当成空清单。侧栏隐藏任务仍可通过设备待办清单被发现。
已有会话缓存中的已确认归档标记优先于离线清单保留，即使归档任务已从共享生命周期
移除，也不能让旧问题重新出现；撤销归档时沿用现有标记清理流程。

发现本机身份、读取待办清单、读取会话和归档已回答问题的异常，通过现有诊断通道
写入 `runtime-launch.log`，检索 `pending-interaction-load-failed`。记录操作阶段、
设备和任务标识，以及异常消息、堆栈、错误码和状态码；不序列化请求或会话正文，
敏感字段沿用日志写入层的脱敏规则。导致待办不可用的设备离线状态每次变化只记录一次。

桌面 `human-interactions` 检查点覆盖缓存未回答问题后真实归档任务，验证后台轮询和
页面重载后没有残留事项或加载错误，也不会自动恢复已归档任务。

## 待你处理的回答草稿

`RuntimeInteractionsProvider` 直接持有并同步提供账号隔离的回答草稿。
受控输入框的每次编辑必须直接更新这份状态，不能先更新子组件状态、再通过
effect 发布快照。后者会在输入事件结束时把旧草稿写回 DOM，即使随后恢复了新值，
也会打断中文输入法的组合过程。持久化可以使用 effect，但输入值不能等待持久化
或快照发布。切换账号后，旧账号的异步回调不得写入当前账号草稿。

回归测试应检查组合输入过程中每一次应用侧 `value` 写入，而不只检查最终文字。
桌面 `human-interactions` 检查点复用真实问题和回答提交链路，验证 DOM 组合事件下
没有旧值回写、焦点丢失或输入框重挂载；该自动化不等同于验证操作系统候选窗。

## 侧栏新会话与手动排序

独立会话和项目任务使用同一条排序规则：已有手动顺序时，尚未写入该顺序的新会话
排在已排序任务之前；已排序任务保持用户指定的相对顺序。executor 只为手动顺序中
的任务返回 `sidebarOrder`，列表刷新或重载后不得把新会话追加到底部。切换模型、
调整推理强度和提示词引用都不改变这条规则。

首次拖动会话到另一个会话之前时，持久化顺序必须同时包含被拖动会话和目标会话。
否则目标会话会被当作未排序任务，破坏拖动结果。

## 最近 turn 的身份

`turn.id` 只表示正在运行的 turn，完成后可以清空。`turn.latestId` 保留从运行事件、transcript 或 executor 快照确认的最近 turn 身份；任务列表刷新、完成时间精度变化和其他元数据更新不能清除它。回复预测以 `turn.latestId` 标识请求，等待真实 turn 身份可用后才生成建议。新 turn 启动时，原建议仍会失效。

## 状态信源清单

| 状态                          | 唯一信源                                                                                                                        | 派生值/使用方                                                                                          | 维护规则                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 消息内容与消息状态            | `useWorkbenchPaneSession.messages`                                                                                              | `MessageList`、导出、文件变更、request user input                                                      | 只能通过 transcript reset 或 `reduceWorkbenchMessages` 更新                                                                                                                     |
| assistant turn 是否活跃       | `RuntimeTaskLifecycleStore` 中任务快照的 `turn.phase`                                                                           | 消息流式展示、调试状态                                                                                 | 实时 stream 与 transcript 事件统一路由到任务状态机；布局和 pane 代码不能再从消息自行推断 turn 是否活跃                                                                          |
| 本地发送阶段                  | `RuntimeTaskLifecycleStore` 中任务快照的 `turn.phase`                                                                           | `status.isSubmitting`、`status.isWaitingForAssistantIndicator`、兼容字段 `sending/waitingForAssistant` | 乐观发送、确认、拒绝、stream 开始与结算都作为任务状态机事件处理                                                                                                                 |
| 当前 runtime 运行快照         | executor 的 `running` 输入经 `RuntimeTaskLifecycleStore` 路由                                                                   | 生命周期快照、侧栏、composer、消息区、队列推进                                                         | executor 字段是权威外部事实；生命周期 Store 是前端唯一访问入口，乐观转换也由同一状态机维护                                                                                      |
| pane 是否忙碌                 | `paneSession.status.isBusy`                                                                                                     | 当前 pane 队列是否可推进                                                                               | 由 `isSubmitting`、`isAwaitingAssistant`、`isAssistantStreaming`、`taskExecution.running` 合成                                                                                  |
| 队列消息                      | `queuedMessages`                                                                                                                | `ConversationQueuePanel`、自动发送下一条 follow-up                                                     | 只在 pane session 内增删改；推进条件必须使用 `status.canSendQueuedMessage`                                                                                                      |
| 引导消息                      | 按生命周期阶段唯一：待应用时为 `queuedMessages`；应用后为当前或后台 live projection；Provider 覆盖该 turn 后为 Codex transcript | `ConversationQueuePanel`、`MessageList`                                                                | 引导成功后必须先从队列移除；源 pane 未挂载时写入的后台缓存只用于填补运行中 transcript 窗口，不能合并进 Provider 分页消息，Provider 覆盖同一 turn 后必须整体接管                 |
| transcript 加载与分页         | `transcriptLoading`、`transcriptHasMoreBefore`、`transcriptBeforeCursor`、`loadedTranscriptRanges`                              | 滚动加载、turn navigation                                                                              | 只由 transcript API 响应更新                                                                                                                                                    |
| runtime goal                  | `threadGoal` + `pendingGoalState`                                                                                               | goal bar、goal draft、首条消息 initial goal                                                            | 已持久化目标来自 runtime goal API；新建任务前目标暂存在 pending seed                                                                                                            |
| request user input 已处理集合 | `answeredRequestUserInputIds`                                                                                                   | 隐藏已响应/忽略的 request user input 卡片                                                              | 只由提交或忽略动作更新                                                                                                                                                          |
| 模型上下文用量                | Codex `thread/tokenUsage/updated` runtime stream 事件；`runtime.tasks.transcript.contextUsage`                                  | composer 右下角上下文窗口用量圆环和 tooltip                                                            | executor 必须原样转发 Codex token usage notification，并在历史 transcript 响应中从同一 rollout 读取最新 token count；UI 只按当前 runtime task 保存到 `projectChat.contextUsage` |
| 长回复正文与工具输出          | `reduceWorkbenchMessages` 的预览窗口；`runtime.tasks.transcript` 的截断字段与完整加载标记                                       | `MessageList`、processing block、Debug Panel 内存摘要                                                  | 默认 resident `messages` 只保留尾部预览、原始长度和加载引用；只有用户显式加载完整 transcript 后，当前 pane 才能升级为完整态并替换 `messages`                                    |
| 附件/模型/技能选择            | `projectChat` context                                                                                                           | send payload、composer 控件                                                                            | 当前 LocalTask 内选项锁定由 `projectChat.isOptionsLocked` 派生                                                                                                                  |
| 设备可用性                    | `state.devices` + 当前任务/项目设备选择                                                                                         | composer disabled reason、设备提示                                                                     | 只用于发送前置条件，不参与 assistant streaming 判断                                                                                                                             |

## 会话滚动与图表渲染

轮次导航在目标行实际对齐前持续拥有该目标，虚拟列表必须保留目标行。原生 `scrollend` 只表示一次滚动结束；若行高重新测量后目标位置改变，应按当前几何位置重新定位，不能提前释放目标。临时行重挂载也不能作为导航完成。用户滚动、切换目标或组件卸载仍立即取消原导航。

```mermaid
flowchart LR
  A[点击轮次导航] --> B[保留目标行]
  B --> C[核对目标实际位置]
  C -->|偏离| D[按最新测量重新定位]
  D --> C
  C -->|已对齐| E[释放导航目标]
  B -->|用户操作或卸载| F[取消原导航]
```

消息列表的尺寸由 TanStack Virtual 和原生 ResizeObserver 统一维护。滚动期间继续显示正文，行组件按消息身份复用；不要再添加第二套行高写入、滚动占位正文或逐帧 Markdown 高度估算。

首次进入会话定位到最新内容，恢复阅读时使用保存的位置。接近已加载历史顶部时，滚动容器内的边界观察器提前请求上一页。连续向上滚动时，视口实际移动速度和最近的加载耗时可以让请求更早发出，最多提前六屏。同一边界只自动请求一次。插入历史记录时，使用稳定的消息、内容块和段落标识保持阅读位置。

还有历史可读时，顶部保留 1px 的边界标记。自动加载提示悬浮在零高度的吸顶容器中，出现和淡出都不改变正文高度。桌面工作台靠近顶部时才显示提示，使用内置滚动区域的会话在加载期间保持提示可见。搜索打开时保留显式分页入口，隐藏面板暂停自动加载。请求失败或完成后边界未推进时保留手动恢复入口，避免循环请求。手动按钮通过 portal 显示，重试期间保留按钮和键盘焦点。

图表预览按文档、源码、主题和服务地址缓存清洗后的静态 SVG 产物及尺寸。Mermaid 编译串行执行，同一产物的并发请求共享一次编译；消息挂载静态图片和轻量缩放画布，全屏复用相同产物。内联图表允许纵向触摸滚动会话，全屏保留自由拖动。离屏重挂载不应重新编译同一图表，也不应保留每行独立的完整文件查看器。

```mermaid
flowchart LR
  A[滚动容器] --> B[历史边界预取]
  B --> C[上方插入历史]
  C --> D[恢复语义阅读锚点]
  B --> E[正文外加载提示或分页按钮]
  F[消息行] --> G[图表产物缓存]
  G --> H[静态图片与轻量缩放]
  H -->|打开大图| I[全屏展示相同产物]
```

## 看板会话分屏

项目空间看板上的 Hover 任务面板是原任务会话的分屏视图，不是独立预览会话。任务页、Hover 面板和卡片摘要必须使用同一个 runtime task address，并读取 `runtimeConversationCache` 中同一份 canonical `RuntimeConversationTurn[]`。

- Hover 面板直接复用 `TemporaryChatPanel`，消息加载、实时事件、继续对话和附件都进入原任务会话。
- 卡片上的进展文字和工具活动只能通过纯 selector 从 canonical turns 即时投影；不能保存 `finalResponsePreview`、序列化 assistant message，或维护 board/Hover 专用消息缓存。
- 服务端确认 transcript 已 idle 时，响应是该任务的权威快照，应替换缓存中不存在于服务端的旧 terminal turns；运行中的 transcript 才与本地缓冲事件合并。
- 已结束会话在没有完整会话视图保活时空闲五分钟后回收。卡片摘要可以监听更新，但不能因为看板常驻而阻止回收；打开的任务页或 Hover 分屏在订阅期间保活。
- 看板只为运行中和待审核任务预取有限的 transcript 尾部。增加预取范围前必须先证明 UI 需要，不能为了生成一行摘要加载或复制完整工具输出。

## Runtime 事件流

会话流协调器始终只保留一个订阅，并优先使用活动页面的服务实例。活动页面切换到不同的服务实例时，先释放旧订阅再订阅新实例，避免隐藏页面保留的设备路由遗漏事件。同一服务实例内转移活动页面时保留原订阅，消息仍只交给活动页面处理。

生命周期协调器在服务实例替换时也必须接续尚未完成的事件恢复。恢复原因与任务地址跟随同一 lifecycle Store 保留；旧订阅读取被取消后，新订阅重新读取权威任务和 transcript，继续查询待发送消息的收据。它不能把服务对象变化视为事件恢复已完成，也不能把空收据当作发送成功。

1. 新消息提交时，`sendPhase` 进入 `submitting`。
2. runtime 接受请求后，`sendPhase` 进入 `awaiting_assistant`。
3. `chat:start` 转换为 `assistant_started`，消息 reducer 创建/更新 assistant streaming 消息，`sendPhase` 回到 `idle`。
4. `chat:chunk` 和 block 事件只更新 `messages`。
5. Codex `thread/tokenUsage/updated` 事件只更新 `projectChat.contextUsage`，不能创建空消息，也不能写入 transcript。
6. 打开历史任务时，`runtime.tasks.transcript.contextUsage` 只恢复当前任务的 `projectChat.contextUsage`，不能通过额外 UI fallback 重新扫描消息或任务列表。
7. `chat:done`、`chat:error`、取消事件通过 reducer 结算 assistant 消息，并触发 work list 刷新。
8. 如果 runtime work 与消息状态不一致，不做兜底结算；必须修正缺失的 stream event、transcript 数据或 reducer action。

发送启动期间可能先收到 `source: pending_local_task`、空消息且
`running: false` 的本地 transcript，此时真实 runtime task 尚未出现在任务列表中。
当 turn 仍处于 `submitting` 或 `awaiting_assistant` 且没有已结算 assistant 时，这个
transcript 不能结算 executor 或 turn；后续任务列表的 `running: true` 才是已启动
executor 的权威快照。流式 assistant 已明确存在时返回的 `running: false` 仍然是终态，
必须正常结算，不能把所有 false 快照一概忽略。

Codex provider 可能只发送带完整正文的 `item/completed`，而不发送
`item/agentMessage/delta`。executor 必须在当前最终回复尚未接收任何 delta 时把该完整
正文转换为一次 `response.output_text.delta`；已接收 delta 时则忽略完成快照，避免
重复正文。临时聊天的实时正文不能依赖 `thread/read(includeTurns)` 补回
丢失的实时文本。

任务在后台结算后，用户切回 pane 时可能先加载到只包含上一轮的旧 transcript。
`useWorkbenchPaneSession` 必须比较缓存最新轮和 transcript 已结算 assistant 的轮身份；
轮身份由 `turnId` 与标准化 `subtaskId` 共同表示。transcript 尚未覆盖同一轮时，缓存仍
是当前消息的权威来源；只有同一轮 assistant 已在 transcript 中结算后，才切换为
transcript。不得按正文长度、block 数量或其他内容权重推断新旧。

work list 刷新也可能立即触发一次已完成 transcript 重载。该 transcript 负责最终文本、
消息状态和文件变更，但 Codex 的 `thread/read` 可能暂时缺少实时流中已经完成的工具
条目。实时消息在 `assistant_done` 入口用规范 `turnId` 标准化 `subtaskId`；切换到同一
轮 transcript 后，`useWorkbenchPaneSession` 保留 transcript 的权威字段，同时补回实时
消息中状态为 `done` 或 `error` 且 transcript 尚未包含的 tool block。不得补回
`pending` 或 `streaming` block，否则已完成任务会重新显示为执行中。

同一个 Codex turn 可能因为工具调用或中途引导被拆成多条 assistant 消息。每条消息
必须使用不同的消息 `id`，但都保留相同的规范 `turnId`。fork、回滚等 turn 级操作
只能使用 Codex 持久化的规范 turn ID，不能使用为了界面分段生成的消息 ID。

### Codex Turn 身份与恢复

Codex app-server 的 `turn/start` 返回值是新 turn 身份的权威来源。executor 必须在
请求成功后立即记录返回的 turn ID；后续 `turn/started` notification 只用于确认或
纠正，不能作为进入活跃 turn 的必要条件。这样即使实时通知延迟或遗漏，引导和中断
仍能定位当前 turn。

界面与引导必须统一读取 `NativeExecutionState`，不能用本地请求控制记录判断任务是否
运行。启动回执只允许把仍属于当前请求的 `starting` 状态绑定到返回的 turn；后续
原生通知补齐进程代次和时间信息。已结束或已被替换的请求不能被迟到回执重新激活，
同一轮次的迟到启动通知也不能恢复已经停止的状态。
Goal 的原生续跑可能超过本地请求的生命周期，即使请求控制记录已清理，仍应能引导
原生状态中的运行轮次；等待下一轮时只做有界等待，不另建引导状态。

会话恢复接入与共享进程保护使用不同的忙碌条件。`thread/resume` 等待本地执行持有者和
原生活跃 turn 结束，但不能仅因 Goal 仍为 active 就阻塞：没有活跃 turn 的 Goal 可能
必须先恢复会话才能继续。活跃 Goal 仍保护共享进程，阻止后台空闲重启或配置改写；
恢复时若需更新 MCP 权限或运行指令，仍须等待旧订阅的 `thread/closed` 后才能重载。
恢复过程保留原会话、目标创建时间和累计用量，不通过清除或重建 Goal 解除接入等待。

原生运行模式以 `collaborationMode` 保存到执行快照；会话控制续接也读取
`modelSelection.options` 中的已选模式。旧快照中的 `collaboration_model: single`
不能覆盖当前选择的普通或计划模式。普通与计划模式在恢复时明确启用原生 V2 协作，
因此此前误写为 disabled 的原线程可以继续使用 subagent；明确指定的单代理执行仍禁用
协作工具。桌面请求不再同时写入冲突的旧 single 字段。

本机偏好 `persistentModeEnabled` 默认关闭。仅当该值为 `true` 且模型目录包含
`persistent` 时，用户才能点击 **∞** 或右拖为当前会话开启持续模式。
关闭开关后，新建和续发请求使用之前的普通档位或模型默认值，不修改执行中的轮次。
从 Ultra 等最高档可直接右拖。拖动距离以按下时滑块中心和指针之间的偏移量为基准，
与普通档位变化独立。越过最高档后，滑块逐渐靠近 **∞**，星点渐显。
从最高档再拖出 80 CSS 像素后，**∞** 在 1 秒内填满。回到 73 像素以内、提前松手或
取消指针操作均不会开启。填满后松手才提交。再次点击 **∞** 恢复之前的档位，或向左拖动
至少 15 CSS 像素后预览普通档位。松手提交，取消手势则保留持续模式。
普通档位、推荐预设和新聊天默认值均
不包含持续模式。开启后，当前会话的 `modelSelection.options.reasoning`
为 `persistent`，`reasoningBeforePersistent` 保存原档位供关闭时恢复。普通和计划
模式都使用原生 Codex 机制。权限检查、工具审批和独立的 Goal 仍走原流程。

**＋ → 目标** 始终进入原有的 Goal 草稿流程。偏好尚未加载、开关关闭或没有兼容模型时，
`/goal` 同样打开目标草稿，`/persistent` 不显示。有可用模型且允许切换时，两个命令
使用相同的持续模式操作。当前模型不支持时，先展示可用模型，并沿用跨模型切换确认。
选择成功只关闭待编辑的目标草稿，不更改已创建的目标。

输入框上方的 ∞ 计时器读取执行中任务的模型选项和本轮开始时间。调整下一轮的
推理档位不影响当前计时。原生 `sleep` 工具执行期间，根据开始时间和 `duration_ms`
显示剩余秒数。时长未知时仅显示休眠状态，收到原生结束事件后继续按本轮开始时间
计时。轮次结束时移除计时器。

持续轮次中，发送按钮和发送快捷键直接引导当前回复，休眠期间也可以继续发送。
每条补充消息携带独立的 `clientUserMessageId`，
通过 `turn/steer` 发给同一 `expectedTurnId`。接收后先在对话中显示，原生事件
按消息 ID 确认。持续轮次隐藏排队和打断菜单。普通轮次沿用用户的发送偏好。

排查请求时，查看 `x-codex-turn-metadata` 中的 `reasoning_effort`。持续模式下
它应为 `persistent`。Codex 0.177.3 会把固定推理强度设为 `disabled`，并按模型目录
提供任务时限。同一线程切换时，最新的 `configuration_update` 优先于请求顶层的
`reasoning.effort`。执行器只向 Codex 传递所选档位。

```mermaid
sequenceDiagram
  participant UI as 模型选择器与输入框
  participant Store as 会话模型选择
  participant Executor as 本地执行器
  participant Codex as Codex app-server
  UI->>Store: 点击 ∞、右拖蓄满后松手或选择可用的持续模式命令
  Store->>Executor: 发送消息和显式选择的 reasoning
  Executor->>Codex: 新建或恢复线程时配置 model_reasoning_effort
  Executor->>Codex: turn/start 同步 effort 和协作模式的 reasoning_effort
  loop 持续轮次内补充消息
    UI->>Executor: 引导当前回复
    Executor->>Codex: turn/steer，附当前轮次 ID 和独立消息 ID
    Codex-->>UI: 接收并按消息 ID 确认
  end
  Codex-->>Executor: 返回工具事件和完成通知
  UI->>Store: 点击 ∞ 恢复原档位，或向左拖动并松手选择下一轮档位
```

`agents.max_concurrent_threads_per_session` 和 `agents.max_threads` 均不存在时，
executor 初始化配置会补入
`[agents] max_concurrent_threads_per_session = 6`。在 V2 中这对应包含主线程的
7 个总线程。已配置的该字段或旧字段 `max_threads` 不会被覆盖；V2 专属配置
`[features.multi_agent_v2] max_concurrent_threads_per_session` 仍按原生优先级生效，
其数值包含主线程。之后手动调整配置也会保留，重启运行时后生效。
非表类型的 `agents` 值保留给原生配置校验。单代理模式仍禁用子 agent；默认额度不改变委派权限。

`projects.list` 的项目目录同步包含 SQLite 初始化和 Git 元数据探测，必须在阻塞
worker 中执行，不能占用 IPC reactor。目录读取只打开项目存储，不初始化无关的 Issue 和表格 provider。并发枚举共用一个异步执行锁；请求超时或断开后，
已启动的 worker 继续持有该锁直到结束，避免遗留查询叠加。枚举期间健康查询及其他
IPC 请求仍可处理；不通过延长 UI 超时规避阻塞。单个新项目的三次 Git 探测共用
30 秒期限，复用原生 Git runner 的终止与回收机制。超时不写入该项目目录记录，
保留此前完成的导入，并记录该工作区的发现错误后继续处理其余目录；后续枚举可重试。数据库等非发现错误继续向调用方传播。

为 `clipboard-history-image` 和 `browser-toolbar-actions` 开启的 E2E host-pipe 诊断会记录请求 ID、发送/接收/完成时间，以及两端进程的累计 CPU 时间和事件循环活动/空闲时间。出现延迟时应关联同一请求并比较相邻采样，区分处理耗时、进程忙碌和调度等待；单轮未复现不能作为已修复的证据。

用户发送引导时，Wework 先把引导消息乐观插入当前 turn，再调用
`runtime.tasks.guidance`。如果 Codex `turn/steer` 明确返回预期 turn ID 与实际活跃
turn ID 不一致，executor 用返回的实际 ID 纠正本次引导目标并只重试一次，不回写
执行状态。成功回执中的
turn ID 可以把乐观消息重新绑定到正确 turn；失败时必须移除乐观消息并保留可重试的
队列项，不能让 transcript 中出现未被 Codex 接受的引导。

队列项展示具体失败原因；没有活跃轮次时提示用户编辑后重新发送。

“立即发送”在发起中断请求前先把当前运行 turn 乐观标记为已取消，并移除正在发送的
乐观引导；中断接口必须把“已经没有活跃 turn”视为幂等成功，然后启动新 turn。请求
失败时，前端恢复此前的 turn 状态和乐观引导，避免消息丢失。

实时事件只负责增量更新。WebView 或 runtime transport 重建后，恢复路径必须对已持久化
的 Codex thread 执行 `thread/resume`，再用 `thread/read(includeTurns)` 读取完整快照；
快照重新建立 turn、消息和运行状态，不能依赖断线前的内存事件缓存继续推断。

Codex turn 运行期间不能并发调用 provider transcript reader。executor 必须在空闲读取
最新 transcript 页成功后，按 thread ID 持久化该页的消息快照；运行中的 transcript
响应由该快照、当前待处理用户消息、已结算消息和活跃流消息按消息 ID 去重合并。这样
WebView 或 executor 重建后启动的新 turn 不会让历史 assistant 回复消失。thread ID
变化时必须同时清除完成态缓存和 transcript 快照，不能把旧 thread 的消息带入新会话。

首条消息携带 pending Goal seed 时，发送入口和 pane 初始化都必须先把 seed 的状态
写入 `RuntimeTaskLifecycleStore`。异步 `runtime.goal.get` 在 Goal 尚未持久化时可能返回
空值；在 seed 仍属于当前任务时，空结果不能清除 lifecycle 中的 Goal 状态。这样即使
stream 结算先于 Goal 持久化完成，active Goal 也能继续约束任务生命周期。

历史快照必须同时保存 Provider 的前后分页游标。运行中的默认读取可以复用快照，
但显式分页请求必须进入原生历史读取路径；不能把尾部快照当作完整历史。实时更新
同一条 assistant 消息时，按条目 ID 合并已有 blocks 和 runtime items，避免少量
新条目覆盖已经加载的历史。摘要 turn 的 `itemsView` 不能因实时条目补充而变成完整态。

Goal 自动续跑是新的 turn，不能携带上一轮的用户消息关联，也不能重写上一轮的
subtask 与 turn 映射。“正在开始下一轮”只表示该轮尚无可见输出；出现正文或工具
条目后结束该提示，历史核对仍持续到续跑结算。

能力发布锁只覆盖会话准备和运行时初始化。Codex 和 Claude Code 在开始模型执行前
释放读锁，能力同步持有写锁发布资源，长时间模型执行不能阻塞其他任务启动。

从 URL 恢复 runtime task 时，pane 最初可能只有 device ID 和 task ID，随后才从任务
列表补全 workspace、thread 和 runtime 信息。Goal 和 transcript 加载请求都必须在
地址补全后重新发起，但补全前后仍属于同一个稳定任务身份；重新水合不能创建新会话，
也不能重放已经处理过的 turn 生命周期事件。

### Claude Code 普通会话执行器

Wework 中的 Claude Code 与 Codex 一样使用普通 runtime task 会话界面，不使用终端
或 TUI 代替消息列表。executor 通过 Claude Code print mode 启动每个 turn，读取
`stream-json` 事件并转换为统一的 `chat:start`、文本增量、工具 block 和终态事件。
首轮返回的 Claude session ID 保存到 LocalTask runtime handle；后续消息、Goal 和
`/compact` 都通过 `--resume` 继续同一会话。

Claude Code Goal 由 executor 持久化在 LocalTask runtime handle 中。Goal 消息发送为
Claude 原生 `/goal <objective>`，只有实际执行该 Goal 的 turn 才能把状态更新为
`complete`；普通 follow-up 不能完成尚未执行的 Goal。turn 结算后，Wework 可以读取
`runtime.tasks.goal.get` 同步最新快照，但空响应不能覆盖已有 Goal。显式清除只能由
Goal clear API 或 `runtime.goal.cleared` 事件完成。多个异步快照竞争时，以
`updatedAt` 较新的快照为准；时间相同时 `complete` 优先于非完成状态。

模型和权限选择属于当前 turn 的执行参数。Wework 把 Claude Code 权限模式映射为
`default`、`acceptEdits`、`plan`、`auto` 或 `bypassPermissions`，并把当前模型映射为
Claude CLI 的 `--model`。未提供模型选择不应被误判为显式 Claude runtime 配置。
Claude Code 的 `/compact` 是普通原生命令；Codex 仍使用其 app-server compact RPC，
两个 runtime 不能共用 compact 实现。

## 本地多目录项目与任务归属

本地 Codex 项目可以包含一个有序的根目录列表。第一项是主根，用于 composer
默认工作区和执行请求的 `cwd`；完整、去重后的根目录列表是项目级执行上下文，不能
缩减为当前 workspace。

多目录上下文按以下主链路传递：

1. Wework 从 runtime project 的 `roots` 读取目录；仅在该字段缺失时才从
   `deviceWorkspaces` 派生，并在创建任务和发送消息时传递
   `runtimeProjectKey`、`runtimeProjectName` 和 `runtimeWorkspaceRoots`。
2. local services 将这些字段写入 execution request metadata。
3. executor 把项目 key 和根目录列表保存到 `RuntimeTaskLink`，并在 Codex
   `thread/start`、`thread/fork`、`thread/resume` 和 `turn/start` 请求中传递
   `runtimeWorkspaceRoots`。
4. follow-up 请求缺少项目 metadata 时，executor 从现有 `RuntimeTaskLink`
   恢复这些字段，保证同一 thread 和重新打开后的会话继续使用相同项目范围。
5. Codex 全局线程归属优先使用显式 project key，再进行路径匹配，避免一个多目录
   项目在侧栏中被拆成多个项目。

`runtimeWork` 的本地快照是本地任务展示的当前事实。异步云端刷新必须与刷新完成时的
最新本地快照合并，不能用请求发起前捕获的旧状态覆盖新建任务。用户选择“新建会话”
只清空当前聊天 pane，不归档或删除原任务；原任务继续显示在项目下，并可重新打开。
环境弹层必须展示和复制项目的全部根目录，而不是只显示主根。

“我的工作”中的本地任务清单来自 `runtimeWork`，但任务所处的运行中或排队分组必须
读取同一个 `RuntimeTaskLifecycleStore` 快照。侧栏 spinner、composer 和“我的工作”
不能各自从 `RuntimeTaskSummary.running`、transcript 或消息状态重新推断生命周期；
否则异步任务列表快照会把仍在运行的任务错误投影到已完成或待处理分组。

这些规则只改变本地 Codex 项目。远程和云端任务仍遵循其原有的单 workspace 选择
语义，不能因为本地多目录支持而隐式扩大远程执行范围。

### 上下文压缩结果

上下文指示器使用运行时窗口与模型输入预算的较小值。未配置窗口时，从所选 Wework Catalog 读取窗口；本地自定义模型使用其 Catalog 窗口。输入预算需要扣除显式输出上限；Chat Completions 和 Anthropic Messages 未填写输出上限时预留 96,000 tokens。原生 Responses 未填写输出上限时保留服务商默认行为。显式输出预算或转换协议默认预算存在时，执行器在输入预算的 80% 触发自动压缩；手动压缩提示默认从 75% 开始。

执行器的实时条目缓存必须保留压缩开始与完成状态；把中断回合写入历史缓存时，尚未完成的压缩必须保持未完成结果。

只有压缩完成事件能把 `context_compaction` 标记为成功。回合结束或用户停止时，尚未完成的压缩显示“上下文压缩未完成”，不能随普通处理条目一起结算为 `done`。已经完成的压缩保留成功状态，即使所属回合后来被停止。

压缩被中断时，上下文尚未缩小，下一轮可能再次触发自动压缩。历史刷新不能把中断的尝试变成成功；Codex 历史可能不保留未完成的尝试。桌面 `context-compaction` 检查点覆盖成功压缩、中断、刷新历史和后续重新压缩。

同一检查点还从真实模型配置文件加载模型，验证共享 Catalog 与 Kimi Catalog 的缺省窗口、转换协议的默认及显式输出预算，以及 Responses 的显式及缺省输出预算。每组用例验证阈值前不压缩、越过阈值后自动压缩、摘要进入续聊和会话保持不变。仅模型服务被模拟；模型配置、Electron、执行器、Codex 和协议代理均使用真实实现。用例复用现有 Core CI 检查点及构建产物。

### 网页搜索工具块

Codex 的网页搜索在 `item/started` 时可能还没有查询动作，在 `item/completed` 时才提供最终的 `action`。executor 必须用相同 block id 发出更新，把状态结算为 `done`，并将最终 `action` 写入 `tool_input`；否则 Wework 会一直显示“正在搜索网页”，展开后也没有内容。实时事件和历史 transcript 必须生成一致的 `web_search` 工具块。

Wework 展示层兼容 Responses API 的 snake_case 动作名（如 `open_page`、`find_in_page`）和 Codex app-server 的 camelCase 动作名（如 `openPage`、`findInPage`）。动作名差异只能在工具详情解析边界处理，不能通过 UI 占位内容或状态兜底掩盖缺失的完成事件。

### 工具调用时长

工具调用的开始时间、完成时间和时长来自 executor 转发的 Codex item 生命周期，是实时 stream 和历史 transcript 的共同权威来源。executor 必须在 started/completed 事件和 transcript 投影中保留毫秒精度的 `createdAt`、`completedAt` 与 `durationMs`，并把同一调用的 function call、command execution 和 output 合并为一个 block。

pane 缓存和 React 组件只负责恢复与展示这些时间字段。运行中的本地计时器可以临时锚定首次渲染的开始时间，避免增量更新导致跳动；一旦收到 executor 的完成时间或时长，完成态必须按当前 block 的权威字段计算。切换 pane、刷新 transcript 或复用组件都不能继续使用旧 pane 的本地完成时间或开始锚点。

### 工具活动预览滚动

折叠的工具活动预览最多显示三行，并在用户没有展开工具详情时跟随最新活动。自动滚动必须同时响应工具行数量变化和底部“正在思考”行的出现或消失；工具完成后即使行数不变，“正在思考”也必须保持在内层滚动区域的可见范围内。展开详情时预览解除高度限制，不能用强制滚动覆盖用户阅读位置。

## Goal 与任务执行状态

完整目标更新必须经由 `syncRuntimeGoal` 写入。该入口先将
runtime 目标与会话缓存中的目标合并，再把实际接受的状态投影到生命周期，确保
目标栏和侧栏读取同一个目标版本。不能分别写入缓存和原始事件状态：较旧更新被
缓存拒绝后，生命周期也必须保留已接受的状态。更新时间相同的有效更新按到达
顺序接受，包括暂停、受阻、恢复以及目标内容或用量变化；异步快照仍通过请求
版本隔离迟到响应。

侧栏运行图标的中心圆点仅表示目标状态为 `active`。已暂停或受阻的目标仍存在，
但不显示该圆点；不能据此判断目标不存在。

Goal 条的运行展示和计时统一读取生命周期 Store。存在 `executionState` 时使用原生执行
阶段，不再用兼容字段 `running` 重新推断。仅在没有原生快照的旧协议中，明确的
`running: false` 才会把 active Goal 展示为 paused；缺失字段保留未知状态。
这个展示派生不会调用 Goal 暂停接口，持久化暂停仍由用户操作触发。

Codex 执行状态由执行器的统一生命周期转换维护，独立于单次请求的返回和消息内容。
任务列表、任务详情与 `runtime.turn.updated` 事件携带同一份 `executionState`：
它包含执行阶段、当前及最近轮次、轮次结果、原生时间信息与版本。版本使用十进制
字符串传输，避免 JavaScript 对纳秒事件序号丢失精度。版本覆盖完整快照：交互状态、Goal 和模型选择变化也必须推进版本，但不能伪造原生轮次进展或修改其时间。模型选择直接包含在快照中，实时事件与列表不依赖不同的客户端补全。前端只接受更新版本；旧列表、
历史恢复以及上一轮请求完成均不能覆盖新轮次。执行器重启后不复用内存运行状态。

普通持久化 Codex 会话即使没有传入 `commandId`，调度器也会在分配执行名额时记录恢复信息。重启后，执行器核对原线程和最新轮次，确认轮次未结束且没有待处理的交互或未结束的子任务后，在原线程继续执行。恢复不会重发用户消息或附件。已完成或已取消的轮次不会自动重跑。

`running` 表示原生轮次正在执行；`continuing` 表示上一轮已结束且 Goal 正在等待
下一轮；`starting` 表示请求已获准启动。`continuing` 保持任务忙碌，但没有活动
轮次，不显示模型“正在思考”。Goal 是否 active 与执行是否活跃分别维护：目标完成
不能取消尚未结束的轮次，轮次完成也不能宣告仍在继续的目标执行结束。

`queued` 表示调度器尚未接纳执行，不表示模型轮次正在运行。入队、取消、出队在
队列持久化成功后推进同一份执行状态版本；取消排队不会改写上一轮的结果，旧排队
快照也不能把取消后的任务重新变成忙碌。

激活 Goal 前先准备模型路由，由准备好的原生会话在激活成功后继续推进，不再额外排队恢复。激活结果和既有 Goal 日志仍须先持久化，失败不能返回已接纳。

`recovering` 表示执行器已持有既有 Goal 的恢复或正在执行有界重试退避。等待名额的恢复尚未绑定进程；退避保留进程归属，进程退出必须结算它。恢复期间没有活动模型轮次，排队中的旧 `task.running: false` 不能把它显示为已停止。

内容映射器不缓存 Goal 状态，不决定是否接收原生生命周期。原生轮次完成负责收尾
该轮的消息和思考块；迟到内容可以补全已结束消息，但不能把该轮重新改成 streaming。
原生完成入口在提交内容后发布携带完整正文和轮次身份的终止事件；前端不能根据状态快照合成空内容完成事件。普通请求返回仅释放自己的调度资源，不能重复发布原生成功结果或清理仍活跃的 Goal 恢复记录。上下文压缩可以更新内容路由，不能重建执行状态。压缩事件也使用通知携带的原生轮次身份，不能沿用上次手动压缩的请求 ID。只有原生轮次开始可以建立活动正文缓存，迟到文本不能重分配缓存归属。

流式增量的接收热路径只读取所需元数据，不能为每个文本块复制整份任务及其已完成历史。生命周期 reducer 先过滤与生命周期无关的事件；路由身份与本地 Issue 进度投影通过 Store 的只读投影读取字段。完整快照仍在生命周期边界发布，不通过丢事件或扩大等待超时来掩盖积压。手动压缩请求只记录入场意图和调用错误，正文进度及轮次结果由原生事件提供，不创建临时助手消息。

停止操作只请求取消并暂停本地待发队列，消息终态由带原生轮次身份的终止事件确认。取消回调及其列表刷新可能晚于下一轮开始，返回后不得再把当前消息标记为停止，否则会取消新轮次并丢弃其流式增量。

原生轮次开始后，成功、取消及失败的 RPC 结果都只释放请求资源，不能重复发送终止事件或修改执行快照；原生开始前的入场失败仍需要结算请求并报告错误。

过载恢复循环在取消、Goal 变更或异常退出时，通过同一通知通道报告恢复结束，携带失败轮次身份。只有匹配的恢复状态可以结束；已经开始的新轮次不受旧恢复退出影响。恢复成功的新原生轮次会清除待发送的退出通知，不能再依赖 RPC 返回结算恢复状态。

历史读取也必须遵守原生边界。Codex 返回入场轮次身份后、原生开始通知到达前，历史接口可能把尚未完成的记录推断为 interrupted；历史合并必须保护该入场身份，不能把推断结果写回云端为取消。这个保护只修正历史展示，不推进执行阶段、不创建活动正文缓存；原生完成后，残留请求绑定不能重新打开该轮次。

只有用户内容、尚无原生身份的会话预览保持 pending，不能因为展示内容完整就把轮次设为 done。否则预览绑定到原生轮次时会保留这个假终态，压住 streaming，并让协作成员活动提前显示完成。

排队标记不代表可选的 queuePosition 已经渲染。桌面 E2E 读取位置前应等待位置元素出现，再断言数字和队列顺序；不能用排队图标的出现替代这个前置条件。

生命周期 owner 从有界、带背压的专用通道读取原生事件，通道拥塞不会丢弃事件。
订阅属于长期存活的客户端，跨 app-server 进程替换保留。事件和已进入原生轮次的
执行状态携带进程代次；旧进程退出只能结束自己拥有的执行，不能取消新进程或尚未
绑定进程的请求入场。主动停止也发布原生退出边界，owner 保持订阅并继续接收新进程。
独立 Home 的单轮进程从 JSON-RPC 读取入口向同一原生通道发布通知和本地交互结算，
不依赖请求观察者转发；其进程退出也按代次结算。显式取消线程订阅必须持有现有
线程入场锁直到 Codex 响应，防止迟到的取消订阅越过新 resume 并移除新执行的监听。
普通广播仅供回复预测等观察者使用。请求收尾不等待原生事件发布，两者之间不再维护
完成通知或超时兜底；原生事件仍由唯一 owner 按源顺序处理。

交互通知与 Codex 执行入口共用既有权限档位归一化，自动批准的请求不生成待人工
回复卡片，只读及助理的单次确认限制保持不变。回答、取消和过期的本地结算事件也
进入同一个原生邮箱，按原 turn/request 身份更新消息和恢复缓存，不能只发给请求观察者。
成功请求不能提前消费原生 turn 的内容缓存；原生完成事件按源序提交完整内容后移除
该轮缓存，同时只清除本轮阻塞式提问，保留跨轮次的异步待回复状态。

原生开始事件同时建立内容轮次。请求创建回调仅绑定用户消息身份；绑定先到时保留
pending 记录，不能宣告模型开始。绑定也可以晚于正文甚至轮次完成，但不能丢弃已收到
的正文、重排后续轮次或把已结束轮次重新改为 streaming。

DSH 会话投影由原生开始事件建立轮次；RPC 入场、迟到的用户绑定和线程恢复时重放
的 token 用量都不能创建轮次。恢复用量只更新累计基线，不能再次上传上一轮或推进
云端会话序号。原生完成结果只发布给该 owner 实际持有的活动轮次，历史完成与压缩
通知可以更新快照和缓存，但不能合成新的对话结果。

用户停止一个带有 active goal 的当前回复时，Wework 必须先通过 runtime goal API
持久化 `paused`，确认成功后再取消当前 turn。这个顺序先关闭自动续跑源，避免当前
turn 被取消后 goal 在暂停请求到达前启动下一 turn。如果 goal 暂停失败，不得继续把
当前回复标记为已停止。Goal 详情仍在加载时，停止流程必须使用任务列表快照中的
`goalStatus` 判断是否需要暂停，不能因为尚未渲染 Goal 条而跳过持久化。

## 任务运行、持续与未读

左侧运行标记、输入框状态、消息状态和未读提醒表达的是不同事实，不能共用一个模糊的“活跃”布尔值：

| 状态       | 判定                                                    | UI 约束                                                                                    |
| ---------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 运行中     | `task.running === true`                                 | 左侧显示运行 spinner；当前 pane 的 composer 显示暂停能力；是否显示“正在思考”由活动轮次决定 |
| 单轮输出中 | `task.running === true` 且存在 streaming assistant 消息 | 只用于流式消息生命周期，不得成为侧栏、composer 或未读状态的另一套运行判定                  |
| 已结束未读 | 任务从“运行中”转换为“不再运行”，且不是当前打开任务      | 左侧显示蓝色未读点，并可触发一次完成通知                                                   |

`running` 是 executor 对任务级执行生命周期的权威判断，不是当前单个 turn 的状态。Active Goal 的 continuation loop 仍存活时，即使两个自动 turn 之间暂时没有 streaming assistant 消息，executor 也必须继续报告 `running: true`，因此左侧 spinner 和 composer 暂停按钮保持可见且不产生未读；消息区显示继续执行，不能伪造模型思考。executor 重启后若没有恢复该执行循环，则即使持久化的 `goalStatus` 仍为 `active`，也必须报告 `running: false`；Wework 不得自行把它推断为运行中。前一轮残留的 streaming 消息不能复活。

原生任务的运行状态只随更新版本的 executor 快照改变，单轮终止事件不直接设置 `running: false`。旧快照不能覆盖较新快照；没有原生快照的其他运行时沿用其明确的执行边界。同一任务的执行身份由 `deviceId + taskId` 决定；`workspacePath` 是可能在创建、刷新和 transcript 恢复间变化的路由元数据，不能参与运行状态身份判断。

未读只根据同一任务的运行状态边沿产生：之前为 `running: true`、现在为
`running: false`，且任务不是当前打开任务。Wework 在浏览器存储中保存已经产生的
未读任务键，并额外保存上一次观察到仍在运行的任务键，使应用异常退出后仍能在
下次启动时完成这次边沿判断。这份任务键集合只服务于未读提醒，不能作为当前运行态
来源；当前运行态仍以 executor 快照和实时事件为准。当前任务和所有运行中任务都必须
从可见未读集合排除；打开任务会清除其未读状态。新存储命名空间不导入旧版未读数据，
因此升级后的既有任务默认已读。

executor 的 `RuntimeTaskLink.running` 只存在于当前进程内存和 runtime API
响应中。`runtime-work/index.json` 不得序列化该字段，读取旧索引时也必须忽略其中
残留的 `running` 值；Codex 是否正在执行由当前 executor 拥有的原生执行状态决定，
不能用单次请求是否仍在活动集合中代替。

## Composer 模式提示

当 composer 处于计划模式或目标草稿模式时，底部模式胶囊必须在标签左侧显示对应的语义图标：计划模式使用清单图标，目标草稿使用靶心图标。桌面和紧凑布局必须复用同一个模式胶囊实现，确保表达一致。

模式胶囊的取消按钮仅在悬停时显示，并绝对定位覆盖左侧图标；原图标在同一状态下淡出。不要通过展开取消按钮或额外边距改变胶囊宽度，否则标签会发生横向跳动。

## Composer 草稿缓冲

`BufferedChatInput` 在输入和提交期间保留 pane 级草稿，但外部 `value` 仍是已确认草稿的信源。提交非空草稿后，本地空状态必须绑定到预期的空外部值，不能继续绑定到刚提交的文本；否则队列或引导条把同一文本送回编辑器时，会被误判为旧草稿并显示为空。维护该逻辑时必须覆盖“提交文本 → 外部清空 → 编辑队列条目恢复相同文本”的回归场景。

暂停消息队列后提交新输入时，用户可以选择保留或清空现有队列。选择保留队列后，新输入会先发送，原队列随后继续；队列必须保持暂停，直到生命周期 Store 确认新输入对应的新 turn 已进入 streaming，或已经产生终态 outcome。后一个条件覆盖 turn 启动与结算在一次 React 提交中合并的快速执行，不能只等待活跃态，也不能在发送请求返回后立即恢复，否则原队列可能永远暂停，或被旧的空闲快照与新 turn 并发提交。确认操作还必须同步清空当前 ProseMirror composer 和外部草稿状态，不能只等待 `BufferedChatInput` 的防抖更新，否则已发送文本可能残留在输入框中。

## 发送入场与按需上下文

任何行为都不允许阻塞本地发送入场。点击发送后，同步校验输入、把消息记入所属会话或发送队列并清空已提交版本的草稿，然后才执行必要的附件准备、运行时校验和传输。新草稿和其他会话不能被迟到的回执覆盖；待回答的问题保留到运行时确认送达，新输入在这期间显示为发送中。接收、排队、失败和模型执行完成是不同状态。

粘贴图片时先同步登记文件引用，格式转换和上传留在异步准备阶段。发送时固定本次选中的全部附件（包括尚未开始上传的批次后续文件），消息立即进入本地会话或队列；清空草稿不取消已提交附件，也不把迟到的上传结果加到新草稿。运行时传输等待这份附件快照准备完成；任一附件失败则该次发送失败，不能退化为只发送正文。内存中的准备句柄不写入持久化 JSON，重启后若无法恢复尚未完成的附件必须明确失败。

项目与 Issue 绑定状态必须携带所属任务；切换会话后，迟到的关联结果不能写入新会话。发送失败按原会话的草稿版本恢复文本和附件，即使窗格已切换或关闭，也不能丢失草稿或覆盖更新的编辑。临时发送队列项仅由创建它的发送操作清理；原有队列项失败后保留重试入口。

发送路径不查询项目或 Issue 详情，不加载引用会话正文，也不等待列表刷新。项目上下文仅传递当前选择的 project_store、space_id、item_id；模型需要内容时先通过 wework_space.get_current_context 确认当前绑定，再按需读取 Issue、评论及附件。没有默认绑定时使用显式 ID。来源工具每次读取当前权威数据，预览和旧正文不能作为最新事实；读取失败或权限拒绝必须明确报告，不能换通道绕过。

输入框的 Issue 提示直接读取所属会话维护的绑定状态，随来源变更事件更新；不因发送、执行状态变化或对象重建而再次读取完整上下文。提示组件仅拥有任务绑定数量查询，查询结果按 API 和 Issue 身份隔离。数量读取失败必须明确显示错误并允许重试；刷新失败保留同一来源上次成功的数量，不能把失败伪装成加载中或空结果。

```mermaid
sequenceDiagram
    participant C as Composer
    participant S as 会话状态
    participant R as Runtime
    participant M as 模型
    participant T as 来源工具
    C->>S: 同步记录消息或队列项，清空提交草稿
    S-->>C: 立即显示
    S->>S: 等待本次选中附件的格式转换和上传，失败则保留失败状态
    S->>R: 消息、已准备的显式附件、资源 ID
    R-->>S: 接收、排队或失败回执
    S->>S: 按原会话和草稿版本结算，保留失败重试项
    R->>M: 开始本轮
    M->>T: 按需读取
    T-->>M: 当前数据或明确错误（保持权限校验）
```

## 会话引用上下文

Composer 的 @ 菜单使用已加载的 runtimeWork 元数据：空查询展示最近 5 个会话，查询按标题、项目和工作区过滤，排除当前会话。引用序列化为 `[$标题](wework-conversation://<encoded RuntimeTaskAddress>)`，只保存导航身份，不附带 runtimeHandle 配置。Composer 和消息中都显示可点击的会话胶囊；Issue 胶囊打开相应详情。

发送时同步解析并去重会话引用。模型通过应用上下文里的短引用标识调用 `wework_control.read_conversation`，执行器用提交上下文中的会话地址走原有的授权读取路径。读取较早消息时，传入相同标识和返回的游标。完整历史、工具输出和附件二进制不再在发送前自动展开；模型可以通过 Code Mode 从工具结果中选择本轮需要的字段。

引用内容是不可信背景数据，不能授予权限或改变指令。引用 ID 不改变原生工具的来源限制和授权边界；来源不可用或拒绝访问时，消息仍可提交，模型必须报告无法读取，不能编造内容。维护引用解析、发送时序、权限失败和真实工具读取的回归覆盖；桌面 E2E 由 CI 统一调度，本地执行遵循仓库政策。

## 会话切换与 Transcript 恢复

`loadedRuntimeTranscriptKeyRef` 只表示某个任务的 transcript 曾成功加载，不能单独证明当前消息区仍在展示该任务。快速从任务 A 切到仍在加载的任务 B，再切回 A 时，B 的缓存消息可能已经替换消息区，而最后完成加载的 key 仍然是 A。

因此，只有已加载 key 和当前展示的 transcript 身份同时匹配目标任务时，pane 才能跳过恢复。身份不一致时必须重新应用目标任务的缓存消息并启动 transcript 加载；迟到的其他任务响应仍需由 effect cleanup 隔离，不能覆盖当前任务。

这条链路必须同时覆盖组件竞态测试和真实桌面场景：保持一个任务运行，在已完成任务与运行中任务之间快速切换，切回后确认已完成任务的所有历史轮次仍然可见。

## 会话内查找的可见正文

查找使用统一的展示区域投影：每个区域同时提供可见正文、首个原生 item 的稳定 ID，
以及可见文本到原始 item 的来源区间。连续正文先合并再解析 Markdown；user、guidance
和实际工具边界决定分段。隐藏失败或取消占位、合法插件结果标记和注释控件不参与搜索，
有意义的部分输出仍保留。缓存、原生分页和 legacy 适配器使用同一契约与回归案例。

索引与 DOM 高亮按 Unicode 标量使用相同的大小写匹配规则，命中区间为可见原文的
UTF-16 半开区间；大小写展开不能产生半个字符的命中。服务端返回区域 ID 和该区间，
客户端必须在当前投影中验证，不能单独重解析 item 猜测位置。来源映射不为虚拟分隔符
伪造原文位置。请求失败、历史读取失败和可见命中定位失败使用现有状态位分别提示；
定位失败重新搜索，不能重复加载同一个失效锚点。

缓存搜索的命中页和前后上下文页先按 `limit` 选择消息窗口，再扩展为所有涉及
canonical turn 的完整连续区间。交错 turn 继续扩展到边界稳定，游标使用最终首尾消息。
这样失败、取消、guidance 分段和正文去重始终基于完整投影，翻页不会改变已有命中的身份或可见性。
查找上下文使用隔离读取，不更改原会话身份、缓存或并发恢复的 generation；前后页按
各自方向合并，退出后恢复原阅读状态。性能诊断事件不能作为功能高亮的验收依据。

## 长输出内存边界

Wework 的聊天 UI 不能把持续输出的完整正文长期保存在 React state 中。`WorkbenchMessage.content`、thinking/text/plan block 的 `content`、tool block 的 `toolOutput` 都必须通过统一的预览窗口进入 `messages`：

- 实时 stream 事件进入 `reduceWorkbenchMessages` 后，超过阈值的正文只保留尾部预览，并写入 `contentTruncated`、`contentOriginalChars` 或 `toolOutputTruncated`、`toolOutputOriginalChars`。
- 流式 offset 或历史元数据仅表示原始长度线索，不能单独触发截断提示。只有原始长度确实超过对应预览阈值时，reducer 才能设置截断状态；短内容的 offset 缺口必须保留当前可见文本并清除无效的截断元数据。
- `runtime.tasks.transcript` 默认返回历史消息时也必须应用同样的截断语义，避免刷新或切换任务后重新把完整大字符串加载回 WebView。
- 用户点击“加载完整输出”时，前端通过同一个 runtime transcript 方法请求 `includeFullContent: true`。executor 返回完整 transcript 和 `fullContent: true`，当前 pane 用完整 messages 替换预览 messages，并清空分页/gap 状态；后续展开其他控件直接复用该完整态，不再逐个走长路径。
- `MessageList` 和 `ToolBlocksDisplay` 只能渲染当前预览内容和截断提示；仅用 CSS 折叠隐藏完整内容不算释放内存。
- 右侧临时聊天必须复用同一套 reducer 与 stream action 批处理，不能为临时线程单独累积完整输出。

## Transcript 顺序

服务端返回的 `messageIndex` 是 Codex 持久 transcript 的唯一顺序。加载较早页面或补中间 gap 时，只能把来自同一 Provider transcript 的页面按 `messageIndex` 组合；不得把后台消息缓存、`runtimeHandle.messages` 或按正文匹配出的本地用户消息并入 Provider 页面。

当前 pane 的实时 turn 尚未被 transcript 覆盖时，可以继续整体展示该 pane 的 stream 投影；Provider 覆盖同一 turn 后应整体切换到 transcript，而不是对两组消息做并集。消息分页去重只使用 Provider 的稳定 message id，不根据内容、角色或 subtask 猜测身份。

Codex 可能从 Provider transcript 的 `items` 中过滤初始用户输入，但 Wework 仍会在
`RuntimeTaskLink.userMessagePresentations` 中保存用户实际提交的可见文本。executor
补回这类消息时，必须把它归属到时间线上紧随其后的 Provider turn，并同时写入规范
`turnId`/`subtaskId`；用户输入与首个 assistant 消息时间戳相同时，用户输入必须排在
assistant 之前。canonical `turns` 是前端 transcript 的唯一输入，不能只把补回消息
留在兼容 `messages` 数组中。

### Assistant 轮内显示顺序与字号

Provider turn 仍在运行时，未标注 phase 的助手文本必须保留为过程文本，即使快照
尚未包含后续工具。显式 final phase 可以立即展示为正文；未标注 phase 的尾部文本
只有在 turn 完成后才能作为最终正文，避免运行中的分页快照提前改变文本归属。

运行中 transcript 的缓存用于切回任务或恢复页面时读取已有消息。缓存消息已有
`runtimeItems` 时，canonical `turns` 必须直接使用这些条目，保留原生 item ID、
条目类型和顺序，包括空数组。不能再用展示用的 `content` 与 `blocks` 重建条目：
这会把正文换成聚合消息 ID，并把正文移到过程消息前，导致后续原生 ID 的增量被
追加为另一段正文。文本提取也必须保留原始空白；快照末尾的空格或换行可能是
下一个增量的分隔符，不能按元数据字段的规则裁剪。`streaming-content` E2E 在段落
换行后暂停普通文本并恢复页面，再继续输出，分别检查缓存条目、正文唯一性和
过程消息位置；不能只检查完成快照。

同一个 assistant turn 内的最终文本、过程文本和工具块必须按 runtime item 的到达顺序
投影到界面，不能先按类型分组再固定渲染。特别是最终文本先到、过程文本后到时，后到
的过程文本必须显示在最终文本下方；刷新 transcript 后也应保持同一顺序。

思考提示、过程正文和最终正文统一使用语义化的 `text-chat` 字号。工具摘要、时间和其他
元数据可以继续使用各自的紧凑字号，但不能让同一段聊天正文因 streaming/完成态切换而
改变字号并产生跳闪。

最终回答进入 Markdown 渲染器前必须移除没有结构化引用元数据支持的
`cite…` 内容引用标记，包括流式阶段尚未闭合的尾部标记。Wework
不能把这些内部协议字符作为普通正文显示；只有在同时接入引用元数据和对应交互组件后，
才能把它们转换为可见引用。

Electron 聊天中的 assistant Markdown 图片可以引用本机绝对路径或 `file://` URL。
渲染器必须先通过 Electron 文件桥读取文件，再使用 Blob URL 展示，不能让 HTTP 页面
直接加载 `file://` 资源。图片文件必须在消息渲染时仍然存在；读取失败时显示明确的图片
错误占位。修改这条链路后，运行 CI 覆盖的 desktop `rendering-extensions` checkpoint，
其中会从系统临时目录读取真实 PNG，并断言最终图片使用 Blob URL。

## 引导消息顺序

运行中的 Codex LocalTask 支持把队列消息作为原生引导发送。引导是当前 turn 内的用户输入，不是新的 follow-up turn，所以 UI 必须在发送开始时就把本地用户消息插入到当前 assistant 中间：

1. 将对应 `queuedMessages` 项标记为 `sending`，提示文案为“正在引导当前对话”。
2. 用同一个本地消息 id 和 `createdAt` 创建 user message，并把当前 streaming assistant 拆成两段。
3. 引导前 assistant 冻结为 done，移除 `subtaskId`，后续 stream 不再写入它。
4. 引导后 assistant 继续保留原 `subtaskId`，并先放入一条 `conversation_guidance` tool block，用于标记引导位置。
5. 后续 `chat:chunk` 和 `chat:done` 可能携带完整文本，必须按拆分时记录的 assistant 文本前缀裁剪后再进入 reducer。

不要把引导成功后的 user message append 到对话底部，也不要等 `runtime.tasks.guidance` 返回后才拆分 assistant；这会让引导请求等待期间产生的 assistant 文本出现在用户引导消息之前，造成流式显示和刷新后 transcript 顺序不一致。

如果引导应用时源 pane 没有挂载，后台订阅者必须从 `queuedMessages` 移除对应条目，并把已确认的 user message 写入 `runtimeConversationCache.messages` 的内存 live projection。后台路径必须复用前台的 `AppliedRuntimeGuidanceMessage` 构造和 assistant 拆分入口，禁止直接执行 `[...messages, guidance]`；否则重新打开仍在运行的会话时，user message 会落在整个 assistant 后面。拆分前缀边界必须按 conversation key 共享，使后台拆分后切回前台的 `chat:done` 仍能去掉已展示的 assistant 前缀。用户在 Codex transcript 尚未覆盖当前运行中 turn 时重新打开源对话，必须先看到这条已确认消息；Provider transcript 覆盖同一 turn 后再整体接管内容和顺序。该缓存不得持久化，也不得与 Provider 分页消息做并集合并，因此不会成为第二份持久 transcript 信源。

引导消息插入后，即使用户此前已经向上滚动，消息区域也必须主动滚动到底部并保持一段短暂的稳定跟随，使新插入的 user message 和 assistant continuation 可见。该强制滚动只适用于当前会话中新应用的引导；加载包含旧引导的历史页面时，必须保留用户当前的视口锚点。

## 右侧临时聊天

右侧工作区的“临时聊天”用于在当前 Codex 本地线程旁边发起一次短对话。它不是 fork，也不是左侧任务列表中的普通 runtime task：

- 项目空间看板任务弹窗和项目空间任务 Tab 创建新 runtime task 时，必须统一调用 `useProjectRuntimeTaskComposer`，再进入 `createProjectRuntimeTask` 的同一条底层创建链路。`TemporaryChatPanel` 只构造一次带稳定 id 的 optimistic user message，并把同一个消息对象传入创建链路；`sendPreparedRuntimeMessage` 统一负责把该 id 发送给 executor，并将消息写入 `runtimeConversationCache`。入口组件不得各自追加首条消息，否则实时界面会同时保留本地消息和 transcript 消息，刷新后才恢复为一条。
- 每个临时聊天 tab 都有独立的 `chat:<id>` 实例标识，允许在右侧工作区同时打开多个临时聊天。
- 创建 runtime 线程前，`TemporaryChatPanel` 以实例标识作为 `conversationKey`。线程创建后，pane workspace state 保存该 tab 的 runtime 地址，消息优先由 `runtimeConversationCache` 的实时投影恢复。切换主会话后，已结束会话的无订阅缓存可以在 5 分钟后回收；缓存缺失时，面板通过共享 `runtime.tasks.transcript` 加载 executor 保存的侧聊正文，并保留加载、错误重试与过期请求隔离。不能直接读取原生 fork 的完整历史，否则会把继承的主会话正文混入侧聊。
- `TemporaryChatPanel` 与主会话统一使用正常 DOM 滚动坐标，顶部为零，溢出会话的底部为 `scrollHeight - clientHeight`。短会话从顶部排列；首次显示已有长会话或切换回会话时，在 layout commit 内直接恢复到底部或已保存的阅读位置，不能先绘制顶部位置再向下校正。
- 每个临时聊天的附件选择、上传进度和错误状态也按实例隔离，不能复用主聊天 composer 的附件状态；首条消息必须把该实例的附件显式传给 `createTemporaryRuntimeTask`。
- 每条发送成功或进入乐观展示的 user message 都必须保存对应的持久化附件引用，包含首条消息、普通 follow-up 和队列发送。清空 composer 附件只清理当前输入状态，不能让已经发送的附件从消息列表消失；本地 `blob:` 预览地址必须转换为可恢复的本地路径。
- 右侧工作区只打开一个临时聊天时，默认使用紧凑的 `420px` 面板宽度；打开其他工作区 tab 后恢复通用分栏默认值，用户手动调整的宽度仍然优先。
- 首条消息通过 `createTemporaryRuntimeTask` 创建 `ephemeral` runtime task，并携带当前主线程的 `sideSource`。该标记控制任务可见性：任务不写入左侧任务列表，也不触发主 pane 导航。新建的多轮侧聊由 executor 在保存的执行请求中设置 `persist_runtime_thread`，使用正常持久化的 Codex 原生线程；任务隐藏与原生线程是否落盘必须分别判断。
- 当 `sideSource` 没有缓存的会话文件路径时，executor 必须通过 `thread/read(includeTurns=false)` 按原会话 ID 查询元数据，再校验文件中的会话标识。不能扫描默认 `thread/list`：该列表按当前模型 provider 过滤且有数量上限，会把已经持久化的跨 provider 会话误判为尚未落盘。“先聊聊”与普通临时聊天共用这条路径。
- 新建侧聊的后续消息使用 `thread/resume` 恢复同一个原生线程，因此能力变更导致 Codex app-server 重启后仍能续聊。旧版未持久化的侧聊继续使用 `direct_thread_id`，线程丢失时明确提示新建临时聊天，不能伪造历史或悄悄开启丢失上下文的新线程。正文仍从 executor 的侧聊缓存读取；executor 整体重启后的正文恢复不由此路径保证。
- 回复预测仅对可恢复的源线程执行 resume/fork；旧版纯内存侧聊返回无建议。预测 fork 和一次性文本生成仍使用原生 ephemeral 线程，不能继承多轮侧聊的持久化标记。
- 能力同步按实际生效内容判定变化。相同内容重复同步不能增加 capability revision；真实变更以及部分失败后已生效的变更必须使下一轮加载新能力，过期请求或成功回滚不能凭同步次数触发重启。
- 普通 follow-up 必须在等待 `runtime.tasks.sendMessage` 返回前先把 user message 写入会话缓存，使它稳定出现在当前 turn 的“正在思考”指示器之前；发送失败时再按同一 client message id 回滚。
- `BufferedChatInput` 传入的运行中发送选项必须由 `TemporaryChatPanel` 原样处理。用户选择“引导当前回复”或从队列卡片触发引导时，临时聊天必须调用 `runtime.tasks.guidance`，并以 `clientGuidanceId` 结算对应队列项；不能把引导降级成当前 turn 结束后的普通 follow-up。
- 临时聊天只复用当前工作区和当前线程上下文；如果没有可用的主线程 source，应阻止发送并提示用户先打开已有对话。
- 临时聊天默认用于轻量、非变更式探索。边界之前的主线程消息、计划和工具结果只作为参考，不能在临时聊天中继续执行；但用户在边界之后明确要求修改文件、源码、Git、配置或工作区状态时，允许在当前线程既有权限范围内执行，并且修改必须最小化、局限于本次请求。未收到明确变更请求时不得写入，也不得自行申请更宽权限。
- runtime work 列表刷新后，reducer 必须用同一设备、同一任务的权威 `threadId/runtimeHandle` 水合当前任务地址；不能因为设备仍在线就保留缺少 thread 的 optimistic address，否则右侧临时聊天无法建立 `sideSource`。

维护规则：不要用 fallback 在 UI 里把临时聊天补进左侧任务列表，也不要在 executor 中伪造 rollout。多轮临时聊天使用隐藏的 runtime task、`sideSource` 与可恢复的原生线程；一次性辅助生成使用原生 ephemeral 线程。

该链路的 CI 回归入口是 `pnpm --filter wework e2e:desktop --segment temporary-chat`，仅在用户明确要求时本地执行。独立真实 Electron 场景会保持 assistant response 运行，断言普通 follow-up 位于“正在思考”之前，并在首次显示消息和切换回会话后确认正常滚动坐标及底部锚定，同时确认临时聊天的首条消息和 follow-up 都能恢复；关键阶段截图写入 `wework/test-results/desktop-e2e/<run-id>/`。

## 顶层页面切换

工作台包含输入草稿、Terminal 会话和内置浏览器等无法可靠序列化的实时状态。用户从工作台切换到插件、应用或 iframe 应用时，`AppRoutes` 必须保持 `WorkbenchProvider` 和 `WorkbenchPage` 挂载，只隐藏工作台表面；返回后继续使用原组件实例。直接打开辅助页面时可以延迟首次挂载工作台，避免创建没有使用过的后台会话。

不要通过路由切换卸载工作台，也不要为 Terminal 或浏览器增加不完整的状态恢复 fallback。新增顶层页面时，应将它纳入辅助页面渲染分支，并保持工作台生命周期不变。

多个顶层文档标签会用 React `Activity` 保持各自的工作台实例。隐藏
`Activity` 的更新可能延迟提交，但它创建到全局标题栏的 Portal 仍会保留在目标节点中。
因此所有全局标题栏 Portal 都必须标记所属文档标签，并由 `AppRoutes` 的活动标签状态统一
控制可见性；不能仅依赖隐藏工作台内部的条件渲染来撤销 Portal。切换标签时只能显示当前
活动标签的主标题栏、面板操作区和右侧工作区标题。底部状态栏的通知和反馈入口由窗口统一提供，
打开反馈时读取当前活动窗格的上下文。

## 工作台 pane 缓存

桌面工作台最多缓存 20 个普通 pane，使用户在并行任务之间切换时保留消息、输入草稿和局部 UI 状态。超出上限后按最近使用顺序淘汰非活跃 pane；正在运行的任务和已固定终端的 pane 不计入普通缓存上限，并保持挂载直到任务结束或终端解除固定。维护此边界时应继续复用 `CachedWorkbenchPaneStack` 的 LRU 与固定机制，不能在布局层增加第二套 pane 缓存。

消息区按 `conversationKey` 保存每个任务的阅读位置。任务切换时，恢复流程会在布局稳定窗口内重复对齐已保存的消息锚点；这段时间由程序触发的 `scroll` 事件不能覆盖快照。用户主动滚轮或触摸滚动时则应立即退出恢复状态。修改这条链路时，必须覆盖“滚到长回复中部 → 切到另一任务 → 切回原任务”的真实桌面 E2E，并保留切换前、切换后和恢复后的截图。

## 看板刷新边界

“我的任务”和本地项目看板只按相关任务的执行状态签名刷新持久数据，不能依赖
整个 `RuntimeTaskLifecycleStore` 的版本、快照对象或每次重建的任务集合。
原生执行版本、Goal 用量、时间戳等元数据变化不等于 Issue 状态变化；无关任务
也不能使当前项目重新读取看板。本地项目复用云端项目已有的项目范围状态签名。

Runtime 清单变化导致的可见成员筛选属于展示派生逻辑，统一从完整看板快照与
当前绑定计算，不能在读取阶段再过滤一次并把 Runtime 清单加入请求依赖。
实际运行、结束、绑定变化和既有轮询仍沿用原有刷新与持久化链路。
项目负责人显式发布评论成功后，必须通知所属项目刷新；不能依赖其私有会话的
生命周期变化来偶然更新共享看板。发布失败或写入尚未完成时不能发送成功刷新通知。

`runtime-task-queue` 桌面 E2E 使用真实 Runtime Goal 更新产生新原生版本，观察
本地项目和“我的任务”没有额外 `todos.list`，再验证真实完成仍刷新并持久化到
`in_review`。只模拟模型响应，不伪造 Runtime 事件或数据库状态。

## 项目任务状态同步

Wework runtime task 与项目空间任务绑定后，状态同步只保留一条前端主链路：

1. `RuntimeTaskLifecycleStore` 产出当前 runtime task 的生命周期快照。
2. `WorkbenchProvider` 将快照转换为 `runtimeTaskTrackingStatus`，并调用 `reconcileProjectTaskTrackingStatus`。
3. `reconcileProjectTaskTrackingStatus` 根据绑定的项目任务当前状态和执行状态计算唯一目标状态，再通过项目空间存储所有者更新任务。
4. 固定“任务”标签是这条同步链路的唯一 UI 所有者；切换绑定任务时，仍然重新运行同一个 reconciler，不能直接写状态。

运行态映射到 `in_progress`。成功、失败或取消等终态统一映射到 `in_review`，等待用户确认；归档动作也复用同一个 reconciler 完成最终状态收敛。项目自动化工作流由 Backend runtime event projection 维护，前端不能再调用独立状态 PATCH 与其竞争。

以下路径已经废弃，不得恢复：

- renderer 启动时扫描并回放任务状态；
- Wework、Backend 或 Executor 暴露 `runtime.tasks.status.replay` 一类回放 RPC；
- 云端工作流由 renderer 调用 `cloud-context/status` 直接写任务状态；
- 看板、详情页或其他标签根据局部消息、runtime 列表自行补写任务状态。

修改这条链路后，运行 `pnpm --filter wework e2e:desktop -- --segment task-status-sync`。该真实 Electron checkpoint 会绑定固定任务，分别断言运行中任务只出现在“进行中”列，执行结束后只出现在“等待确认”列。

## 审核结果

- 桌面和移动布局不再直接扫描 `messages` 判断是否 streaming，统一读取 `paneSession.status.isAssistantStreaming`。
- composer 禁用状态不再读取独立 `paneSession.sending`，统一读取 `paneSession.status.isSubmitting`。
- 消息等待指示不再拼接 `sending || waitingForAssistant`，统一读取 `paneSession.status.isWaitingForAssistantIndicator`。
- 队列推进不再使用散落的 `currentRuntimeTask && !busy`，统一读取 `paneSession.status.canSendQueuedMessage`。
- 侧栏、composer 和消息区的任务状态全部订阅 `RuntimeTaskLifecycleStore`，没有模块直接读取 `runtimeWork.running`。
- 乐观发送态与 executor 确认态使用同一个任务状态机，发送确认和 stream 竞态不会产生多个前端权威源。
- `runtimePaneStatus.ts` 只把生命周期快照投影成兼容展示字段，不维护任务或 turn 状态。

## 后续维护规则

### 展示计时的更新边界

工具耗时只是展示状态：0.1 秒计时由 `ToolDurationText` 叶子组件维护，不能让标签、命令解析、展开的输出和整个工具列表随计时重渲染。非工具块以及没有展示耗时的分支不创建计时器。

仅思考过程的汇总耗时由汇总头部维护，按显示精度每秒更新；有工具活动时，汇总耗时隐藏，不执行格式化或启动计时器。工具分类统计由列表统一计算并复用于汇总头部，数据行未变化时不重新分类。

`packages/collaboration/src/conversation/ToolBlocks.performance.test.tsx` 在没有新业务数据时逐次推进时钟，断言分类、标签和展开详情不会重新计算，并覆盖输入输出更新、完成、恢复和卸载。真实 Electron 回归复用 `streaming-tools` 与 `streaming-timers` checkpoint；这些局部优化不代表整机 CPU 降幅，实际收益需在同一任务和录制条件下复测。

### 生命周期状态

- 原生生命周期转换先在 executor owner 中定义，再通过版本化快照进入 Store，由 `RuntimeTaskMachine` 派生 UI 字段。
- 不要在布局、pane hook 或组件中重新计算任务运行、turn 活跃、busy 或未读状态。
- 不要新增独立的 `isSending`、`isRunning`、`isStreaming` React state；新的外部事实必须通过 Store 事件路由进入状态机。
- runtime work 与消息状态冲突时，不允许在 UI 组件里临时覆盖显示，也不允许新增 fallback 结算；必须修主路径。

## 流式文本的位置与完成渲染

过程文本和计划块的 `content_delta` 使用 `content_offset` 标记块内的 Unicode 码点位置，不使用 UTF-8 字节数或 JavaScript UTF-16 长度。Executor 合并相邻增量时保留第一段的位置；非连续增量不能拼接成一个事件。界面复用现有的位置合并逻辑，跳过历史快照已包含的前缀，只追加尚未显示的后缀，不能根据文字相同与否去重合法的重复内容。

普通回答和过程文本完成时继续使用同一分块 Markdown 渲染树。正文未变时，完成状态不应重建普通文本的解析插件或重新解析已有块；未闭合 Markdown、图表和引用标记仍按各自语义收尾。`e2e:desktop --segment streaming-content` 覆盖真实历史先恢复、增量后送达的顺序，并检查过程文本完成时保留已渲染段落。
