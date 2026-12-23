---
sidebar_position: 35
---

# Wework 协作执行与授权

项目智能体绑定、智能体资源所有者、任务指派人和执行设备所有者是不同身份。
共享空间中的智能体可以被项目成员使用；这不授予成员修改原始 Team、Bot 或模型凭据的权限。

```mermaid
flowchart LR
  Selection[已有资源或新建智能体] --> Binding[项目智能体绑定]
  Binding --> Access[项目所属空间的有效资源授权]
  Access --> Compile[按 Team 所有者解析 Bot、Ghost 和 Shell]
  Compile --> Queue[持久化执行队列]
  Queue --> Managed[原生托管作业与授权校验]
  Managed --> Task[真实 Backend Task]
  Task --> Activity[同事务绑定共享活动节点]
  Activity --> Status
  Queue --> Routing[重新检查环境授权、模型能力和 Issue 设备绑定]
  Routing --> Wake[向实际设备所有者发送唤醒]
  Wake --> Pull[设备领取任务]
  Poll[默认每 5 秒轮询] --> Pull
  Pull --> Accept[Runtime 确认接收]
  Accept --> Status[运行状态和结果]
```

## 资源和编辑权限

- 项目内使用空间共享 Team 必须匹配项目所属空间中的有效授权；移出空间后不再通过该授权解析。
- Team 的子资源使用 Team 所有者身份解析。执行所用模型仍按执行者能力检查，不能借共享 Team 读取他人的私有模型凭据。
- 服务端返回 `can_edit`。个人 Team 仅所有者可编辑；群组 Team 使用群组 Developer 权限；项目管理角色不代替资源编辑权限。
- 本地资源没有 Team ID。已有智能体选择器使用资源提供的 `project_binding_input`，保留本地执行配置，不能编造 Team 关联。
- 本地资源目录负责确保“当前设备智能体”存在；项目添加入口同时提供已有智能体选择和新建操作。

## 任务领取

Wegent 托管 Issue 执行使用默认启用的原生作业 `wegent.managed_issue.scan` 和 `wegent.managed_issue.execute`。扫描按队列轮询周期运行，通过独立分布式锁创建真实 Task；执行前及状态投影继续校验当前授权。该链路不依赖可选的 Python 作业迁移开关。独立服务入口注册这两个作业。负责托管执行的嵌入式应用需通过 `Application::with_background_jobs` 调用 `register_managed_issues`。调度和嵌入式 worker 的现有开关仍然有效。

Executor 任务入队提交后，Rust 将执行 ID 按优先级和入队顺序写入目标设备的 Redis 有序集合。轮询最多检查八条候选，领取事务复查当前授权和执行占用。原生作业 `robot_queue.refresh_ready` 通过 MySQL 到期索引分批处理尚未领取的执行，包括旧写入路径和 Redis 写入失败的任务。项目设备池可改派给符合条件的在线设备，固定设备继续使用配置的目标。部署若显式设置 `WEGENT_RS_JOB_ALLOWLIST`，需要在调度器和 worker 上加入 `robot_queue.refresh_ready`。

普通指派无需填写额外提示词：托管 Task 使用统一的项目、Issue 与执行编号引用，附加指令和续聊评论保留为补充正文。每个 Task 轮次通过可续租的执行锁保护；进程在提交 `RUNNING` 后中断，持久化作业重新投递时可恢复同一轮次，不能仅凭 `RUNNING` 跳过。HTTP Executor 复用自动流水线的轮次幂等键，Chat 消费者恢复前清理旧流缓存并保留终态恢复；终态和身份不匹配的轮次不会重新派发。

视频和研究类轮询任务在外部提交前持久化交接记录。已保存视频任务 ID 的轮次由现有视频轮询恢复；交接中断且没有可恢复任务 ID 时，执行明确失败并说明接收结果未知，不会自动再次提交给不支持请求去重的提供方。

服务端托管 Task 使用 `frontend` 来源，与返回的 `/chat?taskId=...` 入口及默认 Task 读取 API 一致。项目来源继续由 `project_automation` 和绑定标签记录，不以桌面来源过滤隔离这类服务端会话。

托管 Task 与共享活动节点在同一事务中绑定。普通指派没有现成评论或自动化活动时，按执行编号创建唯一节点；已有活动直接复用。终态投影按稳定编号找到节点，不受最近消息窗口影响，后续回复通过该节点继续同一 Task。托管节点不伪造设备地址。

设备领取仍由持久化队列、原子认领和 Runtime 接收确认控制。唤醒通知只提示有工作，不携带任务，也不证明任务已经启动。
路由任务向满足当前授权、模型和 Issue 绑定的设备发送通知，并使用设备所有者的连接身份。
`LOCAL_RUNTIME_WORK_POLL_INTERVAL` 可覆盖默认 5 秒间隔；连接恢复和通知仍触发立即领取。

Runtime 运行态和终态事件在写回前都锁定并刷新同一执行记录，按“执行 → 活动”顺序更新投影。接收确认或租约更新不能使已经收到的 `response.created` 因旧版本而丢失；设备与所有者匹配、事件序列单调性和终态保护保持不变。

## 助理接单身份

普通人工分配的 `human_task_binding.assignmentId` 是 Issue 分配事件 ID。
协作轮次中的该字段是负责人分配的成员任务 ID；额外的 `issueAssignmentId`
指向当前 Issue 分配事件。Executor 必须使用后者验证当前分配及写入接收回执，
并在任务绑定元数据中保存为 `issue_assignment_id`，保留原有成员任务 ID 供轮次汇总使用。
接收回执仍要求当前接收人、本人设备及本人任务绑定全部匹配。

通知尚无执行任务时，手动交给助理省略助理 ID，由 Executor 选择已连接该项目的身份，
不能假定身份名为 `default`。普通重新转派产生新的分配事件及独立助理任务。
CI 的 `stand-in-assignment-notifications` 套件同时验证通知触发、手动接单、
处理完成后转派回来，以及轮次任务接收回执。

## 负责人状态决策

服务端在负责人提交状态前锁定并刷新当前执行记录。Issue 状态、执行完成状态和负责人评论在同一事务中提交。完成写入遇到版本冲突时，服务端回滚事务并返回 `409`。版本刷新、冲突回滚和使用同一幂等键恢复均有回归测试。

## 验证场景

1. 项目 Maintainer 使用其他成员加入空间的智能体，能建立绑定；全局资源详情和编辑权限保持原有边界。
2. 撤销空间 Team 授权后，项目成员不能通过个人权限绕过项目资源授权。
3. 共享设备的所有者与指派人不同时，唤醒到达设备所有者；撤销环境授权后不再通知该设备。
4. 只修改 Bot 路由配置，不修改名称或 Shell，仍可保存且保持资源身份。
5. 本地项目可以从已有资源添加“当前设备智能体”，并且不会生成假的 Team ID。

针对性单元和 API 测试覆盖以上规则。桌面回归沿现有 `collaboration-local-agent-dispatch` 场景进入 CI；本地仅在明确要求时运行 E2E 或 `ai:verify`。
