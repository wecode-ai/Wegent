---
sidebar_position: 80
---

# Wework 执行器 E2E 逐文件审计

以 Git 跟踪的文件为范围，覆盖桌面场景、共享流程、Playwright、Bombadil、应用自动化、测试协议与构建支持。使用 `node wework/scripts/desktop-executor-coverage.mjs` 从当前提交重新列出路径、checkpoint 和 CI 归属。每次新增或重命名文件都应在下表记录判断；新增任务断言还需指出设备选择、真实执行结果和所属 CI 入口。复用同一断言时分别验证本地与云端执行器上的任务。

下表的“随场景”表示文件本身没有独立运行要求。分片注册不证明远端任务执行。逐文件判断描述云端验证的适用性；涉及多种行为的模块还须逐条核对用户故事和真实执行结果。

## 已追踪到执行断言的用户故事

下面记录代码能验证的行为。CI 执行结果需要对应提交的 checkpoint 日志。每行按一个可单独描述的用户目标计一例，执行入口相对 `wework/e2e/desktop/`。使用 `node wework/scripts/desktop-executor-coverage.mjs --by-file > /dev/null` 可按入口文件比较本地与云端的故事数，并查看两侧去重文件总数。同一入口可覆盖多个故事；“待核对”表示尚未定位对应验收断言。该表仍在扩充。

| 用户目标 | 在 Wework 中的操作 | 执行归属和结果的证据 | CI checkpoint | 本地执行入口 | 云端执行入口 |
| --- | --- | --- | --- | --- | --- |
| 从个人会话发现项目、读取私有事项并评论 | 分别从本地和所选云端设备的项目发送同一请求，发现工具后读取事项并提交评论 | 模型初始上下文不含私有描述；检查两次未绑定上下文、工具实际读回描述、评论只写入一次，并在远端任务索引核对工作目录 | project-space-tool-discovery | `scenarios/project-space-tool-discovery.scenario.mjs` | `scenarios/project-space-tool-discovery.scenario.mjs` |
| 从收件箱批准云端命令 | 打开收件箱处理命令审批，再打开原任务 | 核对目标文件已删除、审批请求身份保留、重复审批被拒 | resilience | `scenarios/inbox-command-approval.scenario.mjs` | `scenarios/inbox-command-approval.scenario.mjs` |
| 模型过载后继续已完成的工具工作 | 等待过载退避后恢复回答 | 检查工具输出保留、原工作只执行一次 | resilience | `scenarios/model-overload-recovery.scenario.mjs` | `scenarios/model-overload-recovery.scenario.mjs` |
| 在过载退避期间取消请求 | 在重试等待期间取消云端任务 | 检查原任务结束并且模型没有收到下一次请求 | resilience | `scenarios/model-overload-recovery.scenario.mjs` | `scenarios/model-overload-recovery.scenario.mjs` |
| 归档助手角色会话后开始独立会话并恢复旧会话 | 从助手入口重开，验证历史后继续旧任务 | 分别核对任务、线程及两端的消息隔离 | stand-in-cloud-device | `scenarios/stand-in-sessions.scenario.mjs` | `modules/stand-in-cloud-archive.mjs` |
| 压缩中断后继续对话 | 重新打开原任务，检查恢复提示和摘要 | 复用场景的验收断言，运行结果见对应提交的分片日志 | conversation-state | `scenarios/interrupted-context-compaction.mjs` | `scenarios/interrupted-context-compaction.mjs` |
| 在已载入线程中更换模型再压缩 | 从原任务触发压缩，核对线程、模型和压缩项 | 复用场景的验收断言，运行结果见对应提交的分片日志 | conversation-state | `scenarios/loaded-compaction-profile.mjs` | `scenarios/loaded-compaction-profile.mjs` |
| 替换 MCP 应用会话后继续使用新会话 | 打开工具应用并替换会话，检查旧会话释放与新连接 | 复用场景的验收断言，运行结果见对应提交的分片日志 | conversation-state | `scenarios/mcp-app-session-regression.mjs` | `scenarios/mcp-app-session-regression.mjs` |
| 普通 MCP 服务移除后再打开历史任务 | 验证工具发现和移除后的历史状态 | 复用场景的验收断言，运行结果见对应提交的分片日志 | conversation-state | `scenarios/ordinary-mcp-regression.mjs` | `scenarios/ordinary-mcp-regression.mjs` |
| 插件路径恢复后执行实际命令 | 在项目会话运行插件的业务命令并核对输出 | 复用场景的验收断言，运行结果见对应提交的分片日志 | plugin-runtime-path-recovery | `scenarios/plugin-runtime-path-recovery.scenario.mjs` | `scenarios/plugin-runtime-path-recovery.scenario.mjs` |
| 升级旧插件后继续调用命令 | 重装后调用 doctor，检查结果和设备任务归属 | 复用场景的验收断言，运行结果见对应提交的分片日志 | plugin-legacy-upgrade | `scenarios/plugin-legacy-upgrade.scenario.mjs` | `scenarios/plugin-legacy-upgrade.scenario.mjs` |
| 刷新设备路由后调用已选插件 | 从输入框选择插件并发送消息，核对目标执行器任务 | 复用场景的验收断言，运行结果见对应提交的分片日志 | plugin-runtime-route-refresh | `scenarios/plugin-runtime-route-refresh.scenario.mjs` | `scenarios/plugin-runtime-route-refresh.scenario.mjs` |
| 在事项协作输入框调用插件 | 从原事项发送插件请求并核对实际设备 | 复用场景的验收断言，运行结果见对应提交的分片日志 | plugin-collaboration-composer-isolation | `scenarios/plugin-collaboration-composer-isolation.scenario.mjs` | `scenarios/plugin-collaboration-composer-isolation.scenario.mjs` |
| 在私有实验会话中明确发布结论 | 从云端项目发送，关联事项，在私有会话填写草稿并发布 | 云端设备任务可读，公开评论仅一条，草稿与原文均保持私有 | collaboration-exp | `scenarios/collaboration-exp.scenario.mjs` | `scenarios/collaboration-exp.scenario.mjs` |
| 从协调者私有会话发布项目结论 | 选择远端设备，向协调者提交请求，在发布面板选择原事项 | 核对远端会话、公开评论及私有草稿，发布没有新增模型轮次 | collaboration-human-round-resume | `scenarios/project-coordinator-publication.scenario.mjs` | `scenarios/collaboration-human-round-resume.scenario.mjs` |
| 查看子代理独立会话 | 打开子代理面板并阅读其回复 | 核对父子会话内容隔离及任务设备 | model-routing | `scenarios/model-sse-parsing.scenario.mjs` | `scenarios/model-sse-parsing.scenario.mjs` |
| 模型故障后读取回复建议 | 恢复会话后等待回复建议 | 核对预测请求鉴权、台前任务及目标设备的持久线程 | model-routing | `scenarios/reply-prediction-auth.scenario.mjs` | `scenarios/model-sse-parsing.scenario.mjs` |
| 第一次接入一台远端机器并让它创建文件 | 在设备设置中添加设备，复制接入命令，等待新设备在线，在该设备创建文件夹项目，发送创建文件的请求，再追问 | 测试用命令中的 ID 和凭据启动真实执行器。工作台任务的 deviceId 等于新生成的 ID，工作区路径匹配，目标文件内容正确。追问后校验设备身份请求 | remote-device-onboarding | 云端专属 | `modules/desktop-build-flows.mjs` |
| 在写文件的过程中排队一条追问，又决定取消 | 打开云端项目并发送请求，回复尚在流式输出时提交追问，切到另一会话，再切回取消排队 | 其他会话不显示源队列，返回原任务后队列项仍在，取消后消失；首轮工具输出及写入文件已核验 | core-task-flow | `modules/task-flow-main.mjs` | `modules/desktop-build-flows.mjs` |
| 继续已有的云端对话并读回两轮消息 | 在原任务中追问，回复期间离开并返回，结束后再次切换和返回 | 原会话恢复首轮与追问的用户和助手消息，逐项核对顺序及出现次数 | core-task-flow | `modules/task-flow-main.mjs` | `modules/desktop-build-flows.mjs` |
| 从一条已完成的回复派生任务，独立探索另一方案 | 在云端项目选择源回复的派生按钮，在新会话发送请求，再打开源会话 | 从目标执行器的任务索引检查父任务 ID 与工作目录，派生会话收到回复，源会话没有派生消息 | core-task-flow | `modules/task-flow-main.mjs` | `modules/desktop-build-flows.mjs` |
| 从同一分支并行处理两个任务 | 选中远端设备、目录和起始分支，分别发起两个工作树任务 | 两个工作树的 HEAD 均为所选提交，目录及标记文件隔离，远端 runtime 日志记录各自的 cwd | cloud-worktree-create | `scenarios/bulk-worktree-archive.scenario.mjs` | `modules/cloud-worktree-flows.mjs` |
| 撤回还没轮到的云端工作树任务 | 在已占满执行槽的云端设备上发起第二个任务，看到排队后归档取消 | 该任务 ID 的远端索引标记已归档，取消前后均无模型调用、工作树目录或容器目录 | cloud-worktree-queued-cancel | `scenarios/runtime-task-queue.scenario.mjs` | `modules/cloud-worktree-flows.mjs` |
| 查看云端任务改动的文件并在相同目录使用终端 | 在远端工作树任务打开文件、Git 面板和终端 | 目标设备记录的终端目录等于任务的工作树，文件面板与 Git 面板展示该工作树专属的变更 | cloud-worktree-tools | `scenarios/bulk-worktree-archive.scenario.mjs` | `modules/cloud-worktree-flows.mjs` |
| 归档后恢复尚有本地改动的云端工作树 | 归档运行中的任务，撤销后再归档，从归档设置恢复 | 远端工作树记录包含快照引用和提交，恢复后的标记文件内容与归档前一致 | cloud-worktree-archive-restore | `scenarios/bulk-worktree-archive.scenario.mjs` | `modules/cloud-worktree-flows.mjs` |
| 请求云端执行器制订计划，稍后切回查看 | 在原云端任务选择计划模式、提交请求，离开会话，待响应完成后重新打开 | 核对新请求的执行设备 ID 和恢复后的原任务 ID，检查计划步骤显示在计划卡片中 | core-task-flow | `modules/task-flow-main.mjs` | `modules/desktop-build-flows.mjs` |
| 将项目事项分配给远端智能体 | 等待远端设备在线，建立云端项目并配置执行环境，创建智能体后指派事项 | 运行和完成记录的 runtimeDeviceId 对应所选设备，同一事项进入待审，工作区与运行任务 ID 均已持久化 | collaboration-remote-agent-dispatch | `scenarios/collaboration-local-agent-dispatch.scenario.mjs` | `scenarios/collaboration-remote-agent-dispatch.scenario.mjs` |
| 在云端项目里让小组协作并继续成员会话 | 为项目配置远端执行环境，创建小组并指派事项，打开执行记录回复成员 | 检查成员执行的设备 ID，回复后核对会话绑定与成员任务记录 | collaboration-remote-group-coordinate | `scenarios/collaboration-local-group-coordinate.scenario.mjs` | `scenarios/collaboration-remote-group-coordinate.scenario.mjs` |
| 在云端项目中生成并查看交付文件 | 打开云端项目，发送生成文件请求，点击会话里的文件引用，重载窗口再打开产物卡片 | 同一本地断言核对声明元数据、唯一卡片、预览与源码，云端额外核对当前任务设备及工作目录 | device-artifact-declaration | `scenarios/local-artifact-declaration.scenario.mjs` | `scenarios/device-artifact-declaration.scenario.mjs` |
| 粘贴图片后立即发送 | 在云端项目打开新会话，粘贴 PNG 后直接按回车 | 从模型收到的本轮用户消息检查图像，再以界面任务 ID 从目标设备读取任务并核对目录 | workspace-attachments | `scenarios/paste-image-send.scenario.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 带图发起目标并在首轮完成 | 在云端项目开启目标模式，输入目标并粘贴 PNG 后发送 | 模型收到一次原图，完成工具与首次请求共用原生 turn ID，桌面目标结束；在指定设备读取该任务 | workspace-attachments | `scenarios/initial-goal-image.scenario.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 在本机和云端分别继续助手工作 | 选择执行设备并发起、停止、重开对应会话 | 本地和远端分别验证任务、线程和停止结果，重开后检查原线程继续工作 | stand-in-cloud-device | `scenarios/stand-in-cloud-device.scenario.mjs` | `scenarios/stand-in-cloud-device.scenario.mjs` |
| 在负责人规划期间停止协作小组 | 在已绑定远端执行器的项目新建事项，指派小组，从事项的关联任务打开运行中的会话并停止回复 | 指派记录绑定远端设备，模型请求断开，面板显示停止，原执行记录进入取消状态，事项保持进行中 | collaboration-remote-group-coordinate | `scenarios/collaboration-local-group-cancellation.scenario.mjs` | `modules/remote-manager-cancellation.mjs` |
| 停止正在回复的 Claude Code 任务 | 在本机和远端项目分别选择 Claude Code，完成首轮和追问，重新打开任务后发送请求并点击停止 | 两端使用同一组断言，分别观察本次模型连接关闭、停止提示和取消后内容隔离；真实写入的文件及远端执行器日志标识执行位置 | claude-runtime | `scenarios/claude-runtime.scenario.mjs` | `scenarios/claude-runtime.scenario.mjs` |
| 在云端项目发送带图文字，立即继续编辑下一条消息 | 从所选设备的项目行创建会话，输入文字并拖入图片，等候上传完成后发送 | 在模型收到请求且回复仍被阻塞时，检查输入框已清空、附件徽标消失；随后验证助手回复和云端设备任务索引。与本地复用发送断言 | workspace-attachments | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 追问被拒后保留可重发的内容 | 在首轮运行中发送追问，观察拒绝提示 | 追问被拒后检查可重发内容，并在选定云端设备的任务索引核对当前任务和工作目录 | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 暂停后管理待发送队列 | 在运行的会话中暂停并处理排队消息 | 分别检查直接发送、保留和清空队列；每个分支查询目标云端设备的对应任务 | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 失败轮次重试后恢复对话 | 发送请求，看到失败卡片后重试 | 失败后重试成功，读取远端索引并记住恢复后的任务 ID | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 遇到限流后等候自动重试 | 提交请求并等待限流后的回复 | 检查限流重试次数及回复，再核对同一云端任务 ID 和工作目录 | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 模型服务不可达时看到明确失败 | 在会话中发送请求并等待重连耗尽 | 检查新增失败回复，再从目标执行器核对仍为原对话任务 | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 流式连接断开后恢复对话 | 提交任务，在响应流中断后查看会话 | 检查断流后恢复的回复，并核对远端执行器和原任务 ID | resilience | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用本地自定义模型通过 Responses 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用本地自定义模型通过 Chat Completions 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用本地自定义模型通过 Anthropic Messages 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用Codex 模型通过 Responses 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用Codex 模型通过 Chat Completions 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用Codex 模型通过 Anthropic Messages 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用云端模型目录通过 Responses 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用云端模型目录通过 Chat Completions 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用云端模型目录通过 Anthropic Messages 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用云端模型目录（标准请求模式）通过 Responses 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/desktop-build-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 用DeepSeek Pro Vision Main 自定义模型通过 Responses 完成文本和工具轮次 | 从项目中新建会话、选择模型、发消息并请求写入文件 | 两端使用同一模型协议矩阵，逐项校验文本、工具调用回传及产物字节；成功路径从目标云端设备读取当前任务并核对工作目录 | model-routing | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 编辑重开会话的最后一条消息 | 在项目任务重开后编辑最后一轮请求，再次重载 | 检查替换内容、旧内容清除和持续保存；云端查询原任务 ID 及所属项目工作目录 | conversation-state | `modules/task-flow-main.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 从项目创建一个可长期使用的工作树 | 在项目工作树菜单输入名称并确认创建 | 本地索引标记 permanent；云端核对记录的 deviceId、源仓库、独立目录及项目行 | cloud-worktree-create | `modules/task-flow-main.mjs` | `modules/cloud-permanent-worktree-flow.mjs` |
| 工作树项目注册失败后纠正并继续 | 在本地和云端项目分别提交长期工作树名称，注册写入失败时查看错误和保留的输入 | 两端验证 Git 工作树清单与操作前一致、名称保留和确认按钮重新可用。本地 workspace-attachments 随后成功创建；云端另检查相同 ID 的回滚阶段、磁盘和设备索引 | cloud-worktree-create | `modules/task-flow-main.mjs` | `modules/cloud-permanent-worktree-flow.mjs` |
| 在规划响应期间设置目标，继续当前任务 | 在规划响应期间设置目标，继续当前任务 | 首轮规划运行时取得任务 ID。共享断言 verifyBusyTurnGoalHandoff | goal-lifecycle | `modules/goal-flows.mjs` | `modules/goal-flows.mjs` |
| 在后台等待目标推进，返回查看未读进度 | 在后台等待目标推进，返回查看未读进度 | 初次目标请求创建任务行时。共享断言 verifyActiveGoalIdleUnreadLifecycle | goal-lifecycle | `modules/goal-flows.mjs` | `modules/goal-flows.mjs` |
| 重开桌面工作台后继续云端目标 | 重开桌面工作台后继续云端目标 | 重启前验证目标任务，重开后检查原任务恢复。共享断言 verifyCloudGoalRestartRecoveryLifecycle | goal-lifecycle | `modules/goal-flows.mjs` | `modules/goal-flows.mjs` |
| 启用监督并查看同一任务的后续运行 | 启用监督并查看同一任务的后续运行 | 创建监督任务时核对身份，后续读取执行器持久状态。共享断言 verifyTaskSupervisorLifecycle | supervisor-lifecycle | `modules/goal-flows.mjs` | `modules/goal-flows.mjs` |
| 在短对话里追问，再打开原讨论 | 在短对话里追问，再打开原讨论 | 两轮请求完成后的原任务。共享断言 verifyShortConversationLayout | conversation-state | `modules/conversation-layout.mjs` | `modules/conversation-layout.mjs` |
| 新会话处理请求时切回已有会话 | 新会话处理请求时切回已有会话 | 切换前检查第二个运行任务。共享断言 verifyShortConversationLayout | conversation-state | `modules/conversation-layout.mjs` | `modules/conversation-layout.mjs` |
| 在长回答中查看和操作生成的图表 | 在长回答中查看和操作生成的图表 | 图表请求完成后检查生成该回答的任务。共享断言 verifyConversationDiagrams | conversation-state | `modules/conversation-diagrams.mjs` | `modules/conversation-diagrams.mjs` |
| 在侧聊发送项目图片 | 打开右侧临时会话后拖入图片并发送 | 核对执行器临时任务、目录、文件名和字节 | workspace-attachments | `modules/path-attachment-flows.mjs` | `modules/cloud-attachment-flow.mjs` |
| 从任务浏览器打开对应的标签页 | 在项目中发送请求后打开浏览器 | 检查任务对应浏览器面板的标签与选定任务 ID | embedded-browser | `modules/window-attachment-flows.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 把工作树文件拖入任务输入框 | 从工作树侧栏拖入文件 | 输入框生成路径引用且附件列表为空 | cloud-worktree-tools | `modules/path-attachment-flows.mjs` | `modules/path-attachment-flows.mjs` |
| 让项目智能体委派子任务并报告结果 | 指派事项后查看父执行和最终回复 | 验证委派结果、隐私和唯一父执行 | collaboration-remote-agent-dispatch | `scenarios/collaboration-agent-delegation.scenario.mjs` | `scenarios/collaboration-remote-agent-dispatch.scenario.mjs` |
| 按项目策略在独立工作树执行事项 | 配置项目执行环境后指派事项 | 检查工作目录隔离和所选仓库提交 | collaboration-remote-agent-dispatch | `scenarios/collaboration-worktree-policy.scenario.mjs` | `scenarios/collaboration-remote-agent-dispatch.scenario.mjs` |
| 将其他设备已有的任务关联到事项 | 从个人主页按任务 ID 搜索并选择 | 核对设备和任务 ID，回到看板后绑定仍在 | collaboration-remote-agent-dispatch | `scenarios/collaboration-issue-task-discovery.scenario.mjs` | `scenarios/collaboration-remote-agent-dispatch.scenario.mjs` |
| 调整设备上排队任务的优先级并强制执行 | 占满执行槽后提交两个任务，提升第二个任务并执行 | 检查目标任务到达模型服务，另一个任务仍排在等待队首 | cloud-worktree-queued-cancel | `scenarios/runtime-task-queue.scenario.mjs` | `modules/cloud-worktree-flows.mjs` |
| 助手执行子任务时继续追问 | 在子代理运行期间发送消息 | 检查子任务完成和原会话回复 | stand-in-cloud-device | `scenarios/stand-in-native-chat.scenario.mjs` | `scenarios/stand-in-cloud-device.scenario.mjs` |
| 让助手回忆另一会话中的事实 | 从当前助手会话询问带来源的事实 | 检查目标执行器历史和带来源的检索结果 | stand-in-cloud-device | `scenarios/stand-in-context.scenario.mjs` | `scenarios/stand-in-cloud-device.scenario.mjs` |
| 离开后查看三条后台追问 | 会话仍忙时排队追问，离开后再打开原任务 | 目标任务的轮次按队列顺序恢复 | resilience | `modules/conversation-navigation.mjs` | `modules/conversation-navigation.mjs` |
| 在不完整的流式响应后继续新任务 | 从错误卡片创建新聊天并发送请求 | 保留旧对话引用，并用目标执行器索引区分新旧任务 | model-routing | `scenarios/model-sse-parsing.scenario.mjs` | `modules/cloud-checkpoint-flows.mjs` |
| 初次配置钉钉客服助手 | 选择执行设备，安装钉钉连接并完成首次客服会话 | 检查所选账号设备和目标执行器上的钉钉配置与模型响应 | stand-in-cloud-device | `scenarios/stand-in-welcome.scenario.mjs` | `modules/stand-in-cloud-dingtalk-story.mjs` |
| 用附件回答任务提出的问题 | 在问题卡输入多行答复并粘贴文件 | 确认目标执行器读取上传内容、模型收到答复，检查设备任务索引 | cloud-model-recovery | `modules/question-answer-editor.mjs` | `modules/cloud-question-attachments.mjs` |
| 在运行中的任务更正带附件的引导 | 发送引导后修改原消息 | 检查模型收到引导和附件、更正后消息数不变 | conversation-state | `modules/conversation-navigation.mjs` | `modules/conversation-navigation.mjs` |
| 仅用文件引导当前轮次 | 在新会话中拖入文件并选择引导 | 模型收到文件内容，确认原设备与任务目录 | conversation-state | `modules/conversation-navigation.mjs` | `modules/conversation-navigation.mjs` |
| 审批删除项目中的测试文件 | 分别选择人工和自动审核 | 检查批准前后文件状态、任务结果和执行归属 | resilience | `modules/risky-command-approval-flow.mjs` | `modules/risky-command-approval-flow.mjs` |

