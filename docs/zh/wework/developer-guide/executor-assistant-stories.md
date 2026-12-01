---
sidebar_position: 82
---

# 助手场景逐文件复核

用户会话从 Wework 输入框发送，设备验证依据目标执行器返回的任务、线程及轮次。表中的适用性表示应检查的范围。独立场景由 Cloud 分片调度以及后台 RPC 创建任务均不足以证明从云端设备发起了用户操作。

| 桌面场景文件 | 云端适用范围 | 行为 |
| --- | --- | --- |
| `stand-in-action-confirmation.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 处理需要用户确认的操作 |
| `stand-in-alternate-source.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 安装指定来源的连接依赖并验证资源 |
| `stand-in-assignment-notifications.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 重指派、归档通知与执行状态 |
| `stand-in-assignment-recovery.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 恢复中断指派和孤立任务 |
| `stand-in-assignment-suite.scenario.mjs` | 随组合入口核对各子场景 | 组合指派、自动化、隔离及任务读取期间积压处理 |
| `stand-in-automation-assignment.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 自动规则触发指派 |
| `stand-in-cli.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | CLI 插件协议访问、权限和故障恢复 |
| `stand-in-cloud-default-entry.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 从默认入口选择账号设备并发起会话 |
| `stand-in-cloud-device.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 分别从两端发送、停止与重开角色对话；核对执行器线程、轮次及重开后的回复顺序与设备隔离 |
| `stand-in-cloud.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 在项目助手中接收远端指派并检查回执 |
| `stand-in-connections.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 编辑连接并检查群聊范围和会话设置 |
| `stand-in-context.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 对话的记忆检索和上下文；源码含 RPC 建立任务 |
| `stand-in-controls.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 通过工作台操作项目助手 |
| `stand-in-delegation-context.scenario.mjs` | 随组合入口核对各子场景 | 复用模型界面并检查执行上下文 |
| `stand-in-email.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 助手访问邮箱并产生处理活动 |
| `stand-in-git.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 选择 Git 连接资源和设备 |
| `stand-in-identities.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 身份入口与本地设备恢复 |
| `stand-in-issue-conversations.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 事项指派独立于助手会话，角色变更后核对设备 |
| `stand-in-issue-delegation.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 向项目智能体委派事项 |
| `stand-in-list-confirmation.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 在活动列表处理确认请求 |
| `stand-in-mcp.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | MCP 连接依赖授权拒绝及恢复 |
| `stand-in-memory-learning.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 查看并处理助手学习记忆 |
| `stand-in-model-catalog.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 设置中选择模型目录 |
| `stand-in-model-execution.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 设置执行模型并观察模型恢复 |
| `stand-in-model-interface.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 设置模型及执行界面 |
| `stand-in-native-chat.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 原生委派及并行追问的消息归属；双端回复顺序在 cloud-device 中验证 |
| `stand-in-notifications.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 通知进入任务后从会话追问 |
| `stand-in-onboarding-and-processing.scenario.mjs` | 随组合入口核对各子场景 | 依次运行跳过引导和处理流程 |
| `stand-in-onboarding-skip.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 跳过引导后选择角色模型发起会话 |
| `stand-in-permissions.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 协作项目角色与操作权限 |
| `stand-in-personal-task.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 从助手创建个人任务并检查完成 |
| `stand-in-plugin-bridge.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 向助手派发产品事件，检查任务上下文与资源范围 |
| `stand-in-processing.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 启用处理并验证排队指派回执 |
| `stand-in-profile-with-review.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 引导示例、连接入口和日历审阅模板 |
| `stand-in-profile.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 在聊天中读取助手记忆 |
| `stand-in-role-delegation-cross-device.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 不同设备角色间交接委派 |
| `stand-in-role-delegation.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 角色间委派并核对执行记录 |
| `stand-in-scheduled-context.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 定时运行的智能体和上下文 |
| `stand-in-self-learning.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 生成学习报告并检查持久化记忆 |
| `stand-in-sessions.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 切换助手会话 |
| `stand-in-shared-settings.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 切换角色查看共享设置 |
| `stand-in-sharing.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 管理共享资源 |
| `stand-in-teams.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 管理助手团队 |
| `stand-in-telemetry.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 检查助手活动遥测 |
| `stand-in-welcome.scenario.mjs` | 按设备验证设置或插件能力，独立于提交任务 | 通过欢迎页添加助手角色 |
| `stand-in-workspace.scenario.mjs` | 用户会话或受托任务需要云端归属断言 | 从项目事项进入助手并返回工作台 |

## 云端角色会话执行证据

在 stand-in-cloud-device 中，用户打开已绑定云端设备的角色并启动原生子代理。子代理请求保持运行时，用户发送第二句话，收到确认后再释放真实子代理流；随后从远端执行器核对父任务回复、会话线程和完成状态。

跨会话检索使用同一设备上的独立源任务准备带编号的事实，用户在角色输入框提交查询。模型收到的上下文必须包含事实和源任务 ID，真实 search_context 工具结果还须包含同一任务的原文，最终回复从云端角色任务的 transcript 读取。
