---
sidebar_position: 86
---

# 桌面场景 A 至 H 的执行器对照

本次核对 Git 跟踪的 84 个场景或场景辅助文件。入口相对 `wework/e2e/desktop/scenarios/`。云端入口名称采用 CI checkpoint；“未定位”标明缺少能够证明该具体行为的远端断言。这里的源码映射还需与最终提交的运行日志配合使用。

| 文件 | 行为、对应入口及未证实的断言 |
| --- | --- |
| `app-upgrade.scenario.mjs` | 宿主打包升级、回滚、凭据和数据恢复；不独立证明远端升级路径。 |
| `archived-fork-cleanup.scenario.mjs` | 未定位云端删除整条派生链并在仍有派生任务时保留归档源的断言。 |
| `archived-worktree-cleanup.scenario.mjs` | 未定位远端修复损坏 Git 元数据后清理归档残留的断言。 |
| `async-turn-hooks.scenario.mjs` | 未定位远端异步 turn hook 释放快照引用及收尾脚本的断言。 |
| `background-request-isolation.scenario.mjs` | 未定位云端任务运行时前台请求与挂起的后台请求隔离断言。 |
| `browser-chrome-focus.mjs` | 浏览器外壳的焦点指示器、搜索层和关闭对话框由 Electron 绘制。 |
| `browser-download-policy-regression.mjs` | 下载策略、保存目录、并发下载、重试和清空历史均检查宿主浏览器。 |
| `browser-history-resume-regression.mjs` | embedded-browser 已核对远端任务标签；冷恢复不新开模型轮次及 MCP 池恢复仍缺对应远端断言。 |
| `browser-video-settings-regression.mjs` | 交错设置与恢复浏览器视频参数检查宿主标签页。 |
| `bulk-worktree-archive.scenario.mjs` | cloud-worktree-create/tools/archive-restore 核对起始提交、面板、归档和恢复；本场景的批量第三次归档在传输队列外等待未定位远端断言。 |
| `catalog-auto-compaction.mjs` | 未定位远端任务对照 catalog 上下文预算与自动压缩的请求上限断言。 |
| `claude-runtime.scenario.mjs` | claude-runtime 在所选本地和远端项目分别运行并停止 Claude，校验命令与持久化结果。 |
| `clipboard-history-image.scenario.mjs` | 系统剪贴板 TIFF 回退和事项剪贴板属于桌面；workspace-attachments 验证远端粘贴 PNG 发送。 |
| `clipboard-images-with-send.scenario.mjs` | workspace-attachments 调用 paste-image-send；历史剪贴板格式和桌面选择留在宿主。 |
| `cloud-http-authorization.scenario.mjs` | 本文件验证浏览器打开云端 HTTP 授权 URL 及已认证用户。 |
| `cloud-login-proxy.scenario.mjs` | 本文件验证云端登录代理轮询后的账号和错误状态。 |
| `cloud-model-recovery.scenario.mjs` | 云端配置恢复使用本模块核对连接器刷新、插件同步和 Codex 进程重启；这些是设备运维断言。 |
| `cloud-runtime-recovery.scenario.mjs` | cloud-model-recovery 在真实远端恢复模型会话，检查用户消息及回复不重复。 |
| `codex-catalog-context.mjs` | 未定位云端繁忙任务拒绝原生 catalog 重启并继续的断言。 |
| `codex-catalog-reasoning.mjs` | 未定位所选云端执行器 catalog 推理设置与请求的逐项对应断言。 |
| `codex-cloud-config-recovery.scenario.mjs` | 显式创建本地项目；云端模型配置与云端执行位置需分开核对，未定位同款配置损坏及 Goal 恢复断言。 |
| `codex-invalid-launch-cwd.scenario.mjs` | 未定位远端执行器继承的启动目录被删后仍完成真实模型任务的断言。 |
| `codex-native-catalog.scenario.mjs` | 未定位云端大原生 catalog、自定义项恢复和已打开会话发现新增技能的等价断言。 |
| `codex-notification-isolation.scenario.mjs` | 未定位远端两个并发任务之间原生通知隔离的等价断言。 |
| `codex-responses-continuation.scenario.mjs` | 未定位远端订阅模型默认使用 HTTP、恢复同一线程的消息 ID 与历史后再显式启停 WebSocket 的逐项断言。 |
| `collaboration-agent-delegation.scenario.mjs` | collaboration-remote-agent-dispatch 通过父智能体启动原生子智能体并检查远端任务。 |
| `collaboration-app-queue-identity.scenario.mjs` | remote-agent-dispatch 在活动卡追问后核对原始 runtimeAddress、绑定集合及事项的 in_review/succeeded；APP 本机卡片单一预览另由本场景检查。 |
| `collaboration-board-move-recovery.scenario.mjs` | 看板移动、旧快照延后抵达和编辑重试检查事项数据与 UI。 |
| `collaboration-delivery-editing.scenario.mjs` | 交付物在线编辑路径由本文件调用云端回归模块；本地协作项目也参与，编辑不等于执行器发起新任务。 |
| `collaboration-exp.scenario.mjs` | 从所选远端设备的项目发送请求并在设备索引核对任务，关联原云端事项，在私有会话保留草稿并显式发布唯一结论，检查共享评论未包含私有提示和草稿。待实跑。 |
| `collaboration-external-agents.scenario.mjs` | 配置外部 Worker 与 XML Hook 验证第三方接单；与 Wework 原生设备执行边界不同。 |
| `collaboration-human-round-resume.scenario.mjs` | 在 Wework 创建并授权云端项目，负责人指定远端设备。人工任务正式交付后，仅在该设备日志校验原任务恰有两轮，并核对事项进入待确认。新增远端绑定待实跑。 |
| `collaboration-issue-assignment-activity.scenario.mjs` | 本地与云端事项入口、评论通知、时间线和输入焦点属事项交互；执行回执部分在 remote-agent-dispatch 检查。 |
| `collaboration-issue-comment-attachments.scenario.mjs` | 评论附件上传失败无持久化是事项存储边界。 |
| `collaboration-issue-mcp-comments.scenario.mjs` | add_board_item_comment 和 list_board_item_comments 由 HTTP MCP 客户端直接调用，另经 REST 写入后核对提醒和跨事项隔离。personalAccess.verify 单独验证任务工具权限；其完整批量操作尚缺远端任务对照。 |
| `collaboration-issue-task-discovery.scenario.mjs` | remote-agent-dispatch 核对跨设备发现、关联及持久化；场景中要求当前计算机提供人工协助。 |
| `collaboration-local-agent-dispatch.scenario.mjs` | remote-agent-dispatch 核对指派及会话回复；本地运行时繁忙时多个事项追问依次提交尚缺同款远端证据。 |
| `collaboration-local-group-cancellation.scenario.mjs` | remote-group-coordinate 的 remote-manager-cancellation 验证停止规划以及派发终态。 |
| `collaboration-local-group-coordinate.scenario.mjs` | remote-group-coordinate 核对负责人、成员、回复、结果及关联；本机个人团队采纳设置单独验证。 |
| `collaboration-local-status-automation.scenario.mjs` | remote-agent-dispatch 核对规则触发及手动重跑；在已有自动标签触发的模型请求验证持久化的多行中文提示及反引号代码原样传入；状态变更触发和标签触发分别由本地及远端故事验证。 |
| `collaboration-milestones.scenario.mjs` | 里程碑进度及跨看板持久化检查项目状态，不单独提交执行任务。 |
| `collaboration-personal-device-self-use.scenario.mjs` | 所有者使用未共享设备及其他成员被拒是设备授权边界。 |
| `collaboration-personal-issues.scenario.mjs` | 个人事项草稿保留、冲突、关联和布局是事项层；创建任务后的执行位置仍须由具体任务断言证明。 |
| `collaboration-remote-agent-dispatch.scenario.mjs` | 本文件检查远端指派、工作树、自动运行与子智能体归属。 |
| `collaboration-remote-group-coordinate.scenario.mjs` | 本文件检查远端小组负责人、成员线程、后续回复及取消。 |
| `collaboration-runtime-reconciliation.scenario.mjs` | setupRemote 将真实远端执行器接入事件代理并为项目智能体绑定该设备。verifyStaleTerminals 在原任务继续时回放五类旧终态，检查续轮状态不变、完成内容、活动槽清零和重载后的活动记录。 |
| `collaboration-shared-core.scenario.mjs` | 未定位与本地相同的私有任务、共享事项指派隔离和导入后任务绑定全套云端断言。 |
| `collaboration-template-app-device-routing.scenario.mjs` | 本文件核对模板生成的智能体、小组和设备授权；配置不单独证明模型运行。 |
| `collaboration-template-offline-device-routing.scenario.mjs` | 本文件验证模板碰到离线设备时的路由修复。 |
| `collaboration-templates.scenario.mjs` | 模板权限、删除、未绑定角色对创建的影响检查项目配置。 |
| `collaboration-worktree-policy.scenario.mjs` | remote-agent-dispatch 已验证按策略创建独立工作树及所选提交。 |
| `component-update.scenario.mjs` | 桌面应用组件更新的版本、重启和下载次数属于安装包宿主。 |
| `computer-use.scenario.mjs` | 宿主驱动、菜单、桥接端口、崩溃和禁用检查属于设备原生桌面能力。 |
| `connection-observation-storage.scenario.mjs` | 观察历史清理和超时后保留订阅状态检查本地存储。 |
| `connector-oauth.scenario.mjs` | 检查授权、切换账户和恢复原任务；plugin-account-auth-password 有远端业务读取，OAuth 加载模式不重复授权等断言尚未逐项映射。 |
| `consecutive-questions.scenario.mjs` | cloud-model-recovery 在同一云端任务依序回答三项 Socket / HTTP 问题，重载后核对原任务、最终回复可见及待答卡数量为零。多窗草稿合并和多个同时待答的问题仍缺云端对照。 |
| `consecutive-task-archive.scenario.mjs` | 未定位远端连续第三次侧栏归档在传输队列外等待的断言。 |
| `context-compaction.scenario.mjs` | 未定位云端执行任务拒绝压缩请求时与传输超时区分的断言。 |
| `conversation-event-control-context.scenario.mjs` | 复用 conversation-event-wakeup；未定位远端控制上下文原样进入恢复轮次的全部断言。 |
| `conversation-event-remote-docker.scenario.mjs` | 本文件使用远端 Docker 验证事件轮次、去重、取消和 UI 恢复。 |
| `conversation-event-wakeup.scenario.mjs` | conversation-event-remote-docker 检查远端唤醒与去重；运行中 native guidance 和恢复后的 Goal 控制上下文仍需独立对应。 |
| `conversation-mention.scenario.mjs` | conversation-state 调用该模块检查被引用对话及消息；远端任务内容归属不可仅由 mention DOM 推定。 |
| `coordination-arrangements.scenario.mjs` | 编排重启后旧回执结算及不重发；未定位真实远端任务回执链的等价断言。 |
| `coordination-dispatch-limit.scenario.mjs` | 本场景向 SQLite 注入已删除角色的待派单动作并检验三次 role_removed 后停止尝试。失败发生在创建任务前，没有实际执行器接单；设备存储和恢复逻辑属于编排运行时。 |
| `coordination-history.scenario.mjs` | 历史计划中的失败意图不因轮询重试；未定位远端任务对该历史的同款断言。 |
| `coordination-runtime.scenario.mjs` | 未定位远端协调器原线程在恢复后使用新 MCP 授权且不重放旧命令的同款断言。 |
| `desktop-device-identity.scenario.mjs` | 桌面安装标识、切换 profile 和注册去重验证宿主设备登记。 |
| `device-artifact-declaration.scenario.mjs` | 本文件创建本地/云端项目并核对产物声明、点击预览、源码及重载。 |
| `dots-closed-loops.scenario.mjs` | 未定位云端项目运行 Dots 收入报告等闭环并核对结果文件的等价断言。 |
| `dsh-owner-capture.scenario.mjs` | 麦克风、嵌入视图和窗口切换验证桌面 owner。 |
| `embedded-browser-agent.scenario.mjs` | embedded-browser 包含远端任务面板归属；宿主工具审批接管及跨任务点击时切换等断言仍在本机任务路径。 |
| `executor-retry-status.scenario.mjs` | resilience 复用 createRateLimitStory 从云端项目提交请求，验证限流等待期间的侧栏状态、代理设置入口缺席、同一任务重试完成，以及下一轮限流时取消，核对目标设备的运行任务。 |
| `executor-stream-recovery.scenario.mjs` | 未定位远端错过终止事件后重放模型输出并恢复任务的相同断言。 |
| `follow-up-message-visibility.scenario.mjs` | core-task-flow 覆盖云端追问和重开去重；读取最新源信息之后仅完成一次的跟进任务断言仍缺同款证据。 |
| `goal-native-command.scenario.mjs` | 未定位云端收到原生命令结果后解除 Goal 忙状态的断言。 |
| `goal-output-identity.scenario.mjs` | goal-lifecycle 在远端任务运行中填写草稿并强制重启桌面，重开原任务检查草稿全文，检查自动续轮前后两条回答分别只出现一次且次序正确。独立场景中的执行器中断后原生 turn ID 重建仍需核实。 |
| `goal-overload-recovery.scenario.mjs` | 未定位远端 Goal 遇到 overload 的退避时间及恢复后继续推进断言。 |
| `goal-resume-route.scenario.mjs` | 未定位远端 Goal 因模型拒绝而停止再按原路由恢复的同款断言。 |
| `goal-state-sync.scenario.mjs` | goal-lifecycle 在重启后核对工作台和会话都为 active，完成后核对原任务 complete、执行标记释放及会话 Goal 清除。手动暂停、阻塞和清除之间的同步仍缺云端断言。 |
| `goal-stopped-state.scenario.mjs` | 未定位远端失败 Goal 载入 native history 后维持停止的断言。 |
| `goal-stream-order.scenario.mjs` | 未定位远端加载分页历史后旧流式轮次不会挤占当前目标轮次的等价断言。 |
| `harness-apps.scenario.mjs` | Smart App 模型和归档生命周期、分享权限在应用层；未定位通过指定云端执行器运行同一应用的等价断言。 |
| `html-interactions.scenario.mjs` | 未定位远端生成 HTML 查询真实会话以及冷恢复不创建重复日程的等价断言。 |
| `human-interactions.scenario.mjs` | cloud-model-recovery 检查远端问题答复；原任务归档后清理交互、跨窗或未列出任务中的回复唯一性仍缺完整远端对照。 |
