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

云端队列优先级由 `cloud-worktree-queued-cancel` 验证。在同一设备占满一个执行槽后，用户连续提交两个任务，检查队列顺序，提升第二个任务并强制执行。测试等待该任务到达模型服务，同时确认另一个任务仍处于第一等待位，最后检查优先任务的回复并撤回等待任务。

`model-routing` 中的云端本地模型使用 Responses、Chat Completions 和 Anthropic 三种协议返回分块 SSE。测试在中文工具参数的 UTF-8 字节中间截断，交替使用三种行终止符，保留多行 data 和误导性的事件头。Responses 响应保持打开直到收到工具回传。工具实际写入包含中文标记的文件，矩阵对照产物内容、工具回传、云端设备与任务索引。同一 checkpoint 复用独立 SSE 场景，选择 Anthropic 模型，核对真实子代理收到任务并将结果返回父会话；再从云端项目发起 Responses 请求，触发缺失工具输出错误，点击恢复入口，在带原会话引用的新会话中继续。新旧任务 ID 必须不同，两者与委派会话均通过所选执行器的任务索引检查。

云端设备满载时，用户还能回到已完成的原任务提交追问，撤回第一条并强制启动第二条。检查取消后模型请求数不变，强制启动后队列面板消失，原设备与任务 ID 保持一致。提高目标设备并发后，另一个排队工作树任务自动启动并输出回复，实际工作目录随之创建。resilience 中已调序的三条追问在用户切到空会话后后台排空，重开原云端任务逐条检查轮次导航。
