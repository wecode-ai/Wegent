---
sidebar_position: 86
---

# 桌面场景 I 至 P 的执行器核对

按 Git 跟踪的文件名首字母收录 48 个文件，包含被场景引用的模块。下表记录源码中的用户操作与断言；“未定位”表示此轮未找到同范围云端断言。运行通过情况需核对相应提交的 CI 日志。

| 文件（相对 wework/e2e/desktop/scenarios） | 执行归属、覆盖范围与缺口 |
| --- | --- |
| `idle-executor-requests.scenario.mjs` | 宿主负载。待机、切后台和重新加载时检查清单与请求突发，无新建云端任务操作。 |
| `idle-filesystem-io.scenario.mjs` | 宿主维护。测量启动日志保留和空闲临时图片清理的文件系统操作。 |
| `inbox-command-approval.scenario.mjs` | resilience 的 cloud-inbox-command-approval 从所选云端项目发送请求，在收件箱批准隔离文件删除，再打开原任务核对回复与请求身份，并向同一设备重发审批确认被拒绝。待三平台实跑。 |
| `initial-goal-image.scenario.mjs` | 对应 workspace-attachments，在选定云端项目复用该场景并检查首轮目标完成及设备任务索引。 |
| `interaction-reminder-device-scope.scenario.mjs` | 已有跨设备断言。createRemoteQuestion 与 createLocalQuestion 分别产生提醒，验证不重复并在远端 runtime 确认回答。 |
| `interrupted-context-compaction.mjs` | conversation-state 在所选云端项目中断自动压缩，重载后以摘要恢复，同一任务出现一次成功提示，模型共收到两次压缩请求。 云端路径待实跑。 |
| `issue-human-handoff.scenario.mjs` | 部分。远端协作指派有完成状态和任务绑定；尚未定位在远端受阻任务中填人工问题并核对收件箱移除的同组断言。 |
| `issue-notification-read.scenario.mjs` | 事项读取。检查通知已读标记与收件箱未读总数，无需生成任务。 |
| `issue-reference-open.scenario.mjs` | 事项导航。创建项目和事项、打开事项引用，没有模型请求或任务执行结果。 |
| `loaded-compaction-profile.mjs` | conversation-state 在恢复的云端线程切换原生模型，向目标设备发起压缩，断言压缩项 ID、实际模型和原线程 ID。 云端路径待实跑。 |
| `local-artifact-declaration.scenario.mjs` | 对应 device-artifact-declaration，共用交付物预览和字节检查，并检查实际设备及目录。 |
| `local-task-project-path-collision.scenario.mjs` | 本地场景核对同路径项目的索引顺序与任务归属。core-task-flow 重启后从同路径的云端项目行发起请求，核对云端执行器内的任务及目录，并展开两个项目，检查新任务只出现在云端项目中。 |
| `local-terminal.scenario.mjs` | 部分。cloud-worktree-tools 验证终端设备和任务目录；macOS 快捷键及本机 CLI 请求边界属于宿主。 |
| `mcp-app-session-regression.mjs` | conversation-state 在目标云端任务延迟旧应用初始化，检查旧原生会话释放而替换会话仍连接。 云端路径待实跑。 |
| `mcp-apps.scenario.mjs` | conversation-state 从云端项目调用真实 counter MCP，核对执行归属、调用 ID、应用资源、替换会话及离开任务后文档返回 404。文件中的下载、网络故障及冷重启后的草稿保留仍需云端实跑对照。 云端路径待实跑。 |
| `mcp-discovery-network-regression.mjs` | 部分。被阻止的资源加载和诊断是桌面行为；关联工具发现失败后原云端任务能否继续尚无同范围断言。 |
| `mcp-resume-recovery.scenario.mjs` | 缺失。延迟 MCP 服务恢复后新工作不重复重载，工具清单仅一项；未定位云端目标执行器对应断言。 |
| `mobile-local-payload.scenario.mjs` | 移动入口。检查原生线程、移动端继续提交及完成状态，非桌面用户发送。 |
| `mobile-worktrees.scenario.mjs` | 移动入口。工作树任务通过移动协议续写，核对线程和目录，桌面相邻行为见 cloud-worktree-tools。 |
| `model-overload-recovery.scenario.mjs` | resilience 在目标云端项目发起两项任务，验证过载恢复保留原工具输出且不重放、定时退避期间用户取消后不再发起模型请求。陈旧失败快照与恢复事件交错仍只在本地注入。待三平台实跑。 |
| `model-sse-parsing.scenario.mjs` | 对应 model-routing。云端矩阵和 verifyConversationStories 检查分块中文参数、工具输出、子任务回传与历史错误后新任务。 |
| `native-guidance.scenario.mjs` | 部分。conversation-state 在云端项目内发送引导并核对模型回复。cloud-settled-turn-guidance 等待该任务空闲，通过设备 RPC 向同一任务追加引导，断言 accepted 为 false 且错误码为 no_active_turn。目标自动续跑期间移除连接器能力后的引导仍缺同范围云端验证。 |
| `native-lifecycle.scenario.mjs` | 部分。claude-runtime 与 core-task-flow 覆盖真实完成和取消；本机命名 Home 及隔离 Home 的线程恢复、Windows 子进程所有权各有独立边界。 |
| `ordinary-mcp-regression.mjs` | conversation-state 在目标设备运行普通工具、禁用来源并重启 app-server，检查历史工具调用仍可读，继续调用失败且没有应用错误卡。 云端路径待实跑。 |
| `paste-image-send.scenario.mjs` | 对应 workspace-attachments。云端项目复用粘贴立即发送场景，实际模型请求收到图像并检查任务归属。 |
| `personal-native-matrix.scenario.mjs` | 部分。personalNativeMatrix 已按 profile.executionDeviceId 下发团队能力并验证执行；仅从文件名或 cloud 模型来源不能证明它落在指定远端设备。 |
| `platform-task-continuation.scenario.mjs` | 平台入口。通过设备会话 API 创建、订阅并继续三轮，目标为已连接 app device；与桌面云端 UI 主动发起任务分开统计。 |
| `plugin-account-auth.scenario.mjs` | 部分。plugin-account-auth-password 通过项目会话发起首次远端读取，检查设备、目录和账号；更新、撤销与离线刷新包含 API 夹具请求。 |
| `plugin-background-sync-isolation.scenario.mjs` | 设备状态。verifyHeldOtherAck 和 verifyOfflineOtherDevice 覆盖另一台设备离线与挂起时目标安装状态。 |
| `plugin-collaboration-composer-isolation.scenario.mjs` | 部分。安装插件在远端目录请求超时时仍可见；新增从所选云端项目创建任务并绑定事项，在协作输入框选择插件再发送，检查模型输入的插件引用、目标设备技能路径、面板回复和绑定任务归属。待实跑。 |
| `plugin-development.scenario.mjs` | 开发宿主。开发实例启动、HMR、检查控件与卸载属于本机插件开发；云端生成并发布插件项目见 plugin-workspace-publication。 |
| `plugin-installation.scenario.mjs` | 包管理。共享生命周期、个人版本发布、市场确认安装及删除验证账号与安装状态。 |
| `plugin-legacy-upgrade.scenario.mjs` | 部分。对历史包内容与迁移后插件命令会话作断言；重装历史插件后新增云端项目命令，读取远端交付物，验证 doctor 输出和原设备任务索引。历史数据迁移本身仍在原设备完成。待实跑。 |
| `plugin-package-integrity-recovery.scenario.mjs` | 包管理。损坏发布物保留唯一备份并恢复选定版本和更新策略。 |
| `plugin-periodic-reconcile.scenario.mjs` | 设备状态。verifyTargetRecovery 按实际 device_id 和 runtime_instance_id 核对周期同步恢复。 |
| `plugin-runtime-path-recovery.scenario.mjs` | 部分。恢复运行时路径后在本地项目发起实际插件命令，重装完成后在目标云端项目实际调用该版本的 business.sh，核对输出、设备、任务和工作目录。路径迁移本身在原设备进行。待实跑。 |
| `plugin-runtime-route-refresh.scenario.mjs` | 部分。校验更新与安装请求的设备路由；在本地项目检查输入框插件路由，新增在云端项目选择该插件并提交请求，核对原生输入引用、目标设备技能路径、回复及设备任务归属。待实跑。 |
| `plugin-toggle-persistence.scenario.mjs` | 设备设置。启停组件并重开后检查持久化状态与成员插件清单，独立于任务运行结果。 |
| `plugin-uninstall-resilience.scenario.mjs` | 包管理。按 checkpoint 检查安装卸载竞态、目录边界及原设备响应。远端错路由也有断言。 |
| `process-explorer-lifecycle.scenario.mjs` | 桌面宿主。进程浏览器隐藏时停止采样、显示后恢复，属于桌面窗口生命周期。 |
| `project-assignment-notification.scenario.mjs` | 部分。collaboration-remote-agent-dispatch 复用关联任务的焦点、设备和任务 ID 校验；人工评论不触发模型和通知读写属事项状态。 |
| `project-automation.scenario.mjs` | 配置保存。云端保存与本地原生操作故障隔离有断言；实际调度的远端执行见 collaboration-remote-agent-dispatch 的自动触发分支。 |
| `project-coordination.scenario.mjs` | 部分。项目协调者的绑定接管后 deviceId 变化已有验证；未定位从新接管设备运行任务并检查对应持久化线程的断言。 |
| `project-coordinator-publication.scenario.mjs` | collaboration-human-round-resume 在已创建的云端项目中打开协调者，选择远端设备并发送私有请求，从该设备 transcript 读取回答，提交公开结论并检查评论唯一、未发送草稿保留、未额外唤醒模型。预置私有记忆隔离由本地场景验证，云端新增流程待实跑。 |
| `project-create-people.scenario.mjs` | 项目创建。成员选择、滚动与键盘焦点及持久化成员列表，无任务派发。 |
| `project-member-overrides.scenario.mjs` | 权限配置。项目成员能力覆盖、作用域与恢复后的评论操作，无需创建执行器任务。 |
| `project-space-tool-discovery.scenario.mjs` | 同一检查点分别从本地和云端项目发送请求，核对私有描述按需读取、评论唯一写入、设备 ID 和工作目录。云端分支待实跑。 |
| `python-runtime.scenario.mjs` | 设备环境准备。下载审批、失败不循环和重启后不重复安装为宿主配置；插件 Python 聊天和 MCP 的同版本云端运行结果尚未定位。 |