## 云端初始化和配套能力的验证

| checkpoint | 用户操作与可核查结果 |
| --- | --- |
| cloud-project-creation | 从侧栏选择远端设备并克隆 Git 项目，先输入无效分支，再修正重试。设备消失时重新选择第二台执行器，表单保留仓库、分支和父目录，最终在替换设备的索引中找到准确的项目路径。入口为 cloud-sidebar-project-flow.mjs。 |
| cloud-project-creation | 私有源访问检查失败后配置 Git 凭据，同步并恢复原克隆操作。git-clone-recovery-flow.mjs 读取克隆仓库的当前分支，并检查执行结果。 |
| plugin-workspace-publication | 真实远端执行器重启后，用户在工作台打开原任务的插件结果并进入发布、选择分享对象。任务由插件市场的创建入口发起；执行器身份、任务 ID 和工作目录在提交后核验，草稿由夹具准备。 |
| plugin-auto-update | 在插件页之外接收发布事件，检查本地安装状态，再把更新同步到远端，验证禁用 Codex 插件 RPC 时远端实际安装结果。此处验证设备插件状态。 |

## 工作树本地断言复核

已在本地队列和批量归档场景复用设备工作树断言，逐项检查起始提交、撤回、终端、文件与 Git 面板以及恢复后的文件内容。[工作树故事与验收入口](executor-worktree-stories.md)

## 分片执行证据

