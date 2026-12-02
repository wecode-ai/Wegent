---
sidebar_position: 86
---

# 桌面场景 q–z 执行器审计

范围为 Git 跟踪的 `wework/e2e/desktop/scenarios/[q-z]*` 全部 82 个文件。所有文件均已读取。表中的未定位或未核实表示缺少可追溯的等价断言，不能计入已完成对齐。组合入口需结合调用场景理解，同一用户故事只统计一次。

| 文件 | 检查位置或共享流程 | 云端映射与证据边界 |
| --- | --- | --- |
| `question-discussion.scenario.mjs` | createQuestionAnswerEditorRegression、verifyQuestionDiscussionTabs、verifyQuestionDiscussionSourceLookup | cloud-question-attachments / verifySocketAnswer 在同一云端任务的问题卡填入草稿，打开侧聊核对预填的原问题，编辑讨论草稿并收起、重开面板确认草稿保留，关闭后检查多行答复仍在，再随文件提交。讨论标签切换、历史来源跳转及编辑器焦点仍缺完整云端断言。 |
| `quota-recovery.scenario.mjs` | createCloudConfigModelService | resilience 验证限流恢复；配额重置后多个 Goal 的取消、清空与后继任务不重复执行未核实。 |
| `release-package-startup.scenario.mjs` | assertCompressedHostUpdatePackage、verifyWindowsProfileOwnedAssets、verifyEmbeddedNodeSkillRuntime | 发行包启动、签名、宿主 Node 与 Windows 配置目录检查；由打包平台验证。 |
| `remote-task-access.scenario.mjs` | verifyLiveStreaming、assertStreaming、createRevoked | 移动端访问本机任务，检查流式读取、权限撤销和拒绝访问；属于远程访问本地执行器。 |
| `remote-worktree-access.scenario.mjs` | verifyMobileProjectManagement、createTaskAccess | 移动客户端管理本机项目及任务授权；cloud-worktree-tools 对云端工作树的文件与终端作独立验证。 |
| `renderer-storage.scenario.mjs` | createRepairWeWorkFlow、verifyWorkbenchBackgroundSurfaces、verifyComposerDraftRecovery | 本机修复、窗口背景及输入框草稿恢复，属桌面存储。 |
| `reply-prediction-auth.scenario.mjs` | assertRedactedTask | model-routing 在目标云端设备恢复对话后启用回复预测，校验预测请求的鉴权头和输入框建议，从设备读取带线程 ID 的任务并检查不含测试凭据。预测鉴权失败后恢复仍需云端证据。 |
| `reply-prediction-official.scenario.mjs` | createCloudConfigModelService | 本机项目使用官方预测服务；未核实云端任务的预测及恢复。 |
| `responses-api-gateway.scenario.mjs` | verifyRuntime、verifyRouting、verifyResponsesApiGateway | 同文件 verifyRouting 按 CLOUD_DEVICE_ID 核对网关路由；由 API 创建的请求仅证明网关协议。 |
| `responses-tool-compatibility.scenario.mjs` | 场景 verify / handleHttp | 检查本地、云端模型及原生工具和写入文件；模型来源与执行设备是两项属性，未定位每轮的云端任务索引。 |
| `retained-upgrade-baseline.scenario.mjs` | createUpgradeScenario、assertRetainedSourceOwnership | 历史安装包所有权、更新与回滚，属宿主发行验证。 |
| `running-conversation-history.scenario.mjs` | verifyNativeTerminalHistorySearch、verifyMoveToProject、assertMovedProject | conversation-state 验证历史恢复；搜索旧缓存、终端历史、移动项目及历史读取期间的响应性缺同条件云端证据。 |
| `runtime-input-answer-persistence.scenario.mjs` | assertAnswerSummary、assertAcceptedAnswerCached、createPersistenceScenario | cloud-question-attachments 验证云端答案到达；本机暂停夹具下已接收答案的缓存、恢复尚无同条件证据。 |
| `runtime-load-performance.scenario.mjs` | 场景 verify / handleHttp | 显式创建本地项目测量载入延迟；宿主资源基准不证明云端任务响应性能。 |
| `runtime-policy.scenario.mjs` | 场景 verify / handleHttp | 本机项目中策略更新后卸载并重启原会话、压缩后旧策略消失；未核实云端持久化结果。 |
| `runtime-task-queue.scenario.mjs` | verifyQueuedWorktreeCancellation、assertQueuePosition、assertRestoredFollowUps | cloud-worktree-queued-cancel 及 resilience 验证设备队列撤回、优先级、强制执行和后台排空。独立并发设置、Goal 并发、看板刷新另有断言。 |
| `security-boundaries.scenario.mjs` | verifyNativePluginAdmission、createLinkedDocumentFixture、createLocalProject | 宿主插件准入、凭据暴露与关联文档安全；不计为模型任务运行。 |
| `serialized-calendar-arrangements.scenario.mjs` | createExistingScenario | 日历事件串行处理；未定位在云端设备按相同顺序处理积压事件的断言。 |
| `stand-in-action-confirmation.scenario.mjs` | 场景 verify / handleHttp | 未定位以下完整行为在目标云端任务上的等价断言：处理需要用户确认的操作 |
| `stand-in-alternate-source.scenario.mjs` | createBridgeScenario | 设备配置或宿主界面验收：安装指定来源的连接依赖并验证资源 |
| `stand-in-assignment-notifications.scenario.mjs` | verifyArchivedStandInNotification、verifySelfReassignment | 未定位以下完整行为在目标云端任务上的等价断言：重指派、归档通知与执行状态 |
| `stand-in-assignment-recovery.scenario.mjs` | verifyOrphanStandInRecovery、verifyStandInStartupRecovery、verifyStandInWorkspaceRecovery | 未定位以下完整行为在目标云端任务上的等价断言：恢复中断指派和孤立任务 |
| `stand-in-assignment-suite.scenario.mjs` | createEventFailureIsolation、verifyAssignmentBacklogDuringTaskRead、createParticipatingIssuesStory | 组合调用：组合指派、自动化、隔离及任务读取期间积压处理；各子场景的设备归属分别核对。 |
| `stand-in-automation-assignment.scenario.mjs` | createHash | 未定位以下完整行为在目标云端任务上的等价断言：自动规则触发指派 |
| `stand-in-cli.scenario.mjs` | createDingTalkReplyStory、createDirectRecoveryVerification、createSourceOwnerTaskStory | 设备配置或宿主界面验收：CLI 插件协议访问、权限和故障恢复 |
| `stand-in-cloud-default-entry.scenario.mjs` | assertStandInAccountDevice | 从设备 B 对云端 A 的助手发送消息，peerIndex 记录 A 的线程，B 上同一身份任务保留独立线程。禁止 A 的远程访问后重新选择 B，核对两台设备的原线程仍存在。 |
| `stand-in-cloud-device.scenario.mjs` | verifyLocalTurn、verifyCloudTurn、verifyConcurrentReply | 本文件 verifyLocalTurn 与 verifyCloudTurn 分别验证选定设备的任务、线程、回复、停止、重开。 |
| `stand-in-cloud.scenario.mjs` | verifyRemoteStandInProjectScope、assertStandInAccountDevice、createIssue | 本文件 verifyCloudAssignmentReceipts 与 verifyRemoteStandInProjectScope 检查远端收据及项目范围。 |
| `stand-in-connections.scenario.mjs` | verifyStandInSessionSettings、verifyStandInGroupMessageScope、createLocalCollaborationProject | 设备配置或宿主界面验收：编辑连接并检查群聊范围和会话设置 |
| `stand-in-context.scenario.mjs` | createIdentities、createRecallStory | stand-in-cloud-device / createRecallStory.verify 检查目标云端执行器的来源任务与事实。 |
| `stand-in-controls.scenario.mjs` | createLocalCollaborationProject | 本文件仅编辑和保存项目助手配置，检查设置版本、提示与禁用状态，没有发起任务。设备停止生命周期由 stand-in-cloud-device 同时检查本机与远端；配置草稿的存储验收保留在原入口。 |
| `stand-in-delegation-context.scenario.mjs` | createInterface | 组合调用：复用模型界面并检查执行上下文；各子场景的设备归属分别核对。 |
| `stand-in-email.scenario.mjs` | createWelcomeDailyCheck、createDailyBriefStory | 未定位以下完整行为在目标云端任务上的等价断言：助手访问邮箱并产生处理活动 |
| `stand-in-git.scenario.mjs` | createGitReadonlyVerification、assertStandInAccountDevice、verifyGitBeforeSelection | 设备配置或宿主界面验收：选择 Git 连接资源和设备 |
| `stand-in-identities.scenario.mjs` | createStandInDingTalkFixture、createStandInProposalRegression、verifyStandInLocalDeviceRecovery | 设备配置或宿主界面验收：身份入口与本地设备恢复 |
| `stand-in-issue-conversations.scenario.mjs` | verifyStandInConversationAssignmentIndependence、verifyStandInRoleDeviceChange | verifyStandInRoleDeviceChange 在界面切换角色到在线云端执行器；新事项绑定目标设备和任务 ID，该设备直接读取已完成的任务和线程，源设备查询返回 task_not_found。旧事项追问仍在原线程；角色返回后检查权限重置。会话与指派独立性的原始检查在转移前执行。 |
| `stand-in-issue-delegation.scenario.mjs` | createIssueDelegationModel | 未定位以下完整行为在目标云端任务上的等价断言：向项目智能体委派事项 |
| `stand-in-list-confirmation.scenario.mjs` | assertStandInAccountDevice、createWork | 原场景先断言 settings.executionDeviceId 等于 local.deviceId，确认为本地文件操作。云端 resilience 验证任务内手动/自动审批，尚缺从助手活动列表进入同类确认请求的远端验收。 |
| `stand-in-mcp.scenario.mjs` | 场景 verify / handleHttp | 设备配置或宿主界面验收：MCP 连接依赖授权拒绝及恢复 |
| `stand-in-memory-learning.scenario.mjs` | createMemoryConsolidation | 未定位以下完整行为在目标云端任务上的等价断言：查看并处理助手学习记忆 |
| `stand-in-model-catalog.scenario.mjs` | assertStandInAccountDevice | 设备配置或宿主界面验收：设置中选择模型目录 |
| `stand-in-model-execution.scenario.mjs` | createCatalogScenario、createSubscriptionConfigRegression、verifyCloudModelRecovery | 未定位以下完整行为在目标云端任务上的等价断言：设置执行模型并观察模型恢复 |
| `stand-in-model-interface.scenario.mjs` | createExistingScenario | 设备配置或宿主界面验收：设置模型及执行界面 |
| `stand-in-native-chat.scenario.mjs` | verifyConcurrentReply、verifyTurn、verifyArchiveRecovery | stand-in-cloud-device / verifyConcurrentReply 共用子代理追问和属主 transcript 断言；本文件外观及归档恢复另行验证。 |
| `stand-in-notifications.scenario.mjs` | verifyStandInArchiveRecovery、createLocalCollaborationProject、assertInboxReady | 未定位以下完整行为在目标云端任务上的等价断言：通知进入任务后从会话追问 |
| `stand-in-onboarding-and-processing.scenario.mjs` | createOnboarding、createProcessing | 组合调用：依次运行跳过引导和处理流程；各子场景的设备归属分别核对。 |
| `stand-in-onboarding-skip.scenario.mjs` | createLocalCollaborationProject、verifyChatModel、verifyProjectMenuDismissal | 未定位以下完整行为在目标云端任务上的等价断言：跳过引导后选择角色模型发起会话 |
| `stand-in-permissions.scenario.mjs` | assertRole | 设备配置或宿主界面验收：协作项目角色与操作权限 |
| `stand-in-personal-task.scenario.mjs` | assertCollaboration、assertCompleted | 未定位以下完整行为在目标云端任务上的等价断言：从助手创建个人任务并检查完成 |
| `stand-in-plugin-bridge.scenario.mjs` | createSourceArchiveRegression、verifyStandInResourceScopes、verifyStandInCalendarPolicy | 未定位以下完整行为在目标云端任务上的等价断言：向助手派发产品事件，检查任务上下文与资源范围 |
| `stand-in-processing.scenario.mjs` | createMeetingUserStory、assertNativeThreadPermission、verifyQueuedAssignmentReceipt | 未定位以下完整行为在目标云端任务上的等价断言：启用处理并验证排队指派回执 |
| `stand-in-profile-with-review.scenario.mjs` | createWeeklyUserStory、verifyGuideExamples、verifyGuideExampleFocus | 设备配置或宿主界面验收：引导示例、连接入口和日历审阅模板 |
| `stand-in-profile.scenario.mjs` | createStandInCoordinatorVerification、verifyMemoryInChat | stand-in-cloud-device 的 createRecallStory 从另一个云端任务检索来源和事实；本地 verifyMemoryInChat 的 ONE、UPDATED、FORGOTTEN、REMEMBER 四个阶段中，修改、遗忘与重新记忆尚缺同等云端断言。 |
| `stand-in-role-delegation-cross-device.scenario.mjs` | 场景 verify / handleHttp | 本文件显式使用 CLOUD_DEVICE_ID 检查跨设备角色委派。 |
| `stand-in-role-delegation.scenario.mjs` | createOwnerFollowupStory、createNativeProfileWaiter、createStandInRoleBrowserChecks | stand-in-role-delegation-cross-device 验证跨设备角色交接。当前场景仍从本机 personal.get 的 executionDeviceId 发起；原场景对重试、原生模型选择及回到负责人继续对话的完整验收未证明等价。 |
| `stand-in-scheduled-context.scenario.mjs` | verifyAssistantTeam、createReview、createSharedSettings | 未定位以下完整行为在目标云端任务上的等价断言：定时运行的智能体和上下文 |
| `stand-in-self-learning.scenario.mjs` | createTrainingModel、verifyLearningReport、createTime | 未定位以下完整行为在目标云端任务上的等价断言：生成学习报告并检查持久化记忆 |
| `stand-in-sessions.scenario.mjs` | verifyArchiveRecovery | 本地 verifyArchiveRecovery 归档身份会话后检查新的任务、线程和历史隔离。stand-in-cloud-default-entry 检查不同设备线程不互串，stand-in-cloud-device 核对停止后重开原线程；stand-in-cloud-device / verifyCloudRoleArchive 在角色会话归档后重新从该角色发信，核对云端新任务、新线程、旧输入隔离和原归档保留。永久删除替代会话后恢复原归档，核对原线程与历史隔离；删除后再建身份会话，并在恢复的原任务中续轮，核对新会话仍独立。 |
| `stand-in-shared-settings.scenario.mjs` | 场景 verify / handleHttp | 设备配置或宿主界面验收：切换角色查看共享设置 |
| `stand-in-sharing.scenario.mjs` | 场景 verify / handleHttp | 设备配置或宿主界面验收：管理共享资源 |
| `stand-in-teams.scenario.mjs` | 场景 verify / handleHttp | 设备配置或宿主界面验收：管理助手团队 |
| `stand-in-telemetry.scenario.mjs` | 场景 verify / handleHttp | 设备配置或宿主界面验收：检查助手活动遥测 |
| `stand-in-welcome.scenario.mjs` | verifyDingTalk、createTime、createForm | stand-in-cloud-device / createCloudDingTalkStory 共用首次钉钉助手配置和会话。会议及引导材料另行核对。 |
| `stand-in-workspace.scenario.mjs` | verifyStandInInstantReturn、createLocalCollaborationProject | 本场景核对本机设备模型所在来源、执行器 ID 及项目跳转。stand-in-cloud-device 直接核对所选设备会话和重开；从项目事项进入助手后返回原工作台的远端导航仍缺证明。 |
| `stand-in.scenario.mjs` | verifyProjectIntakeBoundary、createHash、createLocalCollaborationProject | 项目助手接单边界；stand-in-cloud 核对远端指派，原入口的全部 intake 限制未逐项对应。 |
| `startup-fault-isolation.scenario.mjs` | verifyStartupFaultIsolation、createStartupLiveWriter、verifyInitialStorageWriteFailure | 桌面启动数据库锁、初次写入失败及恢复，属宿主启动。 |
| `streaming-subagent-guidance.scenario.mjs` | createStreamingScenario | model-routing 从云端项目委派 Anthropic 子代理后打开子代理面板，检查父子回复隔离和唯一子代理。运行中的引导与面板事件排序仍缺远端对照。 |
| `streaming-text.scenario.mjs` | createVisualizationScrollChecks、verifyContent、verifySubagentStreamingPanel | 云端 model-routing 验证 SSE 工具完成；过大事件、流式可视化滚动、命令取消和 transcript identity 未见逐项远端验证。 |
| `subagent-command-approval.scenario.mjs` | 场景 verify / handleHttp | resilience 验证主任务命令审批；批准子任务后原子任务收到命令结果并传回父任务缺远端证据。 |
| `subagent-mcp-approval.scenario.mjs` | 场景 verify / handleHttp | 子任务两个 MCP 调用中一项拒绝、一项通过并返回原子任务，未见远端等价断言。 |
| `system-pac.scenario.mjs` | createProxyScenario | 宿主 PAC 配置影响本机启动代理，属本机网络环境。 |
| `system-proxy.scenario.mjs` | createServer、verifyCodexStartupHistory | 验证本机系统代理和 Codex 启动历史；云端设备的网络配置属于另一主机。 |
| `task-attachments.scenario.mjs` | 场景 verify / handleHttp | 同文件检查远端项目隐藏原始任务附件、交付 PDF 可预览，是事项交付展示；云端上传归属见 workspace-attachments。 |
| `task-completion-notifications.scenario.mjs` | assertNotificationCount | 本机任务完成后检查宿主通知次数；未定位云端任务完成时的同条件通知计数。 |
| `task-share-as-issue.scenario.mjs` | verifyIssueCreationColumns、assertAttachment、createUser | 分享会话为事项并保留附件、列与成员，未核实分享源任务属于云端设备。 |
| `telemetry-policy.scenario.mjs` | verifyStaleTelemetryOptInRejected、createStandInScenario | 采集开关与拒绝过期授权，属宿主遥测。 |
| `temporary-chat.scenario.mjs` | verifyProjectMenuAttachment、assertProjectMenuAttached、assertSideChatBottomAnchored | workspace-attachments 验证云端侧聊图片和主会话隔离；过期缓存清理、临时聊天文件预览和项目菜单路径引用尚未核实。 |
| `transcript-sync.scenario.mjs` | createHash、verifyExperimentalGate | 本机项目会话同步及实验开关；远端执行产生历史的同步开关未定位等价验证。 |
| `tray-lifecycle.scenario.mjs` | verifyTrayPositionPersistence | 托盘启停和位置恢复，属桌面外壳。 |
| `tray-position.mjs` | verifyTrayPositionPersistence | 托盘位置持久化辅助流程，由 tray-lifecycle 调用。 |
| `workbench-control.scenario.mjs` | verifyLocalExecutorUsesCloudSocketUrl、createWorkbenchControlCollaboration | 同文件验证本机执行器使用云端 Socket、协作控制及远端节点；按控制协议验收。 |
| `workbench-mode.scenario.mjs` | verifyGeneralSettingsDialogFocus、verifyCodexSignInSettingsEntry、assertHome | 工作台模式与登录入口属于宿主。verifyCustomModelOutputBudget 在本机设置页测试提供商连接，断言三次 /v1/responses 请求与保存后的编辑器数值。该流程没有从项目发送任务，不要求为它复制云端任务。底层 workbench-home 的原生迁移与 MCP 检查按其共享模块审计。 |
