---
sidebar_position: 81
---

# 协作与事项执行器 E2E 核对

入口位于 `wework/e2e/desktop/scenarios/`。下表按场景记录核对范围，同一场景可以同时验证客户端交互、服务端配置和执行器任务。CI 成功和设备归属应结合执行记录分别核实。

| 场景入口 | 用户动作与设备验证范围 |
| --- | --- |
| `collaboration-agent-delegation.scenario.mjs` | 智能体递归委派，需核对实际接单设备与上下级执行记录 |
| `collaboration-app-queue-identity.scenario.mjs` | 应用队列中任务的身份与状态，需验证领取者及重复执行 |
| `collaboration-board-move-recovery.scenario.mjs` | 看板移卡失败与恢复，独立于执行设备 |
| `collaboration-delivery-editing.scenario.mjs` | 编辑交付物，需区分事项附件和运行设备上的输出文件 |
| `collaboration-exp.scenario.mjs` | 实验入口、通知与私信布局，视口断言独立于设备；从入口发起的任务另行核对 |
| `collaboration-external-agents.scenario.mjs` | 外部智能体的回复协议，不能计为 Wework 云端执行 |
| `collaboration-human-round-resume.scenario.mjs` | 人工回复后负责人在原会话继续，检查原任务与远端设备 |
| `collaboration-issue-assignment-activity.scenario.mjs` | 指派回执、评论指派和网页链接，回执本身不能证明任务已运行 |
| `collaboration-issue-comment-attachments.scenario.mjs` | 事项评论上传附件、清空输入框，上传端为事项服务 |
| `collaboration-issue-mcp-comments.scenario.mjs` | MCP 评论与通知，需要核对操作作用域；协议断言不证明执行位置 |
| `collaboration-issue-task-discovery.scenario.mjs` | 从事项查找本地任务、转移记录，需验证远端来源与目标关联 |
| `collaboration-local-agent-dispatch.scenario.mjs` | 项目指派单智能体，检查执行动态与指派恢复；远端对照 remote-agent-dispatch |
| `collaboration-local-group-cancellation.scenario.mjs` | 在规划中停止本地小组，远端对照 remote-group-coordinate |
| `collaboration-local-group-coordinate.scenario.mjs` | 本地负责人委派两个成员并查看执行，远端对照 remote-group-coordinate |
| `collaboration-local-status-automation.scenario.mjs` | 规则触发本地任务，远端对照 remote-agent-dispatch 的 auto 规则；需逐触发条件对照 |
| `collaboration-milestones.scenario.mjs` | 里程碑布局、表单与进度，不要求另在远端运行任务 |
| `collaboration-personal-device-self-use.scenario.mjs` | 个人设备自用与归属，核对当前设备身份约束 |
| `collaboration-personal-issues.scenario.mjs` | 个人事项的编辑、子事项与冲突恢复，关联任务动作与展示需分别核对 |
| `collaboration-remote-agent-dispatch.scenario.mjs` | 初始化配置、指派、自动触发、手动运行并追问，核对任务绑定与目标设备 |
| `collaboration-remote-group-coordinate.scenario.mjs` | 负责人派发、成员协作、人工决策并继续原任务、停止小组，核对负责人和成员执行身份 |
| `collaboration-runtime-reconciliation.scenario.mjs` | 刷新和重连后持久化任务与活动状态，区分过期终态和当前任务 |
| `collaboration-shared-core.scenario.mjs` | 共享协作、设备清理与本地项目导入，需区分设置断言与执行断言 |
| `collaboration-template-app-device-routing.scenario.mjs` | 模板选择当前设备并编辑项目智能体，选择设备不证明实际执行 |
| `collaboration-template-offline-device-routing.scenario.mjs` | 离线设备恢复后重新路由，核对恢复到的设备及任务 |
| `collaboration-templates.scenario.mjs` | 模板创建规则、删除与权限，服务端配置独立于执行位置 |
| `collaboration-worktree-policy.scenario.mjs` | 按项目策略分配工作树并运行智能体，需要同类远端协作任务的工作目录与提交证据 |
| `issue-human-handoff.scenario.mjs` | 任务向人提问，用户作答后会话继续；布局断言独立于执行位置 |
| `issue-notification-read.scenario.mjs` | 事项通知的已读状态，未涉及实际任务执行 |
| `issue-reference-open.scenario.mjs` | 从引用打开事项详情，导航独立于执行位置 |
| `plugin-collaboration-composer-isolation.scenario.mjs` | 工作台插件选择与事项输入框隔离，需区分编辑器状态和实际模型请求 |
| `project-space-tool-discovery.scenario.mjs` | 在会话中发现项目工具，需核对会话执行身份与权限 |
| `stand-in-issue-conversations.scenario.mjs` | 助手会话与事项指派独立，角色切换后核对设备和原会话 |
| `stand-in-issue-delegation.scenario.mjs` | 由助手委派事项，需核对被指派智能体及后续实际任务 |
| `task-share-as-issue.scenario.mjs` | 将已有会话分享为事项并保留附件，需核对被分享任务的设备 |

## 远端执行与任务转移

`collaboration-remote-agent-dispatch` 复用已接入的设备和项目，在环境设置中选择 Git 工作树并初始化仓库后，从看板新建事项、指派项目智能体，核对以下相互关联的结果。

- 父智能体通过原生工具启动子智能体，取得其完成消息后在事项中报告结果。动态保留最终回复和子任务隐私，事项只有一条已完成的父执行，设备 ID 和任务 ID 均在远端任务索引中验证。模型服务与本地主动委派场景共用。
- 该任务使用独立工作树，工作目录与准备环境不同，实际 HEAD 等于所选仓库的提交。
- 用户创建另一条指派给自己的事项，在个人主页通过任务 ID 搜索并选择该设备上的任务。绑定记录保留设备 ID 和原任务 ID，重复关联按钮消失，回到看板后绑定仍在。复用本地关联测试的键盘和焦点断言。

`collaboration-issue-task-discovery` 的人工协助另有当前计算机约束。`runAssistance` 先将项目关联到另一台安装实例，仍要求协助运行在当前计算机。跨设备关联已有任务由上面的发现和绑定流程验证。
