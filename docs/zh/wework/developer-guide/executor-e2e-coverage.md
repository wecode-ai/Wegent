---
sidebar_position: 80
---

# Wework 执行器 E2E 逐文件审计

以 Git 跟踪的文件为范围，覆盖桌面场景、共享流程、Playwright、Bombadil、应用自动化、测试协议与构建支持。使用 `node wework/scripts/desktop-executor-coverage.mjs` 从当前提交重新列出路径、checkpoint 和 CI 归属。每次新增或重命名文件都应在下表记录判断；新增任务断言还需指出设备选择、真实执行结果和所属 CI 入口。复用同一断言时分别验证本地与云端执行器上的任务。

下表的“随场景”表示文件本身没有独立运行要求。分片注册不证明远端任务执行，例如 embedded-browser 在 Cloud 分片中明确创建本地项目。“待审”表示尚缺执行路径证据。

## 已追踪到执行断言的用户故事

下面记录代码能验证的行为。CI 执行结果需要对应提交的 checkpoint 日志。每条记录都应能从用户操作追踪到设备标识、任务标识和验收结果。

| 用户目标 | 在 Wework 中的操作 | 执行归属和结果的证据 | CI checkpoint |
| --- | --- | --- | --- |
| 第一次接入一台远端机器并让它创建文件 | 在设备设置中添加设备，复制接入命令，等待新设备在线，在该设备创建文件夹项目，发送创建文件的请求，再追问 | 测试用命令中的 ID 和凭据启动真实执行器。工作台任务的 deviceId 等于新生成的 ID，工作区路径匹配，目标文件内容正确。追问后校验设备身份请求 | remote-device-onboarding |
| 在写文件的过程中排队一条追问，又决定取消 | 打开云端项目并发送请求，回复尚在流式输出时提交追问，切到另一会话，再切回取消排队 | 其他会话不显示源队列，返回原任务后队列项仍在，取消后消失；首轮工具输出及写入文件已核验 | core-task-flow |
| 继续已有的云端对话并读回两轮消息 | 在原任务中追问，回复期间离开并返回，结束后再次切换和返回 | 原会话恢复首轮与追问的用户和助手消息，逐项核对顺序及出现次数 | core-task-flow |
| 从一条已完成的回复派生任务，独立探索另一方案 | 在云端项目选择源回复的派生按钮，在新会话发送请求，再打开源会话 | 从目标执行器的任务索引检查父任务 ID 与工作目录，派生会话收到回复，源会话没有派生消息 | core-task-flow |
| 从同一分支并行处理两个任务 | 选中远端设备、目录和起始分支，分别发起两个工作树任务 | 两个工作树的 HEAD 均为所选提交，目录及标记文件隔离，远端 runtime 日志记录各自的 cwd | cloud-worktree-create |
| 撤回还没轮到的云端工作树任务 | 在已占满执行槽的云端设备上发起第二个任务，看到排队后归档取消 | 该任务 ID 的远端索引标记已归档，取消前后均无模型调用、工作树目录或容器目录 | cloud-worktree-queued-cancel |
| 查看云端任务改动的文件并在相同目录使用终端 | 在远端工作树任务打开文件、Git 面板和终端 | 目标设备记录的终端目录等于任务的工作树，文件面板与 Git 面板展示该工作树专属的变更 | cloud-worktree-tools |
| 归档后恢复尚有本地改动的云端工作树 | 归档运行中的任务，撤销后再归档，从归档设置恢复 | 远端工作树记录包含快照引用和提交，恢复后的标记文件内容与归档前一致 | cloud-worktree-archive-restore |
| 请求云端执行器制订计划，稍后切回查看 | 在原云端任务选择计划模式、提交请求，离开会话，待响应完成后重新打开 | 核对新请求的执行设备 ID 和恢复后的原任务 ID，检查计划步骤显示在计划卡片中 | core-task-flow |
| 将项目事项分配给远端智能体 | 等待远端设备在线，建立云端项目并配置执行环境，创建智能体后指派事项 | 运行和完成记录的 runtimeDeviceId 对应所选设备，同一事项进入待审，工作区与运行任务 ID 均已持久化 | collaboration-remote-agent-dispatch |
| 在云端项目里让小组协作并继续成员会话 | 为项目配置远端执行环境，创建小组并指派事项，打开执行记录回复成员 | 检查成员执行的设备 ID，回复后核对会话绑定与成员任务记录 | collaboration-remote-group-coordinate |
| 在云端项目中生成并查看交付文件 | 打开云端项目，发送生成文件请求，点击会话里的文件引用，重载窗口再打开产物卡片 | 同一本地断言核对声明元数据、唯一卡片、预览与源码，云端额外核对当前任务设备及工作目录 | device-artifact-declaration |

## 文件清单

