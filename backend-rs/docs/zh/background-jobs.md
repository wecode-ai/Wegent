---
sidebar_position: 20
---

# Rust 后台任务与切换验证

`brz-schedule` 提供持久化执行、周期触发、重试、续跑、租约和协作退出。核心只依赖 provider 接口；Redis 实现位于独立的 `brz-schedule-redis` 包。Wegent 的任务注册、业务锁键、SQL、权限和外部服务协议留在本仓库。业务数据继续使用原 MySQL 表和 Redis 游标，不迁移 Celery 的内部状态机。

## 部署与执行范围

| 配置 | 默认 | 含义 |
| --- | --- | --- |
| `SCHEDULED_TASKS_ENABLED` | `true` | 调度全部已注册的周期与启动任务 |
| `EMBEDDED_CELERY_ENABLED` | `true` | 启动原生 worker，消费所有已注册类型 |
| `WEGENT_RS_RUNTIME_OBSERVATIONS_ENABLED` | `false` | 在选定的独立或嵌入式网关调度和 worker 进程中同时注册连接事件采集与投递作业 |
| `WEGENT_RS_JOBS_SHUTDOWN_GRACE_SECONDS` | `30` | 停止取任务后允许协作退出的时间 |

Rust 根据注册表启用任务，保留各业务自身的开关。两个开关均关闭时不启动任务运行时。Rust 不消费 Celery 队列。

每个启用调度的进程只为注册了定时计划的共享队列或独立队列启动调度器。启动任务直接提交，延迟任务到期后由 worker 认领。核对副本数时，按队列和角色统计存活进程的启动日志。日志中的轮询间隔是配置值，实际频率需结合同时段的 Redis 指标核对。

知识库任务继续由 Python 执行，包括 Code Wiki 定时更新和异常恢复。Rust 负责普通订阅和两个机器人任务。

事项评论事件清理 `stand_in_comment_retention` 默认作为原生作业启用，每分钟有界清理超过 30 天的事件记录，保留原评论、流序号和过期位置。

定时任务使用 UTC 持久化时间；Cron 显式配置时区。Python Beat 使用 UTC，项目自动化使用资源自身时区与 DOM/DOW Or；APScheduler 风格 Cron 使用 DOM/DOW And。原即时循环、首次运行延迟、开始期限及业务锁由应用注册，而非写入通用框架。

## 业务覆盖

以下是执行族，具体 kind 以 `background_jobs` 和内部注册函数为准，HTTP 路由归属由注册的方法和路径决定。

| 执行族 | 入口及验证重点 |
| --- | --- |
| 订阅 | due 扫描、执行任务；检查 Task/Workspace 创建、历史复用、执行记录、收件箱和完成通知 |
| 项目自动化 | due 扫描、incoming event、pending event、event subscription、managed execution；检查同一事件只产生一个 run、权限撤销、协作组和 runtime continuation |
| Robot 队列 | 5 秒扫描和开始期限；检查队列占位、撤权取消、过期 claim、长时间无输出、终态与 revision 投影。扫描领取取消请求后按请求年龄退避，前 1 分钟每 15 秒重试，之后到第 5 分钟每分钟重试，到第 1 小时每 5 分钟重试，此后每小时重试。收到确认前保留取消意图，只有终态才能释放执行占位。 |
| 视频/异步卡片 | provider job 创建、持久化轮询、取消、上传、Socket.IO、两阶段启动恢复；普通等待不消耗失败重试次数 |
| 插件镜像 | 每 6 小时同步明确启用的 upstream；检查 HTTPS/ZIP 安全、不可变版本、审核、最新版本和管理员下架状态 |
| 公共维护 | `repository_update`、`executor_cleanup`、`device_heartbeat_monitor`、`device_registration_retention`；检查缓存更新、归档先于删除、旧 Redis 游标和设备掉线处理 |
| 内部维护 | hourly unread、daily summary email、grading、orphan pod、cloud device/IP sync、OpenClaw token monitor；检查原功能开关、告警去重、归档、超时和内部服务协议 |

原 Python 的 managed Team queue 没有可达的服务端消费者；本迁移保留该边界，不额外构造消费路径。已有 Task 的 managed execution 仍按原任务入口执行。

## 排查设备未认领的任务

先检查启动日志 `Runtime queue refresh configuration`。设备从 Redis 就绪队列拉取任务。跨进程入队和重新派发需要调度器和工作进程运行 `robot_queue.refresh_ready`，或由已启用的 `app.tasks.robot_queue_tasks.scan_robot_queue` 执行刷新。显式配置作业列表时，请核对承担刷新职责的实例。

按 `execution_id` 对照 `Runtime dispatch ready` 和 `Queued Runtime execution claimed`。前者在派发目标变化且写入就绪队列后记录。需要查看重复派发受阻或拉取跳过的原因时，对 `robot::wake` 和 `socketio::device_pull` 相关模块启用 DEBUG。空队列拉取只能按设备关联。

## 数据与失败语义

业务表、Task/Subtask JSON、文档 generation、现有游标、取消标记和业务锁完整键保持兼容。Rust 原生任务存储使用独立命名空间 `wegent:rs:schedule:v1`。Python 任务继续进入原有 Celery 队列，Rust worker 不消费这些队列，也不解释 Celery 消息协议；Celery worker 不消费 Rust 原生任务存储。

执行至少一次。provider 的 owner token 保护确认与续租；业务锁通过独立 `LockProvider` 提供，token 比较后续租与释放。它不能撤销外部系统已经接受的副作用，因此仍需 SQL claim、generation、事件唯一身份及业务状态校验。Redis 连接错误会向运行时传播，不转为本地内存任务。

正常轮询通过 `ContinueAt` 保存下一次执行时间和输入。失败重试有独立预算。启动期限控制排队任务能否开始，整体执行超时沿用应用配置；常驻维护可不设置整体超时，但保留 HTTP 超时、业务锁续租和退出取消。停止时先停止生产与取任务，等待正在执行的任务协作退出，超出宽限期的 claim 不确认，由租约恢复。

## 手工验证与调度切换

1. 先停止 Python 中重叠的调度，启动 Rust worker。
2. 开启 Rust 调度，检查入队、执行与失败重试。
3. 停用时先关调度，等队列排空再关 worker。

## 验证方式

通用库通过共享 provider 契约、内存 provider、真实 Redis、运行时并发/退出和 Cron 测试。Wegent 的纯业务测试可运行 `cargo test --lib background_jobs`；隔离 MySQL 事务测试由 CI 显式运行，验证竞争 claim、generation、回滚、快照与项目 run 投影。

这些检查覆盖调度和持久化契约；真实 SMTP、IM、视频 provider、Kubernetes 和内部设备服务仍需按上表使用测试账号手工验证。

## 钉钉 Stream

混合部署由 Rust 网关启动钉钉 Stream。设置 `WEGENT_DINGTALK_STREAM_ENABLED=false` 后重启网关即可停用，未设置或设为 `true` 时默认开启。Python 保留钉钉实现，启动和管理端重启都不会拉起消费者。关闭 Rust 后也不会回切 Python。此开关独立于任务调度开关、定时通知和频道的 AI 卡片设置。

启动前确认 Redis 和 MySQL 可用。网关只启动已启用的钉钉频道，每 30 秒检查频道配置，停用频道后应不再重连。验证时可发送一条私聊命令，检查只有一次回复，然后关闭开关并重启，确认两个进程均不再消费。其他 IM 渠道仍由 Python 管理。