提交 `9e48c113e6` 的 Linux 桌面分片通过 23/28，Windows 通过 10/15，macOS 桌面作业通过 1/1。Linux 失败发生在 collaboration-remote-agent-dispatch、cloud-model-recovery、plugin-toggle-persistence、resilience、conversation-state、goal-lifecycle。Windows 失败发生在 collaboration-human-round-resume、collaboration-remote-agent-dispatch、collaboration-milestones、archived-fork-cleanup、idle-filesystem-io、dsh-owner-capture。macOS 工作流执行内存与 Inspector 等专项，并未执行上述完整云端故事。修复后的行为需用新提交的运行结果核对。[三平台运行记录](https://github.com/wecode-ai/Wegent/actions/runs/46710049267)

提交 `dd4b69e443` 的平台结果。Linux 和 Windows 按桌面分片计数，macOS 按桌面作业计数。checkpoint 次数取自 runner 的终态日志，同一分片内按名称去重。[三平台运行记录](https://github.com/wecode-ai/Wegent/actions/runs/46692726747)

| 平台 | 通过作业 / 总数 | PASS 次数 | FAIL 次数 | 失败 checkpoint |
| --- | --- | --- | --- | --- |
| Windows | 12 / 15 | 120 | 7 | bulk-worktree-archive、collaboration-remote-agent-dispatch、device-artifact-declaration、collaboration-worktree-policy、workbench-mode、idle-filesystem-io、human-interactions-issue |
| Linux | 26 / 27 | 209 | 1 | collaboration-remote-agent-dispatch |
| macOS | 1 / 1 | 3 | 0 | 无 |

提交 `f29423ec93` 的真实远端小组用例确认，停止负责人会话后，派发记录已持久化为取消状态。 [Core 分片 9 日志](https://github.com/wecode-ai/Wegent/actions/runs/46688267618/job/142791985298)

提交 `1e576ee5a9` 的设备归属断言已随以下 checkpoint 在 Linux Cloud 分片通过，包含全部 11 个模型组合及六种恢复和队列故事。

| checkpoint | 分片日志 |
| --- | --- |
| model-routing | [执行日志](https://github.com/wecode-ai/Wegent/actions/runs/46684333886/job/142777144384) |
| resilience、supervisor-lifecycle | [执行日志](https://github.com/wecode-ai/Wegent/actions/runs/46684333886/job/142777144463) |
| plugin-workspace-publication、core-task-flow | [执行日志](https://github.com/wecode-ai/Wegent/actions/runs/46684333886/job/142777144496) |
| goal-lifecycle | [执行日志](https://github.com/wecode-ai/Wegent/actions/runs/46684333886/job/142777144556) |

提交 `1e72a2aabf` 的 Linux Cloud 分片已通过 workspace-attachments，覆盖带图文字发送后清空输入框和徽标、目标设备任务索引核对。 [分片 7 执行日志](https://github.com/wecode-ai/Wegent/actions/runs/46680116173/job/142762758536)

以下为提交 `b14fb049fc` 的 Linux Cloud 分片日志中实际打印 PASS 的 checkpoint。一个 checkpoint 可验证多个用户故事。该次运行早于云端助手钉钉和 Claude Code 取消断言的合入。

| checkpoint | 分片日志 |
| --- | --- |
| core-task-flow、cloud-worktree-capability | [查看日志](https://github.com/wecode-ai/Wegent/actions/runs/46642839952/job/142628775703) |
| workspace-attachments、cloud-worktree-tools | [查看日志](https://github.com/wecode-ai/Wegent/actions/runs/46642839952/job/142628776380) |
| cloud-worktree-create | [查看日志](https://github.com/wecode-ai/Wegent/actions/runs/46642839952/job/142628775809) |
| cloud-worktree-queued-cancel、stand-in-cloud-device | [查看日志](https://github.com/wecode-ai/Wegent/actions/runs/46642839952/job/142628775685) |
| cloud-worktree-archive-restore | [查看日志](https://github.com/wecode-ai/Wegent/actions/runs/46642839952/job/142628776038) |

仓库中的 Wework 浏览器入口以及 Wegent Web 和服务端执行器用例，按各自注册项目逐例列出。[Playwright 与服务端执行器入口审计](executor-playwright-inventory.md)

桌面场景的逐文件行为和云端断言对照分为 [A–H](audit-a-h-executor.md)、[I–P](audit-i-p-executor.md) 和 [Q–Z](audit-q-z-executor.md)。其中尚未找到等价云端断言的条目仍需验证。

## 文件清单

| 文件 | 云端执行器验证 | 判断依据 |
| --- | --- | --- |
| `.github/actions/build-wework-core-e2e/action.yml` | 随场景 | 构建 Core 桌面测试交付物；用户故事在调用的场景统计 |
| `.github/actions/build-wework-macos-e2e/action.yml` | 随场景 | 构建并复用 macOS 桌面包；用户故事在调用的场景统计 |
| `.github/actions/build-wework-windows-e2e/action.yml` | 随场景 | 构建 Windows 桌面测试包；用户故事在调用的场景统计 |
| `.github/scripts/archive-wework-core-e2e-build.sh` | 随场景 | 归档 Core 构建产物并保持组件字节一致；用户故事在调用的场景统计 |
| `.github/scripts/archive-wework-macos-e2e-build.sh` | 随场景 | 归档 macOS 构建产物；用户故事在调用的场景统计 |
| `.github/scripts/balance-wework-windows-e2e.mjs` | 随场景 | 按实测耗时平衡 Windows checkpoint；用户故事在调用的场景统计 |
| `.github/scripts/balance-wework-windows-e2e.test.mjs` | 随场景 | 验证 Windows 分片分配；用户故事在调用的场景统计 |
| `.github/scripts/classify-wework-desktop-e2e.sh` | 随场景 | 按路径选择受影响的 checkpoint；用户故事在调用的场景统计 |
| `.github/scripts/order-wework-linux-e2e.mjs` | 随场景 | 安排 Linux 分片启动顺序；用户故事在调用的场景统计 |
| `.github/scripts/order-wework-linux-e2e.test.mjs` | 随场景 | 验证 Linux 分片保留原有覆盖；用户故事在调用的场景统计 |
| `.github/scripts/prune-wework-desktop-e2e-diagnostics.sh` | 随场景 | 清理桌面诊断产物；用户故事在调用的场景统计 |
| `.github/scripts/publish-wework-core-e2e-build-oci.sh` | 随场景 | 发布 Core 构建到 OCI；用户故事在调用的场景统计 |
| `.github/scripts/report-wework-desktop-e2e-failures.mjs` | 随场景 | 汇总分片失败；用户故事在调用的场景统计 |
| `.github/scripts/resolve-wework-core-e2e-build-ref.sh` | 随场景 | 解析可复用 Core 构建引用；用户故事在调用的场景统计 |
| `.github/scripts/resolve-wework-macos-e2e-build-ref.sh` | 随场景 | 解析可复用 macOS 构建引用；用户故事在调用的场景统计 |
| `.github/scripts/restore-wework-core-e2e-build-oci.sh` | 随场景 | 从 OCI 恢复 Core 构建；用户故事在调用的场景统计 |
| `.github/scripts/restore-wework-core-e2e-build.sh` | 随场景 | 解包共享 Core 构建；用户故事在调用的场景统计 |
| `.github/scripts/restore-wework-macos-e2e-build.sh` | 随场景 | 恢复 macOS 构建；用户故事在调用的场景统计 |
| `.github/scripts/test-wework-core-e2e-build-oci.sh` | 随场景 | 验证 OCI 构建缓存协议；用户故事在调用的场景统计 |
| `.github/scripts/test-wework-core-e2e-runtimes.sh` | 随场景 | 验证共享构建的 runtime 清单；用户故事在调用的场景统计 |
| `.github/scripts/test-wework-macos-e2e-build.sh` | 随场景 | 验证 macOS 构建归档及恢复；用户故事在调用的场景统计 |
| `.github/scripts/wework-core-e2e-transport.mjs` | 随场景 | 去重并还原构建文件；用户故事在调用的场景统计 |
| `.github/scripts/wework-core-e2e-transport.test.mjs` | 随场景 | 验证传输前后文件内容和权限；用户故事在调用的场景统计 |
| `.github/scripts/wework-windows-e2e-build-key.mjs` | 随场景 | 计算 Windows 构建缓存键；用户故事在调用的场景统计 |
| `.github/scripts/wework-windows-e2e-build-key.test.mjs` | 随场景 | 验证缓存输入和工具链影响；用户故事在调用的场景统计 |
| `.github/workflows/wework-e2e.yml` | 随场景 | 调用各平台桌面与浏览器分片；用户故事在调用的场景统计 |
| `.github/workflows/wework-release-e2e.yml` | 随场景 | 调度发布包 E2E；用户故事在调用的场景统计 |
| `docker/wework-e2e/browser.Dockerfile` | 随场景 | 构建浏览器测试镜像；用户故事在调用的场景统计 |
| `docker/wework-e2e/desktop.Dockerfile` | 随场景 | 构建 Linux 桌面测试镜像；用户故事在调用的场景统计 |
| `wework/playwright.config.ts` | 随场景 | 发现 e2e/tests 下的浏览器测试并配置运行环境 |
| `wework/e2e/desktop/bombadil/appearance.ts` | 无需 | 断言外观选择和 DOM 主题 |
| `wework/e2e/desktop/bombadil/workbench.ts` | 无需 | 断言桌面外壳挂载，探索可点击的工作台元素 |
| `wework/e2e/desktop/catalog/app-update-refresh.json` | 随场景 | 场景入口 `scenarios/app-upgrade.scenario.mjs` |
| `wework/e2e/desktop/catalog/app-update-retry.json` | 随场景 | 场景入口 `scenarios/app-upgrade.scenario.mjs` |
| `wework/e2e/desktop/catalog/archived-fork-cleanup.json` | 随场景 | 场景入口 `scenarios/archived-fork-cleanup.scenario.mjs` |
| `wework/e2e/desktop/catalog/archived-worktree-cleanup.json` | 随场景 | 场景入口 `scenarios/archived-worktree-cleanup.scenario.mjs` |
| `wework/e2e/desktop/catalog/async-turn-hooks.json` | 随场景 | 场景入口 `scenarios/async-turn-hooks.scenario.mjs` |
| `wework/e2e/desktop/catalog/background-request-isolation.json` | 随场景 | 场景入口 `scenarios/background-request-isolation.scenario.mjs` |
| `wework/e2e/desktop/catalog/bulk-worktree-archive.json` | 随场景 | 场景入口 `scenarios/bulk-worktree-archive.scenario.mjs` |
| `wework/e2e/desktop/catalog/claude-runtime-personal-team.json` | 随场景 | 场景入口 `scenarios/personal-native-matrix.scenario.mjs` |
| `wework/e2e/desktop/catalog/claude-runtime.json` | 随场景 | 场景入口 `scenarios/claude-runtime.scenario.mjs` |
| `wework/e2e/desktop/catalog/clipboard-history-image.json` | 随场景 | 场景入口 `scenarios/clipboard-images-with-send.scenario.mjs` |
| `wework/e2e/desktop/catalog/cloud-device-lifecycle.json` | 随场景 | 由共享 runner 按 checkpoint ID `cloud-device-lifecycle` 分派 |
| `wework/e2e/desktop/catalog/cloud-git-worktree.json` | 随场景 | 组合入口，实际执行 `cloud-worktree-capability`、`cloud-worktree-create`、`cloud-worktree-queued-cancel`、`cloud-worktree-tools`、`cloud-worktree-archive-restore` |
| `wework/e2e/desktop/catalog/cloud-http-authorization.json` | 随场景 | 场景入口 `scenarios/cloud-http-authorization.scenario.mjs` |
| `wework/e2e/desktop/catalog/cloud-login-proxy.json` | 随场景 | 场景入口 `scenarios/cloud-login-proxy.scenario.mjs` |
| `wework/e2e/desktop/catalog/cloud-model-recovery.json` | 随场景 | 场景入口 `scenarios/cloud-runtime-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/cloud-project-creation.json` | 随场景 | 由共享 runner 按 checkpoint ID `cloud-project-creation` 分派 |
| `wework/e2e/desktop/catalog/cloud-worktree-archive-restore.json` | 需要 | verifyArchiveRestore：检查远端工作树归档和恢复 |
| `wework/e2e/desktop/catalog/cloud-worktree-capability.json` | 需要 | verifyCapability：在所选云端设备检查工作树能力 |
| `wework/e2e/desktop/catalog/cloud-worktree-create.json` | 需要 | verifyCreate：在远端任务工作目录确认分支和文件 |
| `wework/e2e/desktop/catalog/cloud-worktree-queued-cancel.json` | 需要 | verifyQueuedCancel：设置远端并发，排队后取消 |
| `wework/e2e/desktop/catalog/cloud-worktree-tools.json` | 需要 | verifyTools：打开远端任务文件及 Git 面板 |
| `wework/e2e/desktop/catalog/codex-cloud-config-recovery.json` | 随场景 | 场景入口 `scenarios/codex-cloud-config-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/codex-invalid-launch-cwd.json` | 随场景 | 场景入口 `scenarios/codex-invalid-launch-cwd.scenario.mjs` |
| `wework/e2e/desktop/catalog/codex-native-catalog.json` | 随场景 | 场景入口 `scenarios/codex-native-catalog.scenario.mjs` |
| `wework/e2e/desktop/catalog/codex-notification-isolation.json` | 随场景 | 场景入口 `scenarios/codex-notification-isolation.scenario.mjs` |
| `wework/e2e/desktop/catalog/codex-responses-continuation.json` | 随场景 | 场景入口 `scenarios/codex-responses-continuation.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-app-queue-identity.json` | 随场景 | 场景入口 `scenarios/collaboration-app-queue-identity.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-board-move-recovery.json` | 随场景 | 场景入口 `scenarios/collaboration-board-move-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-delivery-editing.json` | 随场景 | 场景入口 `scenarios/collaboration-delivery-editing.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-exp.json` | 随场景 | 场景入口 `scenarios/collaboration-exp.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-external-agents.json` | 随场景 | 场景入口 `scenarios/collaboration-external-agents.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-human-round-resume.json` | 随场景 | 场景入口 `scenarios/collaboration-human-round-resume.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-issue-assignment-activity.json` | 随场景 | 场景入口 `scenarios/collaboration-issue-assignment-activity.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-issue-comment-attachments.json` | 随场景 | 场景入口 `scenarios/collaboration-issue-comment-attachments.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-issue-comment-notification.json` | 随场景 | 组合入口，实际执行 `issue-notification-read` |
| `wework/e2e/desktop/catalog/collaboration-issue-mcp-comments.json` | 随场景 | 场景入口 `scenarios/collaboration-issue-mcp-comments.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-issue-task-discovery.json` | 随场景 | 场景入口 `scenarios/collaboration-issue-task-discovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-local-agent-dispatch.json` | 随场景 | 场景入口 `scenarios/collaboration-agent-delegation.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-local-group-cancellation.json` | 随场景 | 场景入口 `scenarios/collaboration-local-group-cancellation.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-local-group-coordinate.json` | 随场景 | 场景入口 `scenarios/collaboration-local-group-coordinate.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-milestones.json` | 随场景 | 场景入口 `scenarios/collaboration-milestones.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-personal-device-self-use.json` | 随场景 | 场景入口 `scenarios/collaboration-personal-device-self-use.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-personal-issues.json` | 随场景 | 场景入口 `scenarios/collaboration-personal-issues.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-remote-agent-dispatch.json` | 随场景 | 场景入口 `scenarios/collaboration-remote-agent-dispatch.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-remote-group-coordinate.json` | 随场景 | 场景入口 `scenarios/collaboration-remote-group-coordinate.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-runtime-reconciliation.json` | 随场景 | 场景入口 `scenarios/collaboration-runtime-reconciliation.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-shared-core.json` | 随场景 | 场景入口 `scenarios/collaboration-shared-core.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-template-app-device-routing.json` | 随场景 | 场景入口 `scenarios/collaboration-template-offline-device-routing.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-templates.json` | 随场景 | 场景入口 `scenarios/collaboration-templates.scenario.mjs` |
| `wework/e2e/desktop/catalog/collaboration-worktree-policy.json` | 随场景 | 场景入口 `scenarios/collaboration-worktree-policy.scenario.mjs` |
| `wework/e2e/desktop/catalog/component-update.json` | 随场景 | 场景入口 `scenarios/component-update.scenario.mjs` |
| `wework/e2e/desktop/catalog/computer-use.json` | 随场景 | 场景入口 `scenarios/computer-use.scenario.mjs` |
| `wework/e2e/desktop/catalog/connection-observation-storage.json` | 随场景 | 场景入口 `scenarios/connection-observation-storage.scenario.mjs` |
| `wework/e2e/desktop/catalog/connector-oauth.json` | 随场景 | 场景入口 `scenarios/connector-oauth.scenario.mjs` |
| `wework/e2e/desktop/catalog/consecutive-task-archive.json` | 随场景 | 场景入口 `scenarios/consecutive-task-archive.scenario.mjs` |
| `wework/e2e/desktop/catalog/context-compaction.json` | 随场景 | 场景入口 `scenarios/context-compaction.scenario.mjs` |
| `wework/e2e/desktop/catalog/conversation-event-control-context.json` | 随场景 | 场景入口 `scenarios/conversation-event-control-context.scenario.mjs` |
| `wework/e2e/desktop/catalog/conversation-event-remote-docker.json` | 随场景 | 场景入口 `scenarios/conversation-event-remote-docker.scenario.mjs` |
| `wework/e2e/desktop/catalog/conversation-event-wakeup.json` | 随场景 | 场景入口 `scenarios/conversation-event-wakeup.scenario.mjs` |
| `wework/e2e/desktop/catalog/conversation-state.json` | 随场景 | 场景入口 `scenarios/conversation-mention.scenario.mjs` |
| `wework/e2e/desktop/catalog/coordination-arrangements.json` | 随场景 | 场景入口 `scenarios/serialized-calendar-arrangements.scenario.mjs` |
| `wework/e2e/desktop/catalog/coordination-dispatch-limit.json` | 随场景 | 场景入口 `scenarios/coordination-dispatch-limit.scenario.mjs` |
| `wework/e2e/desktop/catalog/coordination-history.json` | 随场景 | 场景入口 `scenarios/coordination-history.scenario.mjs` |
| `wework/e2e/desktop/catalog/coordination-runtime.json` | 随场景 | 场景入口 `scenarios/coordination-runtime.scenario.mjs` |
| `wework/e2e/desktop/catalog/core-dsh-ui-plugin-composition.json` | 随场景 | 由共享 runner 按 checkpoint ID `core-dsh-ui-plugin-composition` 分派 |
| `wework/e2e/desktop/catalog/core-task-flow.json` | 需要 | verifyCloudProjectFlow：选择远端项目，读取云端工具写入的文件与 fork 索引 |
| `wework/e2e/desktop/catalog/desktop-device-identity.json` | 随场景 | 场景入口 `scenarios/desktop-device-identity.scenario.mjs` |
| `wework/e2e/desktop/catalog/device-artifact-declaration.json` | 随场景 | 场景入口 `scenarios/device-artifact-declaration.scenario.mjs` |
| `wework/e2e/desktop/catalog/dots-closed-loops.json` | 随场景 | 场景入口 `scenarios/dots-closed-loops.scenario.mjs` |
| `wework/e2e/desktop/catalog/dsh-owner-capture.json` | 随场景 | 场景入口 `scenarios/dsh-owner-capture.scenario.mjs` |
| `wework/e2e/desktop/catalog/embedded-browser.json` | 随场景 | 场景入口 `scenarios/embedded-browser-agent.scenario.mjs` |
| `wework/e2e/desktop/catalog/executor-stream-recovery.json` | 随场景 | 场景入口 `scenarios/executor-retry-status.scenario.mjs` |
| `wework/e2e/desktop/catalog/follow-up-message-visibility.json` | 随场景 | 场景入口 `scenarios/follow-up-message-visibility.scenario.mjs` |
| `wework/e2e/desktop/catalog/goal-lifecycle.json` | 需要 | verifyCloudGoalRestartRecoveryLifecycle：使用远端 executor PID |
| `wework/e2e/desktop/catalog/goal-native-command.json` | 随场景 | 场景入口 `scenarios/goal-native-command.scenario.mjs` |
| `wework/e2e/desktop/catalog/goal-state-sync.json` | 随场景 | 场景入口 `scenarios/goal-resume-route.scenario.mjs` |
| `wework/e2e/desktop/catalog/harness-app-lifecycle.json` | 随场景 | 场景入口 `scenarios/harness-apps.scenario.mjs` |
| `wework/e2e/desktop/catalog/harness-app-models.json` | 随场景 | 场景入口 `scenarios/harness-apps.scenario.mjs` |
| `wework/e2e/desktop/catalog/harness-apps.json` | 随场景 | 组合入口，实际执行 `harness-app-lifecycle`、`harness-app-models` |
| `wework/e2e/desktop/catalog/html-interactions.json` | 随场景 | 场景入口 `scenarios/html-interactions.scenario.mjs` |
| `wework/e2e/desktop/catalog/human-interactions-device-scope.json` | 随场景 | 场景入口 `scenarios/interaction-reminder-device-scope.scenario.mjs` |
| `wework/e2e/desktop/catalog/human-interactions-hidden.json` | 随场景 | 场景入口 `scenarios/human-interactions.scenario.mjs` |
| `wework/e2e/desktop/catalog/human-interactions-issue.json` | 随场景 | 场景入口 `scenarios/human-interactions.scenario.mjs` |
| `wework/e2e/desktop/catalog/human-interactions.json` | 随场景 | 场景入口 `scenarios/human-interactions.scenario.mjs` |
| `wework/e2e/desktop/catalog/idle-executor-requests.json` | 随场景 | 场景入口 `scenarios/idle-executor-requests.scenario.mjs` |
| `wework/e2e/desktop/catalog/idle-filesystem-io.json` | 随场景 | 场景入口 `scenarios/idle-filesystem-io.scenario.mjs` |
| `wework/e2e/desktop/catalog/inbox-command-approval.json` | 随场景 | 场景入口 `scenarios/inbox-command-approval.scenario.mjs` |
| `wework/e2e/desktop/catalog/initial-goal-image.json` | 随场景 | 场景入口 `scenarios/initial-goal-image.scenario.mjs` |
| `wework/e2e/desktop/catalog/issue-human-handoff.json` | 随场景 | 场景入口 `scenarios/issue-human-handoff.scenario.mjs` |
| `wework/e2e/desktop/catalog/issue-notification-read.json` | 随场景 | 场景入口 `scenarios/issue-notification-read.scenario.mjs` |
| `wework/e2e/desktop/catalog/issue-reference-open.json` | 随场景 | 场景入口 `scenarios/issue-reference-open.scenario.mjs` |
| `wework/e2e/desktop/catalog/local-artifact-declaration.json` | 随场景 | 场景入口 `scenarios/local-artifact-declaration.scenario.mjs` |
| `wework/e2e/desktop/catalog/local-harness.json` | 随场景 | 场景入口 `scenarios/local-terminal.scenario.mjs` |
| `wework/e2e/desktop/catalog/local-task-project-path-collision.json` | 随场景 | 场景入口 `scenarios/local-task-project-path-collision.scenario.mjs` |
| `wework/e2e/desktop/catalog/macos-memory.json` | 随场景 | 由共享 runner 按 checkpoint ID `macos-memory` 分派 |
| `wework/e2e/desktop/catalog/mcp-apps.json` | 随场景 | 场景入口 `scenarios/mcp-apps.scenario.mjs` |
| `wework/e2e/desktop/catalog/mcp-resume-recovery.json` | 随场景 | 场景入口 `scenarios/mcp-resume-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/model-overload-recovery.json` | 随场景 | 场景入口 `scenarios/goal-overload-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/model-routing.json` | 需要 | verifyModelProtocolMatrix：以 cloudEnvironment.runtimeTask 读取任务 |
| `wework/e2e/desktop/catalog/model-sse-parsing.json` | 随场景 | 场景入口 `scenarios/model-sse-parsing.scenario.mjs` |
| `wework/e2e/desktop/catalog/native-lifecycle.json` | 随场景 | 场景入口 `scenarios/mobile-worktrees.scenario.mjs` |
| `wework/e2e/desktop/catalog/paste-image-send.json` | 随场景 | 场景入口 `scenarios/paste-image-send.scenario.mjs` |
| `wework/e2e/desktop/catalog/permission-modes.json` | 随场景 | 由共享 runner 按 checkpoint ID `permission-modes` 分派 |
| `wework/e2e/desktop/catalog/platform-task-continuation.json` | 随场景 | 场景入口 `scenarios/platform-task-continuation.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-conversation.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-coordination.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-dws.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-github.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-oauth.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-password.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth-transfer.json` | 随场景 | 场景入口 `scenarios/plugin-account-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-account-auth.json` | 随场景 | 组合入口，实际执行 `plugin-account-auth-password`、`plugin-account-auth-transfer`、`plugin-account-auth-oauth`、`plugin-account-auth-dws`、`plugin-account-auth-conversation`、`plugin-account-auth-github`、`plugin-account-auth-coordination` |
| `wework/e2e/desktop/catalog/plugin-auto-update.json` | 随场景 | 由共享 runner 按 checkpoint ID `plugin-auto-update` 分派 |
| `wework/e2e/desktop/catalog/plugin-background-sync-isolation.json` | 随场景 | 场景入口 `scenarios/plugin-background-sync-isolation.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-collaboration-composer-isolation.json` | 随场景 | 场景入口 `scenarios/plugin-collaboration-composer-isolation.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-composer-network-isolation.json` | 随场景 | 由共享 runner 按 checkpoint ID `plugin-composer-network-isolation` 分派 |
| `wework/e2e/desktop/catalog/plugin-development.json` | 随场景 | 场景入口 `scenarios/plugin-development.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-legacy-upgrade.json` | 随场景 | 场景入口 `scenarios/plugin-legacy-upgrade.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-lifecycle.json` | 随场景 | 由共享 runner 按 checkpoint ID `plugin-lifecycle` 分派 |
| `wework/e2e/desktop/catalog/plugin-marketplace-lifecycle.json` | 随场景 | 由共享 runner 按 checkpoint ID `plugin-marketplace-lifecycle` 分派 |
| `wework/e2e/desktop/catalog/plugin-package-integrity-recovery.json` | 随场景 | 场景入口 `scenarios/plugin-package-integrity-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-periodic-reconcile.json` | 随场景 | 场景入口 `scenarios/plugin-periodic-reconcile.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-registration-coordination.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-runtime-path-recovery.json` | 随场景 | 场景入口 `scenarios/plugin-runtime-path-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-runtime-route-refresh.json` | 随场景 | 场景入口 `scenarios/plugin-runtime-route-refresh.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-toggle-persistence.json` | 随场景 | 场景入口 `scenarios/plugin-installation.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-uninstall-lost-response.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-uninstall-reinstall-race.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-uninstall-resilience.json` | 随场景 | 组合入口，实际执行 `plugin-write-coordination`、`plugin-registration-coordination`、`plugin-uninstall-lost-response`、`plugin-uninstall-unknown-result`、`plugin-uninstall-restart-recovery`、`plugin-uninstall-reinstall-race` |
| `wework/e2e/desktop/catalog/plugin-uninstall-restart-recovery.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-uninstall-unknown-result.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/catalog/plugin-workspace-publication.json` | 随场景 | 由共享 runner 按 checkpoint ID `plugin-workspace-publication` 分派 |
| `wework/e2e/desktop/catalog/plugin-write-coordination.json` | 随场景 | 场景入口 `scenarios/plugin-uninstall-resilience.scenario.mjs` |
| `wework/e2e/desktop/modules/process-explorer-observation.mjs` | 无需独立执行 | 仅读取进程管理器宿主窗口快照，等待指定的进程观测条件。 |
| `wework/e2e/desktop/catalog/process-explorer-lifecycle.json` | 随场景 | 场景入口 `scenarios/process-explorer-lifecycle.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-ai-settings.json` | 随场景 | 由共享 runner 按 checkpoint ID `project-ai-settings` 分派 |
| `wework/e2e/desktop/catalog/project-assignment-notification.json` | 随场景 | 场景入口 `scenarios/project-assignment-notification.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-automation.json` | 随场景 | 场景入口 `scenarios/project-automation.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-coordination.json` | 随场景 | 场景入口 `scenarios/project-coordination.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-coordinator-publication.json` | 随场景 | 场景入口 `scenarios/project-coordinator-publication.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-create-people.json` | 随场景 | 场景入口 `scenarios/project-create-people.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-member-overrides.json` | 随场景 | 场景入口 `scenarios/project-member-overrides.scenario.mjs` |
| `wework/e2e/desktop/catalog/project-space-tool-discovery.json` | 随场景 | 场景入口 `scenarios/project-space-tool-discovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/python-runtime.json` | 随场景 | 场景入口 `scenarios/python-runtime.scenario.mjs` |
| `wework/e2e/desktop/catalog/question-discussion.json` | 随场景 | 场景入口 `scenarios/question-discussion.scenario.mjs` |
| `wework/e2e/desktop/catalog/quota-recovery.json` | 随场景 | 场景入口 `scenarios/quota-recovery.scenario.mjs` |
| `wework/e2e/desktop/catalog/release-package-startup.json` | 随场景 | 场景入口 `scenarios/release-package-startup.scenario.mjs` |
| `wework/e2e/desktop/catalog/remote-device-onboarding.json` | 需要 | verifyDisabledRemoteSessionCapabilities 检查界面接入的设备、任务和产物 |
| `wework/e2e/desktop/catalog/remote-task-access.json` | 随场景 | 场景入口 `scenarios/remote-worktree-access.scenario.mjs` |
| `wework/e2e/desktop/catalog/renderer-storage.json` | 随场景 | 场景入口 `scenarios/renderer-storage.scenario.mjs` |
| `wework/e2e/desktop/catalog/reply-prediction-auth.json` | 随场景 | 场景入口 `scenarios/reply-prediction-auth.scenario.mjs` |
| `wework/e2e/desktop/catalog/reply-prediction-official.json` | 随场景 | 场景入口 `scenarios/reply-prediction-official.scenario.mjs` |
| `wework/e2e/desktop/catalog/resilience.json` | 随场景 | 由共享 runner 按 checkpoint ID `resilience` 分派 |
| `wework/e2e/desktop/catalog/responses-tool-compatibility.json` | 随场景 | 场景入口 `scenarios/responses-tool-compatibility.scenario.mjs` |
| `wework/e2e/desktop/catalog/running-conversation-history.json` | 随场景 | 场景入口 `scenarios/running-conversation-history.scenario.mjs` |
| `wework/e2e/desktop/catalog/runtime-input-answer-persistence.json` | 随场景 | 场景入口 `scenarios/runtime-input-answer-persistence.scenario.mjs` |
| `wework/e2e/desktop/catalog/runtime-load-performance.json` | 随场景 | 场景入口 `scenarios/runtime-load-performance.scenario.mjs` |
| `wework/e2e/desktop/catalog/runtime-policy.json` | 随场景 | 场景入口 `scenarios/runtime-policy.scenario.mjs` |
| `wework/e2e/desktop/catalog/runtime-task-queue.json` | 随场景 | 场景入口 `scenarios/runtime-task-queue.scenario.mjs` |
| `wework/e2e/desktop/catalog/security-boundaries.json` | 随场景 | 场景入口 `scenarios/security-boundaries.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-action-confirmation.json` | 随场景 | 场景入口 `scenarios/stand-in-action-confirmation.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-alternate-source.json` | 随场景 | 场景入口 `scenarios/stand-in-alternate-source.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-assignment-notifications.json` | 随场景 | 场景入口 `scenarios/stand-in-assignment-suite.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-cli.json` | 随场景 | 场景入口 `scenarios/stand-in-cli.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-cloud-default-entry.json` | 随场景 | 场景入口 `scenarios/stand-in-cloud-default-entry.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-cloud-device.json` | 随场景 | 场景入口 `scenarios/stand-in-cloud-device.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-cloud.json` | 随场景 | 场景入口 `scenarios/stand-in-cloud.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-connections.json` | 随场景 | 场景入口 `scenarios/stand-in-connections.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-controls.json` | 随场景 | 场景入口 `scenarios/stand-in-controls.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-email.json` | 随场景 | 场景入口 `scenarios/stand-in-email.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-git.json` | 随场景 | 场景入口 `scenarios/stand-in-git.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-identities.json` | 随场景 | 场景入口 `scenarios/stand-in-context.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-list-confirmation.json` | 随场景 | 场景入口 `scenarios/stand-in-list-confirmation.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-mcp.json` | 随场景 | 场景入口 `scenarios/stand-in-mcp.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-memory-learning.json` | 随场景 | 场景入口 `scenarios/stand-in-memory-learning.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-model-catalog.json` | 随场景 | 场景入口 `scenarios/stand-in-delegation-context.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-notifications.json` | 随场景 | 场景入口 `scenarios/stand-in-notifications.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-permissions.json` | 随场景 | 场景入口 `scenarios/stand-in-permissions.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-personal-task.json` | 随场景 | 场景入口 `scenarios/stand-in-personal-task.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-plugin-bridge.json` | 随场景 | 场景入口 `scenarios/stand-in-plugin-bridge.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-processing.json` | 随场景 | 场景入口 `scenarios/stand-in-onboarding-and-processing.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-profile-settings.json` | 随场景 | 场景入口 `scenarios/stand-in-scheduled-context.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-profile.json` | 随场景 | 组合入口，实际执行 `stand-in-profile-settings`、`stand-in-model-catalog`、`stand-in-processing`、`coordination-runtime`、`coordination-arrangements`、`project-coordinator-publication`、`project-coordination` |
| `wework/e2e/desktop/catalog/stand-in-role-delegation-cross-device.json` | 随场景 | 场景入口 `scenarios/stand-in-role-delegation-cross-device.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-role-delegation.json` | 随场景 | 场景入口 `scenarios/stand-in-role-delegation.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-self-learning.json` | 随场景 | 场景入口 `scenarios/stand-in-self-learning.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-sessions.json` | 随场景 | 场景入口 `scenarios/stand-in-native-chat.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-shared-settings.json` | 随场景 | 场景入口 `scenarios/stand-in-shared-settings.scenario.mjs`；CI 由 `stand-in-profile-settings` 承载 |
| `wework/e2e/desktop/catalog/stand-in-sharing.json` | 随场景 | 场景入口 `scenarios/stand-in-sharing.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-teams.json` | 随场景 | 场景入口 `scenarios/stand-in-teams.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-telemetry.json` | 随场景 | 场景入口 `scenarios/telemetry-policy.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-welcome.json` | 随场景 | 场景入口 `scenarios/stand-in-welcome.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in-workspace.json` | 随场景 | 场景入口 `scenarios/stand-in-workspace.scenario.mjs` |
| `wework/e2e/desktop/catalog/stand-in.json` | 随场景 | 场景入口 `scenarios/stand-in.scenario.mjs` |
| `wework/e2e/desktop/catalog/startup-fault-isolation.json` | 随场景 | 场景入口 `scenarios/startup-fault-isolation.scenario.mjs` |
| `wework/e2e/desktop/catalog/streaming-content.json` | 随场景 | 场景入口 `scenarios/streaming-text.scenario.mjs` |
| `wework/e2e/desktop/catalog/streaming-conversation-switching.json` | 随场景 | 场景入口 `scenarios/streaming-text.scenario.mjs` |
| `wework/e2e/desktop/catalog/streaming-subagent-guidance.json` | 随场景 | 场景入口 `scenarios/streaming-subagent-guidance.scenario.mjs` |
| `wework/e2e/desktop/catalog/streaming-text.json` | 随场景 | 组合入口，实际执行 `streaming-content`、`streaming-conversation-switching` |
| `wework/e2e/desktop/catalog/subagent-command-approval.json` | 随场景 | 场景入口 `scenarios/subagent-command-approval.scenario.mjs` |
| `wework/e2e/desktop/catalog/subagent-mcp-approval.json` | 随场景 | 场景入口 `scenarios/subagent-mcp-approval.scenario.mjs` |
| `wework/e2e/desktop/catalog/supervisor-lifecycle.json` | 需要 | verifyTaskSupervisorLifecycle：从 cloudEnvironment.runtimeTask 读取任务 |
| `wework/e2e/desktop/catalog/system-pac.json` | 随场景 | 场景入口 `scenarios/system-pac.scenario.mjs` |
| `wework/e2e/desktop/catalog/system-proxy.json` | 随场景 | 场景入口 `scenarios/system-proxy.scenario.mjs` |
| `wework/e2e/desktop/catalog/task-attachments.json` | 随场景 | 场景入口 `scenarios/task-attachments.scenario.mjs` |
| `wework/e2e/desktop/catalog/task-board-association.json` | 随场景 | 由共享 runner 按 checkpoint ID `task-board-association` 分派 |
| `wework/e2e/desktop/catalog/task-completion-notifications.json` | 随场景 | 场景入口 `scenarios/task-completion-notifications.scenario.mjs` |
| `wework/e2e/desktop/catalog/task-share-as-issue.json` | 随场景 | 场景入口 `scenarios/task-share-as-issue.scenario.mjs` |
| `wework/e2e/desktop/catalog/temporary-chat.json` | 随场景 | 场景入口 `scenarios/temporary-chat.scenario.mjs` |
| `wework/e2e/desktop/catalog/transcript-sync.json` | 随场景 | 场景入口 `scenarios/transcript-sync.scenario.mjs` |
| `wework/e2e/desktop/catalog/tray-lifecycle.json` | 随场景 | 场景入口 `scenarios/tray-lifecycle.scenario.mjs` |
| `wework/e2e/desktop/catalog/window-lifecycle.json` | 随场景 | 由共享 runner 按 checkpoint ID `window-lifecycle` 分派 |
| `wework/e2e/desktop/catalog/workbench-control.json` | 随场景 | 场景入口 `scenarios/workbench-control.scenario.mjs` |
| `wework/e2e/desktop/catalog/workbench-mode.json` | 随场景 | 场景入口 `scenarios/workbench-mode.scenario.mjs` |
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
| `wework/e2e/desktop/modules/account-auth-command.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `accountCommandResult` |
| `wework/e2e/desktop/modules/agent-catalog-regressions.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalBasicDefaultSave` |
| `wework/e2e/desktop/modules/app-update-navigation.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `dismissPreparedUpdateDialog` |
| `wework/e2e/desktop/modules/app-update-refresh.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `startRefreshedAppUpdate` |
| `wework/e2e/desktop/modules/app-update-retry.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyAppUpdateRetry` |
| `wework/e2e/desktop/modules/appearance-flows.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyWorkbenchBackgroundSurfaces` |
| `wework/e2e/desktop/modules/appearance-theme.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `selectWorkbenchTheme` |
| `wework/e2e/desktop/modules/application-context-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `modelApplicationContextText` |
| `wework/e2e/desktop/modules/assignment-activity-receipts.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyAssignmentActivityReceipts` |
| `wework/e2e/desktop/modules/assistant-team-creation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyAssistantTeamCreation` |
| `wework/e2e/desktop/modules/automation-stale-credentials.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `expireAutomationCredentials` |
| `wework/e2e/desktop/modules/backend-git-project-creation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyBackendGitProjectCreation` |
| `wework/e2e/desktop/modules/background-window-refresh.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `waitForValue` |
| `wework/e2e/desktop/modules/base-board-status-grouping.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `withLegacyBoardGrouping` |
| `wework/e2e/desktop/modules/board-refresh-isolation.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `createBoardRefreshVerification` |
| `wework/e2e/desktop/modules/board-reply-model.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `createBoardReplyModelRegression` |
| `wework/e2e/desktop/modules/browser-full-control.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyBrowserFullControl` |
| `wework/e2e/desktop/modules/bundled-plugin-upgrades.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertSameDirectory` |
| `wework/e2e/desktop/modules/bundled-runtime-cache.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertRuntimeIdentity` |
| `wework/e2e/desktop/modules/cached-history-search.mjs` | 需要 | cloud-history-search 调用 verifyCachedHistorySearch 检查云端会话历史的桌面缓存 |
| `wework/e2e/desktop/modules/cleanup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `collectCleanupErrors` |
| `wework/e2e/desktop/modules/cloud-attachment-flow.mjs` | 需要 | workspace-attachments 从云端项目提交附件并核对已提交任务与路径引用 |
| `wework/e2e/desktop/modules/cloud-checkpoint-flows.mjs` | 需要 | createCloudProjectFixture：选择 CLOUD_DEVICE_ID 并创建项目会话 |
| `wework/e2e/desktop/modules/cloud-config-model-service.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createCloudConfigModelService` |
| `wework/e2e/desktop/modules/cloud-config-recovery-evidence.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertCloudConfigRecovery` |
| `wework/e2e/desktop/modules/cloud-config-restart-readiness.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `restartCloudConfigDesktop` |
| `wework/e2e/desktop/modules/cloud-device-lifecycle-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudDeviceLifecycleFlow` |
| `wework/e2e/desktop/modules/cloud-environment.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalExecutorUsesCloudSocketUrl` |
| `wework/e2e/desktop/modules/cloud-history-search.mjs` | 需要 | conversation-state：API 准备云端多轮历史，用户在桌面搜索、跳转、重试并打开匹配的消息 |
| `wework/e2e/desktop/modules/cloud-login-proxy-fixtures.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `startCloudLoginProxyFixture` |
| `wework/e2e/desktop/modules/cloud-model-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudModelRecovery` |
| `wework/e2e/desktop/modules/cloud-permanent-worktree-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudPermanentWorktree` |
| `wework/e2e/desktop/modules/cloud-question-attachments.mjs` | 需要 | cloud-model-recovery：API 在指定设备创建任务，桌面提交 Socket 问题答案，云端实际读取附件字节；另两种 HTTP 答题由协议驱动 |
| `wework/e2e/desktop/modules/cloud-runtime-request.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `withCloudRuntimeRequest` |
| `wework/e2e/desktop/modules/cloud-plugin-command.mjs` | 需要 | 从目标设备新建插件会话并核对实际运行任务。 |
| `wework/e2e/desktop/modules/cloud-team-conversation.mjs` | 需要 | 从云端助手创建小组，验证目标设备的小组、会话和本地索引隔离。 |
| `wework/e2e/desktop/modules/cloud-team-member-devices.mjs` | 需要 | 核对小组成员所选设备和成员实际执行任务。 |
| `wework/e2e/desktop/modules/stand-in-cloud-storage.mjs` | 随场景 | 读取目标执行器的助手档案和会话事项持久状态，供云端故事断言。 |
| `wework/e2e/desktop/modules/stand-in-team-storage-story.mjs` | 随场景 | 小组配置写入失败和恢复由调用方验证其实际设备。 |
| `wework/e2e/desktop/modules/stand-in-cloud-archive.mjs` | 需要 | 归档和永久删除云端助手会话，区分重建身份与旧会话。 |
| `wework/e2e/desktop/modules/cloud-sidebar-project-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyGitCloneDeviceRecovery` |
| `wework/e2e/desktop/modules/cloud-worktree-flows.mjs` | 需要 | launchTask 和五个 verify 函数读取远端 runtime-work 与工作树 |
| `wework/e2e/desktop/modules/codex-protocol-gate.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createCodexProtocolGate` |
| `wework/e2e/desktop/modules/codex-rollout-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createCodexRolloutRecovery` |
| `wework/e2e/desktop/modules/codex-sqlite-diagnostics.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `collectCodexSqliteDiagnostics` |
| `wework/e2e/desktop/modules/codex-startup-history.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyCodexStartupHistory` |
| `wework/e2e/desktop/modules/codex-stdio-gate-process.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果 |
| `wework/e2e/desktop/modules/cold-package-startup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForColdPackageStartup` |
| `wework/e2e/desktop/modules/collaboration-batch-tools.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCollaborationBatchTools` |
| `wework/e2e/desktop/modules/collaboration-board-field-drag.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyReadOnlyBoardDrag` |
| `wework/e2e/desktop/modules/collaboration-board-flows.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `waitForBoardValue` |
| `wework/e2e/desktop/modules/collaboration-board-issue.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `createCollaborationBoardIssue` |
| `wework/e2e/desktop/modules/collaboration-board-personal-view.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyPersonalAssigneeFilter` |
| `wework/e2e/desktop/modules/collaboration-board-preferences.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyBoardPreferenceIsolation` |
| `wework/e2e/desktop/modules/collaboration-board-tag-drag.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyMultiTagBoardDrag` |
| `wework/e2e/desktop/modules/collaboration-cloud-story-checks.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertManagerContinuedOnOriginalTask` |
| `wework/e2e/desktop/modules/collaboration-device-cleanup.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCollaborationDeviceCleanup` |
| `wework/e2e/desktop/modules/collaboration-device-registration-race.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudRegistrationDeletionRace` |
| `wework/e2e/desktop/modules/collaboration-executor-batch-tools.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createExecutorBatchToolsRegression` |
| `wework/e2e/desktop/modules/collaboration-exp-assistant-entry.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyAssistantEntrySingleton` |
| `wework/e2e/desktop/modules/collaboration-exp-issue-flows.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyCollaborationExpPrivateMessage` |
| `wework/e2e/desktop/modules/collaboration-exp-pane-verification.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertDesktopPanes` |
| `wework/e2e/desktop/modules/collaboration-exp-rhythm.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertNoStateAnimation` |
| `wework/e2e/desktop/modules/collaboration-exp-state-motion.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `assertNativeWorkOpened` |
| `wework/e2e/desktop/modules/collaboration-exp-viewport-flows.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyConclusionPreview` |
| `wework/e2e/desktop/modules/collaboration-guided-replies.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createGuidedReplies` |
| `wework/e2e/desktop/modules/collaboration-home-usability.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyCollaborationHomeUsability` |
| `wework/e2e/desktop/modules/collaboration-issue-detail-ui.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyReplyComposerUi` |
| `wework/e2e/desktop/modules/collaboration-issue-home.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyCollaborationIssueHome` |
| `wework/e2e/desktop/modules/collaboration-local-project-import.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyCollaborationLocalProjectImport` |
| `wework/e2e/desktop/modules/collaboration-manager-resume-input.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createCollaborationIssueReplies` |
| `wework/e2e/desktop/modules/collaboration-member-settings.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyCollaborationMemberSettings` |
| `wework/e2e/desktop/modules/collaboration-personal-home.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPersonalHomeStartWorkWithAssistants` |
| `wework/e2e/desktop/modules/collaboration-project-navigation.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `waitForLocalProjectNavigation` |
| `wework/e2e/desktop/modules/collaboration-settings-ux.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyLocalSettingsProjectVersion` |
| `wework/e2e/desktop/modules/collaboration-sidebar-navigation.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `expandCollaborationSpaces` |
| `wework/e2e/desktop/modules/comment-assignment-targets.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyCommentAssignmentTargets` |
| `wework/e2e/desktop/modules/comment-assignment.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyAssigneeShortcuts` |
| `wework/e2e/desktop/modules/composer-markdown-draft.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyComposerMarkdownDraftAcknowledgement` |
| `wework/e2e/desktop/modules/composer-network-isolation.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForBlockedChatGptRequest` |
| `wework/e2e/desktop/modules/composer-scroll-fade.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyComposerFadeAfterSubmit` |
| `wework/e2e/desktop/modules/computer-use-cancellation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyComputerUseCancellation` |
| `wework/e2e/desktop/modules/computer-use-host-menu.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyComputerUseHostMenu` |
| `wework/e2e/desktop/modules/computer-use-late-enable.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createComputerUseLateEnable` |
| `wework/e2e/desktop/modules/computer-use-script-state.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyComputerUseScriptState` |
| `wework/e2e/desktop/modules/concurrent-claude-homes.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `createConcurrentClaudeHomes` |
| `wework/e2e/desktop/modules/connector-account-switch.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyConnectorAccountSwitch` |
| `wework/e2e/desktop/modules/connector-mcp-client.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `withExecutorMcp` |
| `wework/e2e/desktop/modules/connector-native-turn.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForConnectorNativeTurn` |
| `wework/e2e/desktop/modules/connector-oauth-provider.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `startConnectorOAuthProvider` |
| `wework/e2e/desktop/modules/conversation-diagram-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `DIAGRAM_REGRESSION_RESPONSE` |
| `wework/e2e/desktop/modules/conversation-diagrams.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyConversationDiagrams` |
| `wework/e2e/desktop/modules/conversation-event-docker.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createConversationEventDocker` |
| `wework/e2e/desktop/modules/conversation-event-human-wait.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createEventHumanWait` |
| `wework/e2e/desktop/modules/conversation-event-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createConversationEventModel` |
| `wework/e2e/desktop/modules/conversation-event-source.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `createConversationEventSource` |
| `wework/e2e/desktop/modules/conversation-layout.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyWorktreeCreationStatus` |
| `wework/e2e/desktop/modules/conversation-menu-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudConversationMenu` |
| `wework/e2e/desktop/modules/conversation-navigation.mjs` | 需要 | verifyQueuedFollowUpNavigation 和 verifyUserMessageNavigation 由两种执行路径共同调用 |
| `wework/e2e/desktop/modules/conversation-panel-layout.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyConversationPanelLayout` |
| `wework/e2e/desktop/modules/conversation-reference-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `conversationReferenceReadEvents` |
| `wework/e2e/desktop/modules/conversation-search-contract.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `contractTerminal` |
| `wework/e2e/desktop/modules/conversation-short-layout.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertShortConversationTopAlignment` |
| `wework/e2e/desktop/modules/conversation-shortcuts.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyConversationShortcuts` |
| `wework/e2e/desktop/modules/core-dsh-ui-plugin-flows.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForSlotState` |
| `wework/e2e/desktop/modules/cross-slot-profile.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyCrossSlotProfile` |
| `wework/e2e/desktop/modules/custom-model-output-budget.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyOutputBudgetAndConnection` |
| `wework/e2e/desktop/modules/database-lock.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `holdDatabaseLock` |
| `wework/e2e/desktop/modules/delayed-recovery-handoff.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertDelayedRecoveryHandoffs` |
| `wework/e2e/desktop/modules/delivery-cloud-editing.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createCloudDeliveryEditingRegression` |
| `wework/e2e/desktop/modules/desktop-build-flows.mjs` | 需要 | verifyCloudProjectFlow：在选定设备启动，检查远端工具输出、队列、历史和 fork |
| `wework/e2e/desktop/modules/desktop-build-flows.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/desktop-cloud-login.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `signInDesktopCloud` |
| `wework/e2e/desktop/modules/desktop-server.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudRuntimeIdentity` |
| `wework/e2e/desktop/modules/dispatch-issue-boundary.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createDispatchIssueBoundaryRegression` |
| `wework/e2e/desktop/modules/dots-story-fixtures.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `assertLaunchUnchanged` |
| `wework/e2e/desktop/modules/dsh-runtime-cache.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyDownloadedDshRuntimeCache` |
| `wework/e2e/desktop/modules/dws-account-auth.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyDwsCloudAccount` |
| `wework/e2e/desktop/modules/electron-binary.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `resolveElectronBinary` |
| `wework/e2e/desktop/modules/electron-launch-arguments.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `resolveElectronLaunchArguments` |
| `wework/e2e/desktop/modules/electron-launch-arguments.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/embedded-browser-visibility.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `waitForEmbeddedBrowserVisibility` |
| `wework/e2e/desktop/modules/empty-capability-manifest-upgrade.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertEmptyManifestRecovery` |
| `wework/e2e/desktop/modules/empty-command-http-mcp.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `startEmptyCommandHttpMcp` |
| `wework/e2e/desktop/modules/execution-context-assertions.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `withExecutionContextAssertions` |
| `wework/e2e/desktop/modules/execution-environment-conflict.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyExecutionEnvironmentConflict` |
| `wework/e2e/desktop/modules/executor-restart-readiness.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForRestartedExecutor` |
| `wework/e2e/desktop/modules/executor-rpc.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `writeCodexModelConfig` |
| `wework/e2e/desktop/modules/external-browser-diagnostics.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `recordBrowserStartup` |
| `wework/e2e/desktop/modules/external-browser-fixture.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `prepareExternalBrowserFixture` |
| `wework/e2e/desktop/modules/external-browser-preread.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `preReadBrowserRuntime` |
| `wework/e2e/desktop/modules/failed-upgrade-retry.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `continueTask` |
| `wework/e2e/desktop/modules/failure-followup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `captureFailureFollowup` |
| `wework/e2e/desktop/modules/failure-followup.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/focus-paint.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `focusLayers` |
| `wework/e2e/desktop/modules/git-clone-recovery-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyGitCloneRecovery` |
| `wework/e2e/desktop/modules/github-auth-boundaries.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createGithubAuthBoundaries` |
| `wework/e2e/desktop/modules/github-auth-process.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属 |
| `wework/e2e/desktop/modules/github-auth-protocol.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createGithubAuthProtocol` |
| `wework/e2e/desktop/modules/github-manage-connection.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyGithubManageConnectionConsent` |
| `wework/e2e/desktop/modules/github-release-asset.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `fetchGithubReleaseAsset` |
| `wework/e2e/desktop/modules/goal-admission-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createGoalAdmissionRecovery` |
| `wework/e2e/desktop/modules/goal-completion-race.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `prepareGoalCompletionRace` |
| `wework/e2e/desktop/modules/goal-draft-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyGoalDraftNavigation` |
| `wework/e2e/desktop/modules/goal-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCloudGoalRestartRecoveryLifecycle` |
| `wework/e2e/desktop/modules/harness-app-bootstrap.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyLegacyWebSocketAuthentication` |
| `wework/e2e/desktop/modules/harness-app-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createLocalDshPlugin` |
| `wework/e2e/desktop/modules/harness-app-lifecycle.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `assertSmartAppAssetDigests` |
| `wework/e2e/desktop/modules/harness-app-model-configuration.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `modelRoutes` |
| `wework/e2e/desktop/modules/harness-app-models.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `waitForReleasedRoutes` |
| `wework/e2e/desktop/modules/harness-tool-result-order.d.mts` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readHarnessToolResultOrder` |
| `wework/e2e/desktop/modules/harness-tool-result-order.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readHarnessToolResultOrder` |
| `wework/e2e/desktop/modules/history-read-cancellation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyOlderHistoryReadCancellation` |
| `wework/e2e/desktop/modules/human-interaction-archived-task.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyArchivedTaskInteractionCleanup` |
| `wework/e2e/desktop/modules/human-interaction-composition.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPendingAnswerComposition` |
| `wework/e2e/desktop/modules/human-interaction-dismiss-all.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyDismissAll` |
| `wework/e2e/desktop/modules/human-interaction-dismiss.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyInteractionArchiving` |
| `wework/e2e/desktop/modules/human-interaction-identity-diagnostics.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `writeIssueInteractionIdentities` |
| `wework/e2e/desktop/modules/human-interaction-issue.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyHumanInteractionIssueAccepted` |
| `wework/e2e/desktop/modules/human-interaction-persistent-notice.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPersistentInteractionNoticeCase` |
| `wework/e2e/desktop/modules/human-interaction-time.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyInteractionTime` |
| `wework/e2e/desktop/modules/human-interaction-windows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyHumanInteractionAcrossWindows` |
| `wework/e2e/desktop/modules/idle-executor-pending-inventory.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPendingInventoryProjection` |
| `wework/e2e/desktop/modules/idle-executor-requests.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertIdleExecutorTraffic` |
| `wework/e2e/desktop/modules/independent-issue-draft.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyIndependentIssueDraft` |
| `wework/e2e/desktop/modules/inspect-before-start.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `withInspector` |
| `wework/e2e/desktop/modules/inspect-before-start.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/installed-source-preparation.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `installPreparedSource` |
| `wework/e2e/desktop/modules/installed-source-snapshot.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `restoreInstalledSourceSnapshot` |
| `wework/e2e/desktop/modules/installed-startup-history.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertInstalledStartupWithStaleHistory` |
| `wework/e2e/desktop/modules/interaction-draft-windows.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `waitFor` |
| `wework/e2e/desktop/modules/interrupted-rollback.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForInterruptedRollback` |
| `wework/e2e/desktop/modules/interval-upgrade-policy.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createIntervalUpgradeProbe` |
| `wework/e2e/desktop/modules/issue-activity-timeline.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCommentExecutionStatus` |
| `wework/e2e/desktop/modules/issue-activity-timestamps.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyIssueActivityTimestamps` |
| `wework/e2e/desktop/modules/issue-assignment-receipts.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyReceiptPermissions` |
| `wework/e2e/desktop/modules/issue-comment-selectors.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `issueCommentFormSelector` |
| `wework/e2e/desktop/modules/issue-comment-workflow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssueCommentWorkflow` |
| `wework/e2e/desktop/modules/issue-composer-layout.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertFullscreenIssueComposerColumnAtWindowSize` |
| `wework/e2e/desktop/modules/issue-conversation-drawers.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssueConversationDrawers` |
| `wework/e2e/desktop/modules/issue-delegation-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createIssueDelegationModel` |
| `wework/e2e/desktop/modules/issue-execution-activity-order.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyExecutionActivityOrder` |
| `wework/e2e/desktop/modules/issue-link-existing-task.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLinkExistingTask` |
| `wework/e2e/desktop/modules/issue-linked-tasks.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLinkedTasksScrolling` |
| `wework/e2e/desktop/modules/issue-personal-task-privacy.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssuePersonalTaskPrivacy` |
| `wework/e2e/desktop/modules/issue-question-reflow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssueQuestionReflow` |
| `wework/e2e/desktop/modules/issue-runtime-title-isolation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssueRuntimeTitleIsolation` |
| `wework/e2e/desktop/modules/issue-save-notification-flows.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifySilentIssueSaves` |
| `wework/e2e/desktop/modules/issue-transcript-transfer.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIssueTranscriptTransfer` |
| `wework/e2e/desktop/modules/issue-web-link.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyLocalIssueHasNoWebLink` |
| `wework/e2e/desktop/modules/layout-metrics.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `waitForElementTop` |
| `wework/e2e/desktop/modules/legacy-history-search.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLegacySearch` |
| `wework/e2e/desktop/modules/legacy-plugin-executor.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `assertHistoricalPackageUncached` |
| `wework/e2e/desktop/modules/local-board-unread.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalBoardUnread` |
| `wework/e2e/desktop/modules/local-harness-cli.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createClaudeCliAlias` |
| `wework/e2e/desktop/modules/local-issue-assignee-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalIssueAssigneeRecovery` |
| `wework/e2e/desktop/modules/local-personal-team-adoption.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalPersonalTeamAdoption` |
| `wework/e2e/desktop/modules/local-plugin-object-storage.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `LocalPluginObjectStorage` |
| `wework/e2e/desktop/modules/local-project-migration.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyLocalProjectMigration` |
| `wework/e2e/desktop/modules/macos-status-item.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertMacosStatusItem` |
| `wework/e2e/desktop/modules/macos-status-item.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/macos-upgrade-identity.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertMacosUpgradeIdentity` |
| `wework/e2e/desktop/modules/managed-plugin-root.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `managedRoot` |
| `wework/e2e/desktop/modules/managed-python.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPythonDownloadAccess` |
| `wework/e2e/desktop/modules/markdown-file-preview.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertMarkdownPreviewAndSource` |
| `wework/e2e/desktop/modules/marketplace-config-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `marketplaceSourcesMatch` |
| `wework/e2e/desktop/modules/mcp-app-cloud-positive.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPositiveMcpCloudOwnership` |
| `wework/e2e/desktop/modules/mcp-app-cloud-routing.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNativeMcpCloudRouting` |
| `wework/e2e/desktop/modules/mcp-concurrent-input-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyConcurrentMcpUserInput` |
| `wework/e2e/desktop/modules/mcp-concurrent-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `respondToConcurrentMcpInput` |
| `wework/e2e/desktop/modules/mcp-elicitation-evidence.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForRealMcpTimeout` |
| `wework/e2e/desktop/modules/mcp-elicitation-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyElicitationTimeout` |
| `wework/e2e/desktop/modules/mcp-elicitation-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createMcpElicitationModel` |
| `wework/e2e/desktop/modules/mcp-tool-results.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readMcpToolOutput` |
| `wework/e2e/desktop/modules/memory-tool-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForScenarioRequestCount` |
| `wework/e2e/desktop/modules/mobile-local-payload-builders.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `loadMobileLocalPayloadBuilders` |
| `wework/e2e/desktop/modules/mobile-project-management.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyMobileProjectManagement` |
| `wework/e2e/desktop/modules/mobile-runtime-questions.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createMobileRuntimeQuestions` |
| `wework/e2e/desktop/modules/model-catalog-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyModelCatalogRecovery` |
| `wework/e2e/desktop/modules/model-context-audit.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertNativeModelContext` |
| `wework/e2e/desktop/modules/model-matrix-audit.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertMatrixReports` |
| `wework/e2e/desktop/modules/model-native-catalog.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `nativeMatrixCatalogModel` |
| `wework/e2e/desktop/modules/model-progressive-contract.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertRequiredToolInventory` |
| `wework/e2e/desktop/modules/model-request-capture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `startModelRequestCapture` |
| `wework/e2e/desktop/modules/model-response-gates.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createModelResponseGates` |
| `wework/e2e/desktop/modules/model-sse.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `writeSseEvents` |
| `wework/e2e/desktop/modules/model-tool-calls.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `selectedToolCall` |
| `wework/e2e/desktop/modules/model-tool-catalog.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `normalizeDiscoveredTools` |
| `wework/e2e/desktop/modules/model-tool-output.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readPreparedQuestionAttachmentPath` |
| `wework/e2e/desktop/modules/model-wire-contract.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertCodeModeOutput` |
| `wework/e2e/desktop/modules/native-account-runtime-isolation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNativeAccountRuntimeIsolation` |
| `wework/e2e/desktop/modules/native-agent-mcp.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNativeAgentMcp` |
| `wework/e2e/desktop/modules/native-app-server.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `startNativeAppServer` |
| `wework/e2e/desktop/modules/native-approval-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `nativeApprovalModelResponse` |
| `wework/e2e/desktop/modules/native-catalog-size.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLargeNativeCatalog` |
| `wework/e2e/desktop/modules/native-cloud-authorization-client.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `nativeCloudAuthorizationFixture` |
| `wework/e2e/desktop/modules/native-cloud-authorization.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `authorizeNativeCloud` |
| `wework/e2e/desktop/modules/native-cloud-credential-snapshot.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `nativeCloudCredentialSnapshot` |
| `wework/e2e/desktop/modules/native-download-dialogs.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertNoNativeSaveDialog` |
| `wework/e2e/desktop/modules/native-file-holder.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForNativeFileHolder` |
| `wework/e2e/desktop/modules/native-keychain-preferences.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `prepareNativeKeychainPreferences` |
| `wework/e2e/desktop/modules/native-mcp-cleanup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `cleanupNativeMcpResources` |
| `wework/e2e/desktop/modules/native-mcp-environment.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNativeMcpEnvironment` |
| `wework/e2e/desktop/modules/native-plugin-approval.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `clickMacosNativeDecision` |
| `wework/e2e/desktop/modules/native-reply-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNativeReplyRecoveryAfterReload` |
| `wework/e2e/desktop/modules/native-tool-call-id.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readNativeCommandCallId` |
| `wework/e2e/desktop/modules/native-tray-state.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `nativeTrayStateScript` |
| `wework/e2e/desktop/modules/native-window-state.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForWindowState` |
| `wework/e2e/desktop/modules/new-task-board-association.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNewTaskBoardAssociation` |
| `wework/e2e/desktop/modules/office-preview-fixtures.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createLinkedDocumentFixture` |
| `wework/e2e/desktop/modules/overload-retry-timing.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertOverloadRetryTiming` |
| `wework/e2e/desktop/modules/packaged-component-resources.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `packagedComponentRoots` |
| `wework/e2e/desktop/modules/path-attachment-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifySideChatAttachmentIsolation` |
| `wework/e2e/desktop/modules/pending-interactions-tab.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPendingInteractionsTab` |
| `wework/e2e/desktop/modules/pending-task-tab-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPendingTaskAcrossTabs` |
| `wework/e2e/desktop/modules/performance-recording.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyPerformanceRecording` |
| `wework/e2e/desktop/modules/personal-bot-capabilities.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `startPersonalBotProbe` |
| `wework/e2e/desktop/modules/personal-claude-approvals.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyNegativeProbes` |
| `wework/e2e/desktop/modules/personal-issue-access.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPersonalIssueAccessRegression` |
| `wework/e2e/desktop/modules/personal-native-matrix.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `personalNativeMatrix` |
| `wework/e2e/desktop/modules/personal-team-cloud-adoption.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPersonalTeamCloudAdoption` |
| `wework/e2e/desktop/modules/plugin-account-auth-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createAccountAuthFixture` |
| `wework/e2e/desktop/modules/plugin-auth-coordination-evidence.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertBackgroundPluginAuthPaused` |
| `wework/e2e/desktop/modules/plugin-auth-coordination.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginAuthCoordination` |
| `wework/e2e/desktop/modules/plugin-auth-detail-refresh.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginAuthDetailRefresh` |
| `wework/e2e/desktop/modules/plugin-catalog-boundaries.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginCatalogBoundaries` |
| `wework/e2e/desktop/modules/plugin-composer-route-messaging.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPluginComposerRouteMessaging` |
| `wework/e2e/desktop/modules/plugin-concurrent-preparation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyConcurrentPluginPreparation` |
| `wework/e2e/desktop/modules/plugin-conversation-auth.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyConversationQrAuthorization` |
| `wework/e2e/desktop/modules/plugin-copied-source-reinstall.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginCopiedSourceReinstall` |
| `wework/e2e/desktop/modules/plugin-detail-cache-race.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginSettingsWriteRace` |
| `wework/e2e/desktop/modules/plugin-detail-resilience.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginDetailResilience` |
| `wework/e2e/desktop/modules/plugin-duplicate-delivery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginDuplicateDelivery` |
| `wework/e2e/desktop/modules/plugin-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCreatorAuthenticationToolkit` |
| `wework/e2e/desktop/modules/plugin-git-marketplace-versions.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyGitMarketplaceVersions` |
| `wework/e2e/desktop/modules/plugin-http-reinstall.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginHttpReinstall` |
| `wework/e2e/desktop/modules/plugin-install-update-resilience.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginInstallUpdateResilience` |
| `wework/e2e/desktop/modules/plugin-inventory-state.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginTogglePersistence` |
| `wework/e2e/desktop/modules/plugin-late-response-resilience.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginLateResponseResilience` |
| `wework/e2e/desktop/modules/plugin-lifecycle-package.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `publishLifecycleRelease` |
| `wework/e2e/desktop/modules/plugin-local-confirmation.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyPluginLocalConfirmation` |
| `wework/e2e/desktop/modules/plugin-local-sync.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyUncertainRecovery` |
| `wework/e2e/desktop/modules/plugin-native-auth.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginNativeAuth` |
| `wework/e2e/desktop/modules/plugin-offline-probe.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `waitForOfflinePluginSetupSockets` |
| `wework/e2e/desktop/modules/plugin-partial-inventory-resilience.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginPartialInventoryResilience` |
| `wework/e2e/desktop/modules/plugin-personal-inventory-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPersonalInventoryRecovery` |
| `wework/e2e/desktop/modules/plugin-personal-recipient-install.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPersonalRecipientManagedInstall` |
| `wework/e2e/desktop/modules/plugin-personal-uninstall-flow.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyAuthorAccountUninstall` |
| `wework/e2e/desktop/modules/plugin-personal-version-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRevocationDuringSubmission` |
| `wework/e2e/desktop/modules/plugin-python-chat.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPluginPythonChat` |
| `wework/e2e/desktop/modules/plugin-python-mcp.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPluginPythonMcp` |
| `wework/e2e/desktop/modules/plugin-reconciliation-busy.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginReconciliationBusy` |
| `wework/e2e/desktop/modules/plugin-registration-coordination.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifySupersededEmptyRegistration` |
| `wework/e2e/desktop/modules/plugin-regression-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertSurfaces` |
| `wework/e2e/desktop/modules/plugin-reinstall-status.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginReinstallStatus` |
| `wework/e2e/desktop/modules/plugin-runtime-diagnostics.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `collectPluginRuntimeDiagnostics` |
| `wework/e2e/desktop/modules/plugin-runtime-path-fixture.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertCurrentRuntime` |
| `wework/e2e/desktop/modules/plugin-scope-boundaries.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginScopeBoundaries` |
| `wework/e2e/desktop/modules/plugin-skill-hot-update.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createPluginSkillHotUpdate` |
| `wework/e2e/desktop/modules/plugin-source-continuation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginSourceContinuation` |
| `wework/e2e/desktop/modules/plugin-sync-disconnect.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginSyncDisconnect` |
| `wework/e2e/desktop/modules/plugin-sync-observer.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertRetainedPluginUnchanged` |
| `wework/e2e/desktop/modules/plugin-upgrade-fixture-cleanup.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `cleanupPluginUpgradeFixtures` |
| `wework/e2e/desktop/modules/plugin-upgrade-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPluginUpgrade` |
| `wework/e2e/desktop/modules/plugin-write-coordination.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIndependentPluginMutations` |
| `wework/e2e/desktop/modules/plugin-write-lease.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `holdPluginCoordinationFault` |
| `wework/e2e/desktop/modules/preferences-automation-flows.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifySitesAccessConfiguration` |
| `wework/e2e/desktop/modules/preparation-progress.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createPreparationObserver` |
| `wework/e2e/desktop/modules/process-exit-command.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `completeCommandOnProcessExit` |
| `wework/e2e/desktop/modules/project-agent-editing.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyArchivedAgentEditing` |
| `wework/e2e/desktop/modules/project-agent-routing-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyProjectAgentRoutingRecovery` |
| `wework/e2e/desktop/modules/project-chat-snapshot.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readProjectChatMessages` |
| `wework/e2e/desktop/modules/project-create-accessibility.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertCollaboratorSearchLayout` |
| `wework/e2e/desktop/modules/project-create-dialog-navigation.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `waitForProjectCreateClosed` |
| `wework/e2e/desktop/modules/project-create-dialog-regression.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyPrivateProjectCreation` |
| `wework/e2e/desktop/modules/project-create-focus-indicator.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyProjectFieldFocus` |
| `wework/e2e/desktop/modules/project-create-generated-group.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyGeneratedGroupDraft` |
| `wework/e2e/desktop/modules/project-create-group-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `handleProjectCreateGroupModel` |
| `wework/e2e/desktop/modules/project-create-interaction-checks.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertMobileInlineTarget` |
| `wework/e2e/desktop/modules/project-create-principles.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertReopenedGroupPrinciples` |
| `wework/e2e/desktop/modules/project-create-python-notice.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createProjectPythonNoticeRegression` |
| `wework/e2e/desktop/modules/project-create-reasoning-slider.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyReasoningSliderAccessibility` |
| `wework/e2e/desktop/modules/project-create-responsibilities.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `assertReopenedGroupResponsibility` |
| `wework/e2e/desktop/modules/project-create-template-navigation.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `confirmProjectTemplateConfiguration` |
| `wework/e2e/desktop/modules/project-create-test-utils.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertProjectCreateActionHit` |
| `wework/e2e/desktop/modules/project-identity-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalAndCloudProjectIdentity` |
| `wework/e2e/desktop/modules/project-only-navigation.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createProjectOnlyNavigationRegression` |
| `wework/e2e/desktop/modules/project-removal-completion.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyProjectRemovalCompletion` |
| `wework/e2e/desktop/modules/project-sidebar.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `ensureProjectExpandedInActiveSidebar` |
| `wework/e2e/desktop/modules/project-space-picker.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createProjectSpacePickerRegression` |
| `wework/e2e/desktop/modules/python-download-gate.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createPythonDownloadGate` |
| `wework/e2e/desktop/modules/question-answer-editor.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createQuestionAnswerEditorRegression` |
| `wework/e2e/desktop/modules/question-discussion-source-lookup.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyQuestionDiscussionSourceLookup` |
| `wework/e2e/desktop/modules/question-discussion-tabs.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyQuestionDiscussionTabs` |
| `wework/e2e/desktop/modules/read-conversation-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCollapseReadConversations` |
| `wework/e2e/desktop/modules/real-mail-server.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `startRealMailServer` |
| `wework/e2e/desktop/modules/real-object-storage.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `startRealObjectStorage` |
| `wework/e2e/desktop/modules/reject-model-upgrade.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `rejectModelWebSocketUpgrade` |
| `wework/e2e/desktop/modules/release-composition.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertReleaseComposition` |
| `wework/e2e/desktop/modules/release-startup-owner.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/remote-manager-cancellation.mjs` | 需要 | 用户在负责人执行面板点击停止，核对远端 dispatch、模型连接、事项和执行记录 |
| `wework/e2e/desktop/modules/remote-conversation-owner.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRemoteConversationOwnerRejection` |
| `wework/e2e/desktop/modules/renderer-cpu-profile.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `startRendererCpuProfile` |
| `wework/e2e/desktop/modules/repair-wework.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `createRepairWeWorkFlow` |
| `wework/e2e/desktop/modules/resilience-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyAnthropicEmptyResponseRecovery` |
| `wework/e2e/desktop/modules/response-protocol.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertMcpToolPlugin` |
| `wework/e2e/desktop/modules/retained-source-ownership.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertRetainedSourceOwnership` |
| `wework/e2e/desktop/modules/reupgrade-after-rollback.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `reupgradeAfterRollback` |
| `wework/e2e/desktop/modules/risky-command-approval-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRiskyCommandApproval` |
| `wework/e2e/desktop/modules/rollback-protection.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyRollbackProtection` |
| `wework/e2e/desktop/modules/running-history-fixtures.mjs` | 随场景 | 提供执行环境、模拟服务、登录或诊断数据，在所属用户故事中验证。入口 `assertLargeHistoryTransfer` |
| `wework/e2e/desktop/modules/running-history-responsiveness.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyTerminalHistoryRefresh` |
| `wework/e2e/desktop/modules/runtime-concurrency-execution.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createConcurrencyExecutionVerification` |
| `wework/e2e/desktop/modules/runtime-concurrency-settings.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyIndependentConcurrencySettings` |
| `wework/e2e/desktop/modules/runtime-event-proxy.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `maskedTextFrame` |
| `wework/e2e/desktop/modules/runtime-goal-concurrency.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createGoalConcurrencyVerification` |
| `wework/e2e/desktop/modules/runtime-im-question-understanding.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `interpretedImReplyEvents` |
| `wework/e2e/desktop/modules/runtime-im-questions.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createRuntimeImQuestions` |
| `wework/e2e/desktop/modules/runtime-input-answer-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertElicitationToolResult` |
| `wework/e2e/desktop/modules/runtime-notification-reconnect.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createRuntimeNotificationReconnect` |
| `wework/e2e/desktop/modules/runtime-queue-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `collectRuntimeQueueEvidence` |
| `wework/e2e/desktop/modules/runtime-read-admission.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `isTranscriptReadAdmissionBusy` |
| `wework/e2e/desktop/modules/runtime-receipt-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRuntimeReceiptRecovery` |
| `wework/e2e/desktop/modules/runtime-reconciliation-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createRuntimeReconciliationModel` |
| `wework/e2e/desktop/modules/runtime-request.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `invokeLocalHost` |
| `wework/e2e/desktop/modules/runtime-security.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRuntimeRequestSecurity` |
| `wework/e2e/desktop/modules/runtime-task-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForOwnerTask` |
| `wework/e2e/desktop/modules/runtime-transcript-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `runtimeTranscriptBlocks` |
| `wework/e2e/desktop/modules/runtime-transport-gates.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `runtimeTransportGates` |
| `wework/e2e/desktop/modules/runtime-work-refresh-burst.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRuntimeWorkRefreshBurst` |
| `wework/e2e/desktop/modules/runtime-work-silent-refresh.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRuntimeWorkSilentRefresh` |
| `wework/e2e/desktop/modules/scenario-progress.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForScenarioProgress` |
| `wework/e2e/desktop/modules/security-credential-flows.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyNativePluginAdmission` |
| `wework/e2e/desktop/modules/setup-rendering-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createSetupRenderingEvidence` |
| `wework/e2e/desktop/modules/shared-skill-runtime.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createSharedSkillRuntime` |
| `wework/e2e/desktop/modules/shared.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForE2EModelLabel` |
| `wework/e2e/desktop/modules/shell-command-response.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `shellCommandPollResponse` |
| `wework/e2e/desktop/modules/sidebar-hover.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifySidebarHoverLifecycle` |
| `wework/e2e/desktop/modules/simulated-device-identity.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `simulatedDeviceApplicationId` |
| `wework/e2e/desktop/modules/smart-app-archive-regression.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `assertNoStagingDirectories` |
| `wework/e2e/desktop/modules/smart-app-cookie-lifecycle.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `prepareSmartAppCookieRegression` |
| `wework/e2e/desktop/modules/smart-app-marketplace-identity.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifySmartAppMarketplaceIdentity` |
| `wework/e2e/desktop/modules/smart-app-running-install-guard.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyStoppedSmartAppInstallAllowed` |
| `wework/e2e/desktop/modules/sse-regression-response.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `writeSseRegressionResponse` |
| `wework/e2e/desktop/modules/stand-in-archive-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInArchiveRecovery` |
| `wework/e2e/desktop/modules/stand-in-archived-notification.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyArchivedStandInNotification` |
| `wework/e2e/desktop/modules/stand-in-assignment-backlog.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyAssignmentBacklogDuringTaskRead` |
| `wework/e2e/desktop/modules/stand-in-assignment-delivery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInAssignmentDelivery` |
| `wework/e2e/desktop/modules/stand-in-catalog-delivery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForDeliveredCloudCatalog` |
| `wework/e2e/desktop/modules/stand-in-cloud-dingtalk-story.mjs` | 需要 | 选择目标设备安装钉钉连接，检查账号设备、远端默认模型和首次客服会话，再恢复原设备。由 stand-in-cloud-device 调用 |
| `wework/e2e/desktop/modules/stand-in-cloud-dingtalk.mjs` | 需要 | 在云端助手设置打开钉钉，验证目标设备加载连接插件后显示安装、授权或添加范围的控件，且没有连接错误。由 stand-in-cloud-device 调用 |
| `wework/e2e/desktop/modules/stand-in-cloud-peer-client.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createStandInCloudPeerClient` |
| `wework/e2e/desktop/modules/stand-in-collection-lock.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyCollectionLockRecovery` |
| `wework/e2e/desktop/modules/stand-in-collection-timeout.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `seedCollectionTimeout` |
| `wework/e2e/desktop/modules/stand-in-connection-catalog.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInConnectionCatalog` |
| `wework/e2e/desktop/modules/stand-in-conversation-assignment-independence.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInConversationAssignmentIndependence` |
| `wework/e2e/desktop/modules/stand-in-coordinator.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStandInCoordinatorVerification` |
| `wework/e2e/desktop/modules/stand-in-daily-brief-story.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createDailyBriefStory` |
| `wework/e2e/desktop/modules/stand-in-device-discovery-burst.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInDeviceDiscoveryBurst` |
| `wework/e2e/desktop/modules/stand-in-dingtalk-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createStandInDingTalkFixture` |
| `wework/e2e/desktop/modules/stand-in-dingtalk-reply-story.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createDingTalkReplyStory` |
| `wework/e2e/desktop/modules/stand-in-direct-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createDirectRecoveryVerification` |
| `wework/e2e/desktop/modules/stand-in-event-failure-isolation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createEventFailureIsolation` |
| `wework/e2e/desktop/modules/stand-in-event-versions.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInEventVersions` |
| `wework/e2e/desktop/modules/stand-in-failure-notification.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStandInFailureRegression` |
| `wework/e2e/desktop/modules/stand-in-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `waitForStandInSchedulerCycle` |
| `wework/e2e/desktop/modules/stand-in-git-readonly.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createGitReadonlyVerification` |
| `wework/e2e/desktop/modules/stand-in-group-catch-up.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInGroupCatchUp` |
| `wework/e2e/desktop/modules/stand-in-group-message-scope.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInGroupMessageScope` |
| `wework/e2e/desktop/modules/stand-in-im-connections.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStandInImConnectionsStory` |
| `wework/e2e/desktop/modules/stand-in-instance-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInDeviceTurn` |
| `wework/e2e/desktop/modules/stand-in-instant-open.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyStandInInstantReturn` |
| `wework/e2e/desktop/modules/stand-in-local-device-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInLocalDeviceRecovery` |
| `wework/e2e/desktop/modules/stand-in-meeting-user-story.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createMeetingUserStory` |
| `wework/e2e/desktop/modules/stand-in-memory-consolidation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertMemoryReviewHiddenFromSidebar` |
| `wework/e2e/desktop/modules/stand-in-memory-context.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readSavedMemories` |
| `wework/e2e/desktop/modules/stand-in-onboarding-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createStandInFixtureSession` |
| `wework/e2e/desktop/modules/stand-in-orphan-binding-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyOrphanStandInRecovery` |
| `wework/e2e/desktop/modules/stand-in-participating-issues.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createParticipatingIssuesStory` |
| `wework/e2e/desktop/modules/stand-in-primary-dingtalk-connections.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPrimaryDingTalkConnections` |
| `wework/e2e/desktop/modules/stand-in-private-story-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `readStoryTaskEvidence` |
| `wework/e2e/desktop/modules/stand-in-profile-navigation.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyStandInProfileNavigation` |
| `wework/e2e/desktop/modules/stand-in-project-connections.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInProjectConnectionNames` |
| `wework/e2e/desktop/modules/stand-in-project-intake-boundary.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyProjectIntakeBoundary` |
| `wework/e2e/desktop/modules/stand-in-project-version-story.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createProjectVersionStory` |
| `wework/e2e/desktop/modules/stand-in-proposal-regression.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStandInProposalRegression` |
| `wework/e2e/desktop/modules/stand-in-resource-scope-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInCalendarPolicy` |
| `wework/e2e/desktop/modules/stand-in-retry-history.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `retryConversationHistory` |
| `wework/e2e/desktop/modules/stand-in-role-browser-checks.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStandInRoleBrowserChecks` |
| `wework/e2e/desktop/modules/stand-in-role-device-change.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInRoleDeviceChange` |
| `wework/e2e/desktop/modules/stand-in-role-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `seedStandInRoleFixture` |
| `wework/e2e/desktop/modules/stand-in-role-owner-followup.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createOwnerFollowupStory` |
| `wework/e2e/desktop/modules/stand-in-role-rework.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createRoleReworkStory` |
| `wework/e2e/desktop/modules/stand-in-round-assignment.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyRoundStandInAssignment` |
| `wework/e2e/desktop/modules/stand-in-schedule-activity.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInScheduleActivity` |
| `wework/e2e/desktop/modules/stand-in-schedule-update.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `withScheduleUpdate` |
| `wework/e2e/desktop/modules/stand-in-self-learning-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createTrainingModel` |
| `wework/e2e/desktop/modules/stand-in-session-settings.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyStandInSessionSettings` |
| `wework/e2e/desktop/modules/stand-in-source-archive.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createSourceArchiveRegression` |
| `wework/e2e/desktop/modules/stand-in-source-owner-task.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createSourceOwnerTaskStory` |
| `wework/e2e/desktop/modules/stand-in-source-story-evidence.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertStoryOutcome` |
| `wework/e2e/desktop/modules/stand-in-source-story-model.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createSourceStoryModel` |
| `wework/e2e/desktop/modules/stand-in-startup-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInStartupRecovery` |
| `wework/e2e/desktop/modules/stand-in-status-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyLocalStandInStatuses` |
| `wework/e2e/desktop/modules/stand-in-subscription-config.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createSubscriptionConfigRegression` |
| `wework/e2e/desktop/modules/stand-in-weekly-user-story.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createWeeklyUserStory` |
| `wework/e2e/desktop/modules/stand-in-welcome-daily-check.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createWelcomeDailyCheck` |
| `wework/e2e/desktop/modules/stand-in-welcome-materials.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createWelcomeMaterialStories` |
| `wework/e2e/desktop/modules/stand-in-workspace-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyStandInWorkspaceRecovery` |
| `wework/e2e/desktop/modules/startup-database-lock.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyStartupDatabaseLock` |
| `wework/e2e/desktop/modules/startup-fault-isolation.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyStartupFault` |
| `wework/e2e/desktop/modules/startup-gdb-handshake.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `parseStartupGdbReady` |
| `wework/e2e/desktop/modules/startup-gdb-probe.gdb` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果 |
| `wework/e2e/desktop/modules/startup-gdb-probe.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyStartupGdbContract` |
| `wework/e2e/desktop/modules/startup-gdb-probe.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/startup-gdb-smoke.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果 |
| `wework/e2e/desktop/modules/startup-gpu-evidence.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertStartupGpuEvidence` |
| `wework/e2e/desktop/modules/startup-gpu-launcher.sh` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果 |
| `wework/e2e/desktop/modules/startup-gpu-probe.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/startup-gpu-smoke.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `recordGpu` |
| `wework/e2e/desktop/modules/startup-live-writer.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createStartupLiveWriter` |
| `wework/e2e/desktop/modules/startup-native-stack.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `captureStartupNativeStack` |
| `wework/e2e/desktop/modules/startup-recovery.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyStartupRecovery` |
| `wework/e2e/desktop/modules/startup-splash-drag.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertStartupSplashDragRegions` |
| `wework/e2e/desktop/modules/streaming-command-cancellation.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStreamingCommandCancellationChecks` |
| `wework/e2e/desktop/modules/streaming-conversation-switching.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertRestoredMessageLayout` |
| `wework/e2e/desktop/modules/streaming-interactive-visualization.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `createInteractiveVisualizationChecks` |
| `wework/e2e/desktop/modules/streaming-oversized-event.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createOversizedEventChecks` |
| `wework/e2e/desktop/modules/streaming-text-completion.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStreamingCompletionChecks` |
| `wework/e2e/desktop/modules/streaming-text-composer-layout.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `createComposerLayoutChecks` |
| `wework/e2e/desktop/modules/streaming-text-content.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `createStreamingContentChecks` |
| `wework/e2e/desktop/modules/streaming-text-fixture.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForNewTaskRow` |
| `wework/e2e/desktop/modules/streaming-text-guidance-order.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStreamingGuidanceOrderChecks` |
| `wework/e2e/desktop/modules/streaming-text-panel-resize.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `createConversationPanelResizeChecks` |
| `wework/e2e/desktop/modules/streaming-text-plan-switch.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPlanConversationSwitch` |
| `wework/e2e/desktop/modules/streaming-text-rich-task-switch.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createRichTaskSwitchChecks` |
| `wework/e2e/desktop/modules/streaming-text-scrollbar.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `createConversationScrollbarChecks` |
| `wework/e2e/desktop/modules/streaming-text-switch-stability.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyConversationSwitchScrollStability` |
| `wework/e2e/desktop/modules/streaming-text-tools.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStreamingToolChecks` |
| `wework/e2e/desktop/modules/streaming-transcript-identity.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createStreamingTranscriptIdentityChecks` |
| `wework/e2e/desktop/modules/streaming-visualization-scroll.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createVisualizationScrollChecks` |
| `wework/e2e/desktop/modules/subagent-request.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `nativeSubagentCompletionPayload` |
| `wework/e2e/desktop/modules/subagent-request.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/task-delivery-issue.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createTaskDeliveryIssueRegression` |
| `wework/e2e/desktop/modules/task-feedback-model-identity.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertFeedbackModelSnapshot` |
| `wework/e2e/desktop/modules/task-flow-main.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyPermissionModes` |
| `wework/e2e/desktop/modules/task-state-flows.mjs` | 需要 | verifyCompletedTurnFork：从目标 executorHome 的任务索引读取派生关系 |
| `wework/e2e/desktop/modules/telemetry-consent.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyStaleTelemetryOptInRejected` |
| `wework/e2e/desktop/modules/telemetry-consent.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/template-deletion-flow.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyTemplateDeletion` |
| `wework/e2e/desktop/modules/temporary-chat-cache-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyTemporaryChatCacheRecovery` |
| `wework/e2e/desktop/modules/temporary-chat-capability-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `restartTemporaryChatCapabilities` |
| `wework/e2e/desktop/modules/temporary-chat-file-preview.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createTemporaryChatFilePreview` |
| `wework/e2e/desktop/modules/temporary-chat-legacy-recovery.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `assertExpiredLegacyTemporaryChat` |
| `wework/e2e/desktop/modules/temporary-chat-log.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForTemporaryChatLog` |
| `wework/e2e/desktop/modules/terminal-compatibility-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyTerminalWireCompatibility` |
| `wework/e2e/desktop/modules/terminal-history-search.mjs` | 需要 | cloud-history-search 调用 verifyTerminalHistorySearch 和 verifyNativeTerminalHistorySearch 验证命中与定位 |
| `wework/e2e/desktop/modules/transcript-restoration.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForRestoredTranscript` |
| `wework/e2e/desktop/modules/transport-fault-proxy.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `TransportFaultProxy` |
| `wework/e2e/desktop/modules/unconfigured-issue-archive.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyUnconfiguredAssignment` |
| `wework/e2e/desktop/modules/unread-badge.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForUnreadBadge` |
| `wework/e2e/desktop/modules/unstarted-activation-fixture.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `seedUnstartedActivation` |
| `wework/e2e/desktop/modules/update-preparation-progress.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `waitForUpdatePreparation` |
| `wework/e2e/desktop/modules/upgrade-auxiliary-history.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createUpgradeAuxiliaryHistory` |
| `wework/e2e/desktop/modules/upgrade-conversation-continuity.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createUpgradeConversationContinuity` |
| `wework/e2e/desktop/modules/upgrade-credentials.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `credentialAssertionScript` |
| `wework/e2e/desktop/modules/upgrade-goal-continuity.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createUpgradeGoalContinuity` |
| `wework/e2e/desktop/modules/upgrade-model-binding.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `verifyLegacyModelBindings` |
| `wework/e2e/desktop/modules/upgrade-recovery-consent.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `confirmUpgradeRecovery` |
| `wework/e2e/desktop/modules/upgrade-request-route.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `upgradeTransportScript` |
| `wework/e2e/desktop/modules/upgrade-request-route.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/upgrade-selected-composition.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `assertUpgradeComposition` |
| `wework/e2e/desktop/modules/upgrade-startup-probe.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyUpgradeStartup` |
| `wework/e2e/desktop/modules/upgrade-stopped-diagnostics.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `retainUpgradeReleaseDiagnostics` |
| `wework/e2e/desktop/modules/upgrade-team-continuity.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createUpgradeTeamContinuity` |
| `wework/e2e/desktop/modules/upgrade-update-server.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createUpgradeUpdateServer` |
| `wework/e2e/desktop/modules/upgrade-user-environment.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `upgradeUserEnvironment` |
| `wework/e2e/desktop/modules/upgrade-user-home.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `resolveUpgradeUserHome` |
| `wework/e2e/desktop/modules/upgrade-writer-wait.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `startUpgradeWriter` |
| `wework/e2e/desktop/modules/upgrade-writer-wait.test.mjs` | 无需独立执行 | 单元或 runner 合约测试，行为覆盖由调用它的桌面场景承担 |
| `wework/e2e/desktop/modules/verify-assistant-team.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyAssistantTeam` |
| `wework/e2e/desktop/modules/visualization-fixture-command.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createVisualizationFixtureWriteCommand` |
| `wework/e2e/desktop/modules/wait.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `waitForValue` |
| `wework/e2e/desktop/modules/window-attachment-flows.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyAttachmentOnlySidebarLifecycle` |
| `wework/e2e/desktop/modules/windows-download-dialog.ps1` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `Set` |
| `wework/e2e/desktop/modules/windows-network-diagnostics.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `observeWindowsSocketExhaustion` |
| `wework/e2e/desktop/modules/workbench-component-publication.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyWindowsComponentPublication` |
| `wework/e2e/desktop/modules/workbench-control-collaboration.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createWorkbenchControlCollaboration` |
| `wework/e2e/desktop/modules/workbench-desktop-startup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyWindowsDesktopDataStartup` |
| `wework/e2e/desktop/modules/workbench-home.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `createWorkbenchHomeScenario` |
| `wework/e2e/desktop/modules/workbench-log-startup.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyMacosLogStartup` |
| `wework/e2e/desktop/modules/workbench-missing-user-data.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyMissingDesktopUserData` |
| `wework/e2e/desktop/modules/workbench-schema-compatibility.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyWorkbenchSchemaCompatibility` |
| `wework/e2e/desktop/modules/workspace-agent-setup.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `verifyWorkspaceAgentDisplayNames` |
| `wework/e2e/desktop/modules/workspace-attachment-evidence.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `assertRuntimeTaskAttachments` |
| `wework/e2e/desktop/modules/workspace-file-access-flow.mjs` | 需要 | workspace-attachments 的远端工作区外文件访问协议检查 |
| `wework/e2e/desktop/modules/workspace-file-chunks-flow.mjs` | 需要 | workspace-attachments 的远端分块传输协议断言，不单独计作桌面发起任务 |
| `wework/e2e/desktop/modules/workspace-flows.mjs` | 需要 | 涉及任务执行、设备绑定、消息结果或执行环境状态。入口 `waitForAttribute` |
| `wework/e2e/desktop/modules/workspace-git-review-flow.mjs` | 需要 | workspace-attachments 直接向 CLOUD_DEVICE_ID 发送 Git 命令，验证暂存与未暂存差异 |
| `wework/e2e/desktop/modules/workspace-review-refresh-flow.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyWorkspaceReviewRefresh` |
| `wework/e2e/desktop/modules/workspace-tab-return.mjs` | 需要 | 涉及任务、设备状态或执行结果；云端故事须核对所选设备及相应的任务或设备侧结果。入口 `verifyWorkspaceTabReturn` |
| `wework/e2e/desktop/modules/zip-fixtures.mjs` | 随场景 | 为调用场景提供协议、数据、诊断或等待条件；在调用方核对任务执行归属。入口 `createZipFixture` |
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
| `wework/e2e/desktop/scenarios/app-upgrade.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/archived-fork-cleanup.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/archived-worktree-cleanup.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/async-turn-hooks.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/background-request-isolation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `verifyDshHttpFailures` |
| `wework/e2e/desktop/scenarios/browser-chrome-focus.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyBrowserChromeFocus` |
| `wework/e2e/desktop/scenarios/browser-download-policy-regression.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyBrowserDownloadPolicy` |
| `wework/e2e/desktop/scenarios/browser-history-resume-regression.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyBrowserHistoryResume` |
| `wework/e2e/desktop/scenarios/browser-video-settings-regression.mjs` | 无需独立执行 | 验收对象是桌面布局、导航、编辑或视图状态，工作台渲染层可单独验证。入口 `verifyInterleavedVideoSettings` |
| `wework/e2e/desktop/scenarios/bulk-worktree-archive.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/catalog-auto-compaction.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createCatalogAutoCompactionVerification` |
| `wework/e2e/desktop/scenarios/claude-runtime.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/clipboard-history-image.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/clipboard-images-with-send.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/cloud-http-authorization.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/cloud-login-proxy.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/cloud-model-recovery.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/cloud-runtime-recovery.scenario.mjs` | 需要 | cloud-model-recovery 装配问答附件及云端恢复流程 |
| `wework/e2e/desktop/scenarios/codex-catalog-context.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createCatalogContextVerification` |
| `wework/e2e/desktop/scenarios/codex-catalog-reasoning.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `verifyCatalogReasoning` |
| `wework/e2e/desktop/scenarios/codex-cloud-config-recovery.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/codex-invalid-launch-cwd.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/codex-native-catalog.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/codex-notification-isolation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/codex-responses-continuation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-agent-delegation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-app-queue-identity.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-board-move-recovery.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-delivery-editing.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-exp.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-external-agents.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-human-round-resume.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-issue-assignment-activity.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-issue-comment-attachments.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-issue-mcp-comments.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-issue-task-discovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-local-agent-dispatch.scenario.mjs` | 需要 | 本地事项指派有远端对应故事 collaboration-remote-agent-dispatch，设备和 API 各自真实 |
| `wework/e2e/desktop/scenarios/collaboration-local-group-cancellation.scenario.mjs` | 需要 | 从负责人动态进入规划会话并点击暂停，检查模型连接中断及取消终态；远端小组使用 remote-manager-cancellation 对应验证 |
| `wework/e2e/desktop/scenarios/collaboration-local-group-coordinate.scenario.mjs` | 需要 | 本地小组调度有远端对应故事 collaboration-remote-group-coordinate |
| `wework/e2e/desktop/scenarios/collaboration-local-status-automation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-milestones.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-personal-device-self-use.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-personal-issues.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-remote-agent-dispatch.scenario.mjs` | 需要 | 授权远端执行环境后指派事项，核对运行与完成记录的 runtimeDeviceId 以及独立工作目录 |
| `wework/e2e/desktop/scenarios/collaboration-remote-group-coordinate.scenario.mjs` | 需要 | 配置远端设备，指派协作小组，核对成员继续执行的设备 ID 和会话绑定 |
| `wework/e2e/desktop/scenarios/collaboration-runtime-reconciliation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-shared-core.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-template-app-device-routing.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-template-offline-device-routing.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-templates.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/collaboration-worktree-policy.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/component-update.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createTarArchive` |
| `wework/e2e/desktop/scenarios/computer-use.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/connection-observation-storage.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/connector-oauth.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/consecutive-questions.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/consecutive-task-archive.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/context-compaction.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/conversation-event-control-context.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/conversation-event-remote-docker.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/conversation-event-wakeup.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/conversation-mention.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/coordination-arrangements.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/coordination-dispatch-limit.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/coordination-history.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/coordination-runtime.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/desktop-device-identity.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/device-artifact-declaration.scenario.mjs` | 需要 | 基于设备 API 的任务保留独立下载断言。云端项目故事复用 runtimeArtifact.verify，实际在 Wework 发起任务、检查目标设备并打开产物 |
| `wework/e2e/desktop/scenarios/dots-closed-loops.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/dsh-owner-capture.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/embedded-browser-agent.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/executor-retry-status.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/executor-stream-recovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/follow-up-message-visibility.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-native-command.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-output-identity.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-overload-recovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-resume-route.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-state-sync.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-stopped-state.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/goal-stream-order.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/harness-apps.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/html-interactions.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/human-interactions.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/idle-executor-requests.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/idle-filesystem-io.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/inbox-command-approval.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/initial-goal-image.scenario.mjs` | 需要 | 通过 set-goal-button 在首条消息附 PNG；核对模型收到一次原图、目标在同一原生 turn 完成。云端复用 workspace-attachments 的远端项目与任务所有权断言 |
| `wework/e2e/desktop/scenarios/interaction-reminder-device-scope.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/interrupted-context-compaction.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createInterruptedCompactionScenario` |
| `wework/e2e/desktop/scenarios/issue-human-handoff.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/issue-notification-read.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/issue-reference-open.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/loaded-compaction-profile.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createLoadedCompactionProfileVerification` |
| `wework/e2e/desktop/scenarios/local-artifact-declaration.scenario.mjs` | 需要 | verify 校验真实声明命令生成的产物元数据、唯一引用卡、相对路径预览和重载恢复；云端复用同一验证函数 |
| `wework/e2e/desktop/scenarios/local-task-project-path-collision.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/local-terminal.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/mcp-app-session-regression.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `verifyMcpReplacementSession` |
| `wework/e2e/desktop/scenarios/mcp-apps.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/mcp-discovery-network-regression.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `verifyMcpDiscoveryNetworkFailure` |
| `wework/e2e/desktop/scenarios/mcp-resume-recovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/mobile-local-payload.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/mobile-worktrees.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/model-overload-recovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/model-sse-parsing.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/native-guidance.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/native-lifecycle.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/ordinary-mcp-regression.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createOrdinaryMcpRegression` |
| `wework/e2e/desktop/scenarios/paste-image-send.scenario.mjs` | 需要 | 粘贴后立即按回车，在相应用户消息中检查图像及回复；云端复用相同函数并核对任务 ID、设备 ID 和目录 |
| `wework/e2e/desktop/scenarios/personal-native-matrix.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/platform-task-continuation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-account-auth.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-background-sync-isolation.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-collaboration-composer-isolation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-development.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-installation.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-legacy-upgrade.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-package-integrity-recovery.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-periodic-reconcile.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-runtime-path-recovery.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-runtime-route-refresh.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-toggle-persistence.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/plugin-uninstall-resilience.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/process-explorer-lifecycle.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-assignment-notification.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-automation.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-coordination.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-coordinator-publication.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-create-people.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-member-overrides.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/project-space-tool-discovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/python-runtime.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/question-discussion.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/quota-recovery.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/release-package-startup.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyEmbeddedNodeSkillRuntime` |
| `wework/e2e/desktop/scenarios/remote-task-access.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/remote-worktree-access.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/renderer-storage.scenario.mjs` | 随场景 | 组合场景含界面、设备或协议验证，应按具体步骤区分桌面操作与执行器断言。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/reply-prediction-auth.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/reply-prediction-official.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/responses-api-gateway.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `verifyResponsesApiGateway` |
| `wework/e2e/desktop/scenarios/responses-tool-compatibility.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/retained-upgrade-baseline.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/running-conversation-history.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/runtime-input-answer-persistence.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/runtime-load-performance.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/runtime-policy.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/runtime-task-queue.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/security-boundaries.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/serialized-calendar-arrangements.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-action-confirmation.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-alternate-source.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-assignment-notifications.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-assignment-recovery.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-assignment-suite.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-automation-assignment.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-cli.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-cloud-default-entry.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-cloud-device.scenario.mjs` | 需要 | verifyLocalTurn、verifyCloudTurn、verifyStoppedTurn 分别在两台设备发送、停止和重开会话，并向对应 executor 请求任务与线程 |
| `wework/e2e/desktop/scenarios/stand-in-cloud.scenario.mjs` | 需要 | 验证跨设备执行、接入、授权、环境同步或远端任务恢复，需要区分被操作的设备和桌面宿主。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-connections.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-context.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-controls.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-delegation-context.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-email.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-git.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-identities.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-issue-conversations.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-issue-delegation.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-list-confirmation.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-mcp.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-memory-learning.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-model-catalog.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-model-execution.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `verifyCloudModelRecovery` |
| `wework/e2e/desktop/scenarios/stand-in-model-interface.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-native-chat.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-notifications.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-onboarding-and-processing.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-onboarding-skip.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-permissions.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-personal-task.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-plugin-bridge.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-processing.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-profile-with-review.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-profile.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-role-delegation-cross-device.scenario.mjs` | 需要 | 在角色配置界面选择 CLOUD_DEVICE_ID，核对角色 executionDeviceId、派发记录 deviceId 和远端任务 |
| `wework/e2e/desktop/scenarios/stand-in-role-delegation.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-scheduled-context.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-self-learning.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-sessions.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-shared-settings.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-sharing.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-teams.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-telemetry.scenario.mjs` | 需要 | verify 在聊天中发送请求，等待 stand_in_execution_completed 并核对事件唯一性及隐私保护；设备侧执行遥测应覆盖远端 |
| `wework/e2e/desktop/scenarios/stand-in-welcome.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in-workspace.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/stand-in.scenario.mjs` | 需要 | 被调度的助手、连接、角色或任务随设备身份变化，须在目标设备核对该故事的结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/startup-fault-isolation.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/streaming-subagent-guidance.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/streaming-text.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/subagent-command-approval.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/subagent-mcp-approval.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/system-pac.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/system-proxy.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/task-attachments.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/task-completion-notifications.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/task-share-as-issue.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/telemetry-policy.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/temporary-chat.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/transcript-sync.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/tray-lifecycle.scenario.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/tray-position.mjs` | 无需独立执行 | 验证桌面安装、启动、系统集成或测试进程生命周期；由宿主侧检查结果。入口 `verifyTrayPositionPersistence` |
| `wework/e2e/desktop/scenarios/workbench-control.scenario.mjs` | 需要 | 任务用户故事需检查目标设备的执行、消息、文件或状态；已有本地场景不能单独作为云端通过证据。入口 `createDesktopScenario` |
| `wework/e2e/desktop/scenarios/workbench-mode.scenario.mjs` | 无需独立执行 | 此检查针对宿主、界面、项目配置或已安装应用的升级恢复。入口 `createDesktopScenario` |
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