| 文件 | 云端执行器验证 | 判断依据 |
| --- | --- | --- |
| `wework/e2e/desktop/bombadil/appearance.ts` | 无需 | 断言外观选择和 DOM 主题 |
| `wework/e2e/desktop/bombadil/workbench.ts` | 无需 | 断言桌面外壳挂载，探索可点击的工作台元素 |
| `wework/e2e/desktop/catalog/app-update-refresh.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/app-update-retry.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/archived-fork-cleanup.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/archived-worktree-cleanup.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/async-turn-hooks.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/background-request-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/bulk-worktree-archive.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/claude-runtime-personal-team.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/claude-runtime.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/clipboard-history-image.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-device-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-git-worktree.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-http-authorization.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-login-proxy.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-model-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-project-creation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/cloud-worktree-archive-restore.json` | 需要 | verifyArchiveRestore：检查远端工作树归档和恢复 |
| `wework/e2e/desktop/catalog/cloud-worktree-capability.json` | 需要 | verifyCapability：在所选云端设备检查工作树能力 |
| `wework/e2e/desktop/catalog/cloud-worktree-create.json` | 需要 | verifyCreate：在远端任务工作目录确认分支和文件 |
| `wework/e2e/desktop/catalog/cloud-worktree-queued-cancel.json` | 需要 | verifyQueuedCancel：设置远端并发，排队后取消 |
| `wework/e2e/desktop/catalog/cloud-worktree-tools.json` | 需要 | verifyTools：打开远端任务文件及 Git 面板 |
| `wework/e2e/desktop/catalog/codex-cloud-config-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/codex-invalid-launch-cwd.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/codex-native-catalog.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/codex-notification-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/codex-responses-continuation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-app-queue-identity.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-board-move-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-delivery-editing.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-exp.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-external-agents.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-human-round-resume.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-issue-assignment-activity.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-issue-comment-attachments.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-issue-comment-notification.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-issue-mcp-comments.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-issue-task-discovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-local-agent-dispatch.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-local-group-cancellation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-local-group-coordinate.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-milestones.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-personal-device-self-use.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-personal-issues.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-remote-agent-dispatch.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-remote-group-coordinate.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-runtime-reconciliation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-shared-core.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-template-app-device-routing.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-templates.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/collaboration-worktree-policy.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/component-update.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/computer-use.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/connection-observation-storage.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/connector-oauth.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/consecutive-task-archive.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/context-compaction.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/conversation-event-control-context.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/conversation-event-remote-docker.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/conversation-event-wakeup.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/conversation-state.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/coordination-arrangements.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/coordination-dispatch-limit.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/coordination-history.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/coordination-runtime.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/core-dsh-ui-plugin-composition.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/core-task-flow.json` | 需要 | verifyCloudProjectFlow：选择远端项目，读取云端工具写入的文件与 fork 索引 |
| `wework/e2e/desktop/catalog/desktop-device-identity.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/device-artifact-declaration.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/dots-closed-loops.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/dsh-owner-capture.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/embedded-browser.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/executor-stream-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/follow-up-message-visibility.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/goal-lifecycle.json` | 需要 | verifyCloudGoalRestartRecoveryLifecycle：使用远端 executor PID |
| `wework/e2e/desktop/catalog/goal-native-command.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/goal-state-sync.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/harness-app-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/harness-app-models.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/harness-apps.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/html-interactions.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/human-interactions-device-scope.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/human-interactions-hidden.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/human-interactions-issue.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/human-interactions.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/idle-executor-requests.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/idle-filesystem-io.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/inbox-command-approval.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/initial-goal-image.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/issue-human-handoff.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/issue-notification-read.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/issue-reference-open.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/local-artifact-declaration.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/local-harness.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/local-task-project-path-collision.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/macos-memory.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/mcp-apps.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/mcp-resume-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/model-overload-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/model-routing.json` | 需要 | verifyModelProtocolMatrix：以 cloudEnvironment.runtimeTask 读取任务 |
| `wework/e2e/desktop/catalog/model-sse-parsing.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/native-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/paste-image-send.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/permission-modes.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/platform-task-continuation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-conversation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-coordination.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-dws.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-github.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-oauth.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-password.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth-transfer.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-account-auth.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-auto-update.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-background-sync-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-collaboration-composer-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-composer-network-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-development.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-legacy-upgrade.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-marketplace-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-package-integrity-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-periodic-reconcile.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-registration-coordination.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-runtime-path-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-runtime-route-refresh.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-toggle-persistence.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-uninstall-lost-response.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-uninstall-reinstall-race.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-uninstall-resilience.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-uninstall-restart-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-uninstall-unknown-result.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-workspace-publication.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/plugin-write-coordination.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/process-explorer-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-ai-settings.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-assignment-notification.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-automation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-coordination.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-coordinator-publication.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-create-people.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-member-overrides.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/project-space-tool-discovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/python-runtime.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/question-discussion.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/quota-recovery.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/release-package-startup.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/remote-device-onboarding.json` | 需要 | verifyDisabledRemoteSessionCapabilities 检查界面接入的设备、任务和产物 |
| `wework/e2e/desktop/catalog/remote-task-access.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/renderer-storage.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/reply-prediction-auth.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/reply-prediction-official.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/resilience.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/responses-tool-compatibility.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/running-conversation-history.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/runtime-input-answer-persistence.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/runtime-load-performance.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/runtime-policy.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/runtime-task-queue.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/security-boundaries.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-action-confirmation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-alternate-source.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-assignment-notifications.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-cli.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-cloud-default-entry.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-cloud-device.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-cloud.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-connections.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-controls.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-email.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-git.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-identities.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-list-confirmation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-mcp.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-memory-learning.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-model-catalog.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-notifications.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-permissions.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-personal-task.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-plugin-bridge.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-processing.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-profile-settings.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-profile.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-role-delegation-cross-device.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-role-delegation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-self-learning.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-sessions.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-shared-settings.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-sharing.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-teams.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-telemetry.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-welcome.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in-workspace.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/stand-in.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/startup-fault-isolation.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/streaming-content.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/streaming-conversation-switching.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/streaming-subagent-guidance.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/streaming-text.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/subagent-command-approval.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/subagent-mcp-approval.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/supervisor-lifecycle.json` | 需要 | verifyTaskSupervisorLifecycle：从 cloudEnvironment.runtimeTask 读取任务 |
| `wework/e2e/desktop/catalog/system-pac.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/system-proxy.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/task-attachments.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/task-board-association.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/task-completion-notifications.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/task-share-as-issue.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/temporary-chat.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/transcript-sync.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/tray-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/window-lifecycle.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/workbench-control.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/workbench-mode.json` | 随场景 | 目录声明。逐项核对其执行函数和所属 checkpoint |
| `wework/e2e/desktop/catalog/workspace-attachments.json` | 需要 | createCloudAttachmentVerification：远端项目内提交并检查附件 |
| `wework/e2e/desktop/checkpoint-catalog.mjs` | 无需独立执行 | 加载、校验 checkpoint 目录并生成分片和路径映射 |
| `wework/e2e/desktop/checkpoint-result.mjs` | 无需独立执行 | 从 runner 结果中拒绝失败的 checkpoint |
| `wework/e2e/desktop/checkpoint-scenario-env.mjs` | 无需独立执行 | 为 checkpoint 选择场景模块和启动环境 |
| `wework/e2e/desktop/checkpoint-scheduler.mjs` | 无需独立执行 | 按资源约束调度桌面用例 |
| `wework/e2e/desktop/checkpoint-scheduler.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/checkpoints.mjs` | 无需独立执行 | 选择运行参数并展开组合 checkpoint |
| `wework/e2e/desktop/checkpoints.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/coordination-history-registration.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/desktop-cpu-benchmark.mjs` | 无需独立执行 | 在测试宿主采样进程 CPU 计数 |
| `wework/e2e/desktop/desktop-cpu-benchmark.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/fixtures/clipboard-history-image.json` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/connection-dingtalk-cli.rs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/connection-source/mcp.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/connection-source/provider.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/conversation-events-provider.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/direct-recovery-dingtalk-cli.rs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/dws-account-auth.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/dws-store/main.go` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/event-remote-device/Dockerfile` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/github-protocol-account.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/historical-account-auth.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/historical-plugin-revision.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/lifecycle-package.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/native-account-auth/main.go` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/owned-restarting-service.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/owned-sqlite-writer.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/source-owner-task-dingtalk-cli.rs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/fixtures/source-story-dingtalk-cli.rs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/issue-human-handoff-registration.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/account-auth-command.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/agent-catalog-regressions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/app-update-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/app-update-refresh.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/app-update-retry.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/appearance-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/appearance-theme.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/application-context-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/assignment-activity-receipts.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/assistant-team-creation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/automation-stale-credentials.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/backend-git-project-creation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/background-window-refresh.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/base-board-status-grouping.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/board-refresh-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/board-reply-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/browser-full-control.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/bundled-plugin-upgrades.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/bundled-runtime-cache.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cached-history-search.mjs` | 需要 | cloud-history-search 调用 verifyCachedHistorySearch 检查云端会话历史的桌面缓存 |
| `wework/e2e/desktop/modules/cleanup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-attachment-flow.mjs` | 需要 | workspace-attachments 从云端项目提交附件并核对已提交任务与路径引用 |
| `wework/e2e/desktop/modules/cloud-checkpoint-flows.mjs` | 需要 | createCloudProjectFixture：选择 CLOUD_DEVICE_ID 并创建项目会话 |
| `wework/e2e/desktop/modules/cloud-config-model-service.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-config-recovery-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-config-restart-readiness.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-device-lifecycle-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-environment.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-history-search.mjs` | 需要 | conversation-state：API 准备云端多轮历史，用户在桌面搜索、跳转、重试并打开匹配的消息 |
| `wework/e2e/desktop/modules/cloud-login-proxy-fixtures.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-model-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-permanent-worktree-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-question-attachments.mjs` | 需要 | cloud-model-recovery：API 在指定设备创建任务，桌面提交 Socket 问题答案，云端实际读取附件字节；另两种 HTTP 答题由协议驱动 |
| `wework/e2e/desktop/modules/cloud-runtime-request.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-sidebar-project-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cloud-worktree-flows.mjs` | 需要 | launchTask 和五个 verify 函数读取远端 runtime-work 与工作树 |
| `wework/e2e/desktop/modules/codex-protocol-gate.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/codex-rollout-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/codex-sqlite-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/codex-startup-history.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/codex-stdio-gate-process.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cold-package-startup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-batch-tools.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-field-drag.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-issue.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-personal-view.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-preferences.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-board-tag-drag.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-cloud-story-checks.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-device-cleanup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-device-registration-race.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-executor-batch-tools.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-assistant-entry.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-issue-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-pane-verification.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-rhythm.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-state-motion.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-exp-viewport-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-guided-replies.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-home-usability.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-issue-detail-ui.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-issue-home.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-local-project-import.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-manager-resume-input.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-member-settings.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-personal-home.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-project-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-settings-ux.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/collaboration-sidebar-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/comment-assignment-targets.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/comment-assignment.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/composer-markdown-draft.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/composer-network-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/composer-scroll-fade.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/computer-use-cancellation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/computer-use-host-menu.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/computer-use-late-enable.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/computer-use-script-state.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/concurrent-claude-homes.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/connector-account-switch.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/connector-mcp-client.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/connector-native-turn.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/connector-oauth-provider.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-diagram-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-diagrams.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-event-docker.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-event-human-wait.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-event-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-event-source.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-layout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-menu-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-navigation.mjs` | 需要 | verifyQueuedFollowUpNavigation 和 verifyUserMessageNavigation 由两种执行路径共同调用 |
| `wework/e2e/desktop/modules/conversation-panel-layout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-reference-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-search-contract.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-short-layout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/conversation-shortcuts.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/core-dsh-ui-plugin-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/cross-slot-profile.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/custom-model-output-budget.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/database-lock.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/delayed-recovery-handoff.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/delivery-cloud-editing.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/desktop-build-flows.mjs` | 需要 | verifyCloudProjectFlow：在选定设备启动，检查远端工具输出、队列、历史和 fork |
| `wework/e2e/desktop/modules/desktop-build-flows.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/desktop-cloud-login.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/desktop-server.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/dispatch-issue-boundary.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/dots-story-fixtures.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/dsh-runtime-cache.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/dws-account-auth.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/electron-binary.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/electron-launch-arguments.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/electron-launch-arguments.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/embedded-browser-visibility.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/empty-capability-manifest-upgrade.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/empty-command-http-mcp.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/execution-context-assertions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/execution-environment-conflict.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/executor-restart-readiness.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/executor-rpc.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/external-browser-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/external-browser-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/external-browser-preread.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/failed-upgrade-retry.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/failure-followup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/failure-followup.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/focus-paint.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/git-clone-recovery-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/github-auth-boundaries.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/github-auth-process.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/github-auth-protocol.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/github-manage-connection.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/github-release-asset.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/goal-admission-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/goal-completion-race.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/goal-draft-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/goal-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-app-bootstrap.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-app-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-app-lifecycle.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-app-model-configuration.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-app-models.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-tool-result-order.d.mts` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/harness-tool-result-order.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/history-read-cancellation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-archived-task.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-composition.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-dismiss-all.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-dismiss.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-identity-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-issue.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-persistent-notice.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-time.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/human-interaction-windows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/idle-executor-pending-inventory.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/idle-executor-requests.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/independent-issue-draft.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/inspect-before-start.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/inspect-before-start.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/installed-source-preparation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/installed-source-snapshot.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/installed-startup-history.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/interaction-draft-windows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/interrupted-rollback.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/interval-upgrade-policy.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-activity-timeline.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-activity-timestamps.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-assignment-receipts.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-comment-selectors.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-comment-workflow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-composer-layout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-conversation-drawers.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-delegation-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-execution-activity-order.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-link-existing-task.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-linked-tasks.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-personal-task-privacy.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-question-reflow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-runtime-title-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-save-notification-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-transcript-transfer.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/issue-web-link.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/layout-metrics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/legacy-history-search.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/legacy-plugin-executor.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-board-unread.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-harness-cli.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-issue-assignee-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-personal-team-adoption.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-plugin-object-storage.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/local-project-migration.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/macos-status-item.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/macos-status-item.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/macos-upgrade-identity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/managed-plugin-root.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/managed-python.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/markdown-file-preview.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/marketplace-config-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-app-cloud-positive.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-app-cloud-routing.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-concurrent-input-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-concurrent-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-elicitation-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-elicitation-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-elicitation-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mcp-tool-results.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/memory-tool-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mobile-local-payload-builders.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mobile-project-management.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/mobile-runtime-questions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-catalog-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-context-audit.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-matrix-audit.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-native-catalog.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-progressive-contract.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-request-capture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-response-gates.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-sse.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-tool-calls.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-tool-catalog.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-tool-output.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/model-wire-contract.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-account-runtime-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-agent-mcp.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-app-server.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-approval-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-catalog-size.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-cloud-authorization-client.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-cloud-authorization.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-cloud-credential-snapshot.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-download-dialogs.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-file-holder.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-keychain-preferences.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-mcp-cleanup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-mcp-environment.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-plugin-approval.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-reply-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-tool-call-id.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-tray-state.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/native-window-state.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/new-task-board-association.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/office-preview-fixtures.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/overload-retry-timing.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/packaged-component-resources.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/path-attachment-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/pending-interactions-tab.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/pending-task-tab-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/performance-recording.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/personal-bot-capabilities.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/personal-claude-approvals.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/personal-issue-access.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/personal-native-matrix.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/personal-team-cloud-adoption.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-account-auth-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-auth-coordination-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-auth-coordination.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-auth-detail-refresh.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-catalog-boundaries.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-composer-route-messaging.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-concurrent-preparation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-conversation-auth.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-copied-source-reinstall.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-detail-cache-race.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-detail-resilience.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-duplicate-delivery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-git-marketplace-versions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-http-reinstall.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-install-update-resilience.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-inventory-state.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-late-response-resilience.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-lifecycle-package.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-local-confirmation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-local-sync.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-native-auth.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-offline-probe.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-partial-inventory-resilience.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-personal-inventory-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-personal-recipient-install.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-personal-uninstall-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-personal-version-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-python-chat.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-python-mcp.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-reconciliation-busy.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-registration-coordination.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-regression-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-reinstall-status.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-runtime-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-runtime-path-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-scope-boundaries.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-skill-hot-update.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-source-continuation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-sync-disconnect.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-sync-observer.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-upgrade-fixture-cleanup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-upgrade-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-write-coordination.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/plugin-write-lease.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/preferences-automation-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/preparation-progress.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/process-exit-command.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-agent-editing.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-agent-routing-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-chat-snapshot.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-accessibility.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-dialog-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-dialog-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-focus-indicator.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-generated-group.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-group-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-interaction-checks.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-principles.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-python-notice.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-reasoning-slider.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-responsibilities.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-template-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-create-test-utils.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-identity-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-only-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-removal-completion.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-sidebar.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/project-space-picker.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/python-download-gate.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/question-answer-editor.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/question-discussion-source-lookup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/question-discussion-tabs.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/read-conversation-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/real-mail-server.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/real-object-storage.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/reject-model-upgrade.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/release-composition.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/release-startup-owner.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/remote-conversation-owner.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/renderer-cpu-profile.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/repair-wework.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/resilience-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/response-protocol.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/retained-source-ownership.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/reupgrade-after-rollback.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/risky-command-approval-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/rollback-protection.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/running-history-fixtures.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/running-history-responsiveness.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-concurrency-execution.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-concurrency-settings.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-event-proxy.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-goal-concurrency.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-im-question-understanding.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-im-questions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-input-answer-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-notification-reconnect.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-queue-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-read-admission.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-receipt-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-reconciliation-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-request.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-security.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-task-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-transcript-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-transport-gates.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-work-refresh-burst.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/runtime-work-silent-refresh.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/scenario-progress.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/security-credential-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/setup-rendering-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/shared-skill-runtime.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/shared.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/shell-command-response.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/sidebar-hover.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/simulated-device-identity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/smart-app-archive-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/smart-app-cookie-lifecycle.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/smart-app-marketplace-identity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/smart-app-running-install-guard.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/sse-regression-response.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-archive-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-archived-notification.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-assignment-backlog.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-assignment-delivery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-catalog-delivery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-cloud-peer-client.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-collection-lock.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-collection-timeout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-connection-catalog.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-conversation-assignment-independence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-coordinator.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-daily-brief-story.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-device-discovery-burst.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-dingtalk-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-dingtalk-reply-story.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-direct-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-event-failure-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-event-versions.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-failure-notification.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-git-readonly.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-group-catch-up.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-group-message-scope.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-im-connections.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-instance-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-instant-open.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-local-device-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-meeting-user-story.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-memory-consolidation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-memory-context.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-onboarding-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-orphan-binding-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-participating-issues.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-primary-dingtalk-connections.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-private-story-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-profile-navigation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-project-connections.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-project-intake-boundary.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-project-version-story.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-proposal-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-resource-scope-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-retry-history.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-role-browser-checks.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-role-device-change.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-role-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-role-owner-followup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-role-rework.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-round-assignment.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-schedule-activity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-schedule-update.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-self-learning-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-session-settings.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-source-archive.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-source-owner-task.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-source-story-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-source-story-model.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-startup-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-status-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-subscription-config.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-weekly-user-story.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-welcome-daily-check.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-welcome-materials.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/stand-in-workspace-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-database-lock.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-fault-isolation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gdb-handshake.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gdb-probe.gdb` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gdb-probe.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gdb-probe.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/startup-gdb-smoke.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gpu-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gpu-launcher.sh` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-gpu-probe.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/startup-gpu-smoke.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-live-writer.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-native-stack.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/startup-splash-drag.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-command-cancellation.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-conversation-switching.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-interactive-visualization.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-oversized-event.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-completion.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-composer-layout.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-content.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-guidance-order.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-panel-resize.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-plan-switch.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-rich-task-switch.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-scrollbar.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-switch-stability.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-text-tools.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-transcript-identity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/streaming-visualization-scroll.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/subagent-request.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/subagent-request.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/task-delivery-issue.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/task-feedback-model-identity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/task-flow-main.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/task-state-flows.mjs` | 需要 | verifyCompletedTurnFork：从目标 executorHome 的任务索引读取派生关系 |
| `wework/e2e/desktop/modules/telemetry-consent.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/telemetry-consent.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/template-deletion-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/temporary-chat-cache-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/temporary-chat-capability-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/temporary-chat-file-preview.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/temporary-chat-legacy-recovery.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/temporary-chat-log.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/terminal-compatibility-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/terminal-history-search.mjs` | 需要 | cloud-history-search 调用 verifyTerminalHistorySearch 和 verifyNativeTerminalHistorySearch 验证命中与定位 |
| `wework/e2e/desktop/modules/transcript-restoration.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/transport-fault-proxy.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/unconfigured-issue-archive.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/unread-badge.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/unstarted-activation-fixture.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/update-preparation-progress.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-auxiliary-history.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-conversation-continuity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-credentials.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-goal-continuity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-model-binding.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-recovery-consent.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-request-route.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-request-route.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/upgrade-selected-composition.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-startup-probe.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-stopped-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-team-continuity.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-update-server.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-user-environment.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-user-home.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-writer-wait.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/upgrade-writer-wait.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/verify-assistant-team.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/visualization-fixture-command.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/wait.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/window-attachment-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/windows-download-dialog.ps1` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/windows-network-diagnostics.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-component-publication.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-control-collaboration.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-desktop-startup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-home.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-log-startup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-missing-user-data.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workbench-schema-compatibility.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workspace-agent-setup.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workspace-attachment-evidence.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workspace-file-access-flow.mjs` | 需要 | workspace-attachments 的远端工作区外文件访问协议检查 |
| `wework/e2e/desktop/modules/workspace-file-chunks-flow.mjs` | 需要 | workspace-attachments 的远端分块传输协议断言，不单独计作桌面发起任务 |
| `wework/e2e/desktop/modules/workspace-flows.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workspace-git-review-flow.mjs` | 需要 | workspace-attachments 直接向 CLOUD_DEVICE_ID 发送 Git 命令，验证暂存与未暂存差异 |
| `wework/e2e/desktop/modules/workspace-review-refresh-flow.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/workspace-tab-return.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/modules/zip-fixtures.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/port-reservation.mjs` | 无需独立执行 | 为测试进程预留端口 |
| `wework/e2e/desktop/process-identity.mjs` | 无需独立执行 | 比对宿主进程身份以回收测试进程 |
| `wework/e2e/desktop/process-instance.mjs` | 无需独立执行 | 采集宿主进程实例标识 |
| `wework/e2e/desktop/process-lifecycle.mjs` | 无需独立执行 | 管理测试子进程生命周期并记录退出诊断 |
| `wework/e2e/desktop/process-output.mjs` | 无需独立执行 | 收集测试子进程输出并等待输出流关闭 |
| `wework/e2e/desktop/remote-device-extension.mjs` | 随设备接入故事 | 校验接入命令的后端地址、Socket 地址与设备端口，入口为 remote-device-onboarding |
| `wework/e2e/desktop/resource-budget-report.mjs` | 无需独立执行 | 采集 checkpoint 的数据库和 Redis 资源预算 |
| `wework/e2e/desktop/resource-usage.mjs` | 无需独立执行 | 计算数据库与 Redis 采样差值 |
| `wework/e2e/desktop/result-retention.mjs` | 无需独立执行 | 按运行活动保留测试结果 |
| `wework/e2e/desktop/run-checkpoints.mjs` | 无需独立执行 | 以 scope 选择并调度实际 checkpoint |
| `wework/e2e/desktop/run-with-keyring.sh` | 无需独立执行 | 为 Linux 测试进程创建独立密钥环 |
| `wework/e2e/desktop/run-with-openbox.sh` | 无需独立执行 | 为桌面进程提供隔离窗口管理器 |
| `wework/e2e/desktop/run-with-xvfb.sh` | 无需独立执行 | 提供隔离的 X 显示器及 Xauthority |
| `wework/e2e/desktop/runtime-im-questions-registration.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/scenario-loader.mjs` | 无需独立执行 | 装载场景模块并校验接口 |
| `wework/e2e/desktop/scenarios/app-upgrade.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/archived-fork-cleanup.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/archived-worktree-cleanup.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/async-turn-hooks.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/background-request-isolation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/browser-chrome-focus.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/browser-download-policy-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/browser-history-resume-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/browser-video-settings-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/bulk-worktree-archive.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/catalog-auto-compaction.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/claude-runtime.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/clipboard-history-image.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/clipboard-images-with-send.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/cloud-http-authorization.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/cloud-login-proxy.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/cloud-model-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/cloud-runtime-recovery.scenario.mjs` | 需要 | cloud-model-recovery 装配问答附件及云端恢复流程 |
| `wework/e2e/desktop/scenarios/codex-catalog-context.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-catalog-reasoning.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-cloud-config-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-invalid-launch-cwd.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-native-catalog.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-notification-isolation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/codex-responses-continuation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-agent-delegation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-app-queue-identity.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-board-move-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-delivery-editing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-exp.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-external-agents.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-human-round-resume.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-issue-assignment-activity.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-issue-comment-attachments.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-issue-mcp-comments.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-issue-task-discovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-local-agent-dispatch.scenario.mjs` | 需要 | 本地事项指派有远端对应故事 collaboration-remote-agent-dispatch，设备和 API 各自真实 |
| `wework/e2e/desktop/scenarios/collaboration-local-group-cancellation.scenario.mjs` | 需要 | 用户停止负责人规划，验证请求中断、事项动态和终态；对应远端小组场景尚缺相同的停止操作 |
| `wework/e2e/desktop/scenarios/collaboration-local-group-coordinate.scenario.mjs` | 需要 | 本地小组调度有远端对应故事 collaboration-remote-group-coordinate |
| `wework/e2e/desktop/scenarios/collaboration-local-status-automation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-milestones.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-personal-device-self-use.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-personal-issues.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-remote-agent-dispatch.scenario.mjs` | 需要 | 授权远端执行环境后指派事项，核对运行与完成记录的 runtimeDeviceId 以及独立工作目录 |
| `wework/e2e/desktop/scenarios/collaboration-remote-group-coordinate.scenario.mjs` | 需要 | 配置远端设备，指派协作小组，核对成员继续执行的设备 ID 和会话绑定 |
| `wework/e2e/desktop/scenarios/collaboration-runtime-reconciliation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-shared-core.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-template-app-device-routing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-template-offline-device-routing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-templates.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/collaboration-worktree-policy.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/component-update.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/computer-use.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/connection-observation-storage.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/connector-oauth.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/consecutive-questions.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/consecutive-task-archive.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/context-compaction.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/conversation-event-control-context.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/conversation-event-remote-docker.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/conversation-event-wakeup.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/conversation-mention.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/coordination-arrangements.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/coordination-dispatch-limit.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/coordination-history.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/coordination-runtime.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/desktop-device-identity.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/device-artifact-declaration.scenario.mjs` | 需要 | 基于设备 API 的任务保留独立下载断言。云端项目故事复用 runtimeArtifact.verify，实际在 Wework 发起任务、检查目标设备并打开产物 |
| `wework/e2e/desktop/scenarios/dots-closed-loops.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/dsh-owner-capture.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/embedded-browser-agent.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/executor-retry-status.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/executor-stream-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/follow-up-message-visibility.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-native-command.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-output-identity.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-overload-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-resume-route.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-state-sync.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-stopped-state.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/goal-stream-order.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/harness-apps.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/html-interactions.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/human-interactions.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/idle-executor-requests.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/idle-filesystem-io.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/inbox-command-approval.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/initial-goal-image.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/interaction-reminder-device-scope.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/interrupted-context-compaction.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/issue-human-handoff.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/issue-notification-read.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/issue-reference-open.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/loaded-compaction-profile.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/local-artifact-declaration.scenario.mjs` | 需要 | verify 校验真实声明命令生成的产物元数据、唯一引用卡、相对路径预览和重载恢复；云端复用同一验证函数 |
| `wework/e2e/desktop/scenarios/local-task-project-path-collision.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/local-terminal.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mcp-app-session-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mcp-apps.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mcp-discovery-network-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mcp-resume-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mobile-local-payload.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/mobile-worktrees.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/model-overload-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/model-sse-parsing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/native-guidance.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/native-lifecycle.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/ordinary-mcp-regression.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/paste-image-send.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/personal-native-matrix.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/platform-task-continuation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-account-auth.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-background-sync-isolation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-collaboration-composer-isolation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-development.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-installation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-legacy-upgrade.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-package-integrity-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-periodic-reconcile.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-runtime-path-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-runtime-route-refresh.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-toggle-persistence.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/plugin-uninstall-resilience.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/process-explorer-lifecycle.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-assignment-notification.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-automation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-coordination.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-coordinator-publication.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-create-people.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-member-overrides.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/project-space-tool-discovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/python-runtime.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/question-discussion.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/quota-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/release-package-startup.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/remote-task-access.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/remote-worktree-access.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/renderer-storage.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/reply-prediction-auth.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/reply-prediction-official.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/responses-api-gateway.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/responses-tool-compatibility.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/retained-upgrade-baseline.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/running-conversation-history.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/runtime-input-answer-persistence.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/runtime-load-performance.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/runtime-policy.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/runtime-task-queue.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/security-boundaries.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/serialized-calendar-arrangements.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-action-confirmation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-alternate-source.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-assignment-notifications.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-assignment-recovery.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-assignment-suite.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-automation-assignment.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-cli.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-cloud-default-entry.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-cloud-device.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-cloud.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-connections.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-context.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-controls.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-delegation-context.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-email.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-git.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-identities.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-issue-conversations.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-issue-delegation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-list-confirmation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-mcp.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-memory-learning.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-model-catalog.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-model-execution.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-model-interface.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-native-chat.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-notifications.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-onboarding-and-processing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-onboarding-skip.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-permissions.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-personal-task.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-plugin-bridge.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-processing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-profile-with-review.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-profile.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-role-delegation-cross-device.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-role-delegation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-scheduled-context.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-self-learning.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-sessions.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-shared-settings.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-sharing.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-teams.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-telemetry.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-welcome.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in-workspace.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/stand-in.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/startup-fault-isolation.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/streaming-subagent-guidance.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/streaming-text.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/subagent-command-approval.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/subagent-mcp-approval.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/system-pac.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/system-proxy.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/task-attachments.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/task-completion-notifications.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/task-share-as-issue.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/telemetry-policy.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/temporary-chat.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/transcript-sync.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/tray-lifecycle.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/tray-position.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/workbench-control.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/scenarios/workbench-mode.scenario.mjs` | 待审 | 需追踪执行入口、任务所属设备和最终断言 |
| `wework/e2e/desktop/support/cloud-restart-backend.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/support/mysql-helper.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/support/plugin-write-lease.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/support/registration-capabilities.py` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/desktop/task-flow.e2e.mjs` | 无需独立执行 | 桌面 E2E 进程入口，行为由 task-flow-main 分派 |
| `wework/e2e/desktop/upgrade-suite.mjs` | 无需独立执行 | 定义包升级和回滚验证范围及凭据保留判定 |
| `wework/e2e/desktop/upgrade-user-environment.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/upgrade-user-home.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/windows-owned-process-verification.mjs` | 无需独立执行 | 检查 Windows 测试进程所有权 |
| `wework/e2e/desktop/windows-owned-process.cs` | 无需独立执行 | Windows 测试进程的原生生命周期控制 |
| `wework/e2e/desktop/windows-owned-process.mjs` | 无需独立执行 | 组装 Windows 命令行并启动受管理的应用 |
| `wework/e2e/desktop/windows-owned-process.ps1` | 无需独立执行 | 在 Windows 测试宿主启动及记录应用进程 |
| `wework/e2e/desktop/xvfb-display.mjs` | 无需独立执行 | 为并行桌面测试分配 X 显示器 |
| `wework/e2e/desktop/xvfb-lifecycle.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/fixtures/wework-app.ts` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/tests/app-shell.spec.ts` | 无需 | 验证登录页和自动化 bridge |
| `wework/e2e/utils/mcp-app-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/utils/mcp-elicitation-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/utils/mock-connector-upstream-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/utils/mock-response-api-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/utils/mock-sites-upstream-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/e2e/utils/tool-details-mcp-server.mjs` | 随场景 | 夹具、协议服务或资源，由使用它的场景验证 |
| `wework/electron/src/host/e2e-application-name.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-application-name.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-dsh-release-redirect.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-dsh-release-redirect.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-filesystem-trace.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-inline-visualization.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-inline-visualization.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-keyboard.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-keyboard.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-mcp-discovery-fault.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-mcp-discovery-fault.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-media-preferences.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-media-preferences.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-renderer-cpu-profile.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-renderer-cpu-profile.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-runtime-request.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-runtime-request.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-window-focus.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-window-focus.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-window-policy.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-window-policy.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/e2e-window-size.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/e2e-window-size.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/electron/src/host/notification-reply-e2e.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/electron/src/host/notification-reply-e2e.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/plans/WEWORKC2FA61-351-electron-e2e-migration.md` | 无需独立执行 | 历史迁移清单 |
| `wework/scripts/build-desktop-e2e-client.mjs` | 无需独立执行 | 构建桌面 E2E 客户端 |
| `wework/scripts/desktop-e2e-client-bundle.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/scripts/desktop-e2e-inventory-codec.mjs` | 无需独立执行 | 解压测试接收的设备清单 |
| `wework/scripts/desktop-e2e-mobile-builders.mjs` | 无需独立执行 | 向桌面 runner 导出移动端请求构造器 |
| `wework/scripts/desktop-e2e-readiness.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/scripts/desktop-e2e-result-retention.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/scripts/electron-e2e-launch-arguments.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/scripts/lib/desktop-e2e-build.mjs` | 无需独立执行 | 定位并准备共享的桌面构建产物 |
| `wework/scripts/lib/desktop-e2e-build.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/archived-interaction-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/automation-initialization.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/automation-metrics-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/automation-runtime.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/automation.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/clipboard.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/clipboard.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/cloud-config-model-service.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/cloud-config-recovery-evidence.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/cloud-config-recovery-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/cloud-device-version-preparation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/cloud-identity-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/cloud-identity-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/cloud-runtime-recovery-evidence.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/codex-catalog-context.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/collaboration-board-filter-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/collaboration-exp-notification.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/collaboration-exp-team-settings.test.tsx` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/collaboration-responsive-identity.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/composer-network-isolation-flow.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/composer-network-isolation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/composer-submit-model-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/composer-submit-model-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/connector-account-switch.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/connector-authorization-isolation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/connector-authorization-isolation.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/connector-oauth-recovery.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/connector-oauth-scenario.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/conversation-rendering-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/conversation-rendering-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/current-session-context.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-cloud-environment.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-cloud-login.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-cloud-service-ports.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-command.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-computed-style.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-image.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-image.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-keyboard.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-keyboard.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-responsive-navigation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-select.test.tsx` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-select.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-control-value.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-wheel.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-control-wheel.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-history-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-host-event-delivery.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-host-event-delivery.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/desktop-model-fixture.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-model-selection.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-process-lifecycle.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-process-output.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-scenario-loader.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-smart-app-cookies.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-smart-app-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-stand-in-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/desktop-wire-client.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/electron-binary.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/element-frame-metrics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/element-frame-metrics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/element-visibility.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/element-visibility.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/embedded-browser-setup-model.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/file-fixture.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/file-fixture.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/harness-app-launch-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/harness-app-launch-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/harness-tool-result-order.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/idle-executor-requests.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/input-composition.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/interaction-dismiss-all-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/interaction-dismiss-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/interaction-time-verifier.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/issue-drawer-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/issue-human-interaction-acceptance.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/issue-notification-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/lifecycleTrace.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/local-harness-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/local-harness-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/local-model-catalog-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/local-model-catalog-readiness.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/marketplace-config-evidence.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/mcp-concurrent-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/mcp-tool-results.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/mcp-tool-selection.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-editor-fill.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-editor-fill.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/native-key-acknowledgement.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-key-acknowledgement.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/native-key-observation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-key-observation.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/native-model-fixtures.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-model-fixtures.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/native-terminal-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-terminal-diagnostics.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/native-terminal-paging.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/native-window-handoff-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/pending-interactions-tab-verifier.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/plugin-development-panel.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/plugin-regression-fixture.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/project-create-dialog-navigation.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/project-create-focus-indicator.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/python-download-gate.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/runtime-config.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/runtime-config.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/runtime-receipt-recovery.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/runtime-task-queue-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/runtime-transport-gates.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/runtime-transport-gates.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/scenario-progress.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/scroll-stability-sampler.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/scroll-stability-sampler.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/select-file.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/select-file.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/stand-in-connections-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-identities-protocol.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-identities-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-model-catalog.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-notification-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-personal-tool-identity.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-private-story-evidence.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/stand-in-weekly-settings-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/startup-splash-drag.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/template-role-bindings-readiness.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/tool-details-fixture-selection.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/upgrade-stopped-diagnostics.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/verification-control.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/verification-control.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/waitForDomChange.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/src/e2e/waitForDomChange.ts` | 随场景 | 应用自动化通道或宿主实现，由调用方场景确定执行器 |
| `wework/src/e2e/workbench-control-fixture.test.ts` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
