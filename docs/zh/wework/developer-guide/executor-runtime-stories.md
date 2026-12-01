---
sidebar_position: 81
---

# 运行时任务的执行器归属

下列共享流程由 Core 的 `task-flow-main.mjs` 和 Cloud 的 `cloud-checkpoint-flows.mjs` 调用。云端从已选设备的项目行创建任务。每次归属检查都比较工作台选中的设备、任务、目录和该设备返回的任务索引。路径相对 `wework/e2e/desktop/modules/`。

| 用户故事 | CI checkpoint | 断言入口 | 云端归属检查位置 |
| --- | --- | --- | --- |
| 在规划响应期间设置目标，继续当前任务 | goal-lifecycle | goal-flows.mjs / verifyBusyTurnGoalHandoff | 首轮规划运行时取得任务 ID |
| 在后台等待目标推进，返回查看未读进度 | goal-lifecycle | goal-flows.mjs / verifyActiveGoalIdleUnreadLifecycle | 初次目标请求创建任务行时 |
| 重开桌面工作台后继续云端目标 | goal-lifecycle | goal-flows.mjs / verifyCloudGoalRestartRecoveryLifecycle | 重启前验证目标任务，重开后检查原任务恢复 |
| 启用监督并查看同一任务的后续运行 | supervisor-lifecycle | goal-flows.mjs / verifyTaskSupervisorLifecycle | 创建监督任务时核对身份，后续读取执行器持久状态 |
| 在短对话里追问，再打开原讨论 | conversation-state | conversation-layout.mjs / verifyShortConversationLayout | 两轮请求完成后的原任务 |
| 新会话处理请求时切回已有会话 | conversation-state | conversation-layout.mjs / verifyShortConversationLayout | 切换前检查第二个运行任务 |
| 在长回答中查看和操作生成的图表 | conversation-state | conversation-diagrams.mjs / verifyConversationDiagrams | 图表请求完成后检查生成该回答的任务 |

这些检查覆盖源码入口。逐平台的真实运行结果以对应提交的 checkpoint 输出为准。独立的 `runtime-task-queue.scenario.mjs` 和 `model-sse-parsing.scenario.mjs` 均显式调用 `createSingleRootLocalProject`。上述会话恢复和队列测试不能证明这两个独立场景的各个断言已经在云端运行。
