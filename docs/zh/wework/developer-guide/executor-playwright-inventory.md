---
sidebar_position: 82
---

# Playwright 与服务端执行器入口审计

Wework Playwright 在 `wework/e2e/tests` 发现一个 Chromium 用例，验证登录表单、路由和自动化接口。三个 Wegent Web 执行器项目另发现 15 个文件、68 个用例。下表保留项目、文件及含参数值的完整用例名，可作为逐例映射读取。Web 测试注册 Wework 设备或断言继续会话链接时，发起操作的客户端仍是平台网页。桌面任务故事的计数要求从 Wework 操作目标设备。

| 项目 | 文件 | 用例 | 执行入口 |
| --- | --- | --- | --- |
| chromium | `wework/e2e/tests/app-shell.spec.ts` | exposes a CI automation bridge and renders the login route | Wework 登录页面 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/collaboration-agent-execution.spec.ts` | Collaboration agent execution › creates and runs a Wegent agent with Skill, plugin, and MCP evidence | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/collaboration-agent-execution.spec.ts` | Collaboration agent execution › runs a managed Chat Team and continues its original persisted Task | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/dual-turn-delivery.spec.ts` | preserves one dispatched model answer across the Issue, device event stream and recovered conversation | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › applies a marketplace template with an authorized project APP device and preserves edits across refresh | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › applies a marketplace template with an configure project APP device and preserves edits across refresh | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › dispatches a directly assigned agent and moves only to review | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › human lead dispatches a member from the Issue and submits its decision | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › registers an assistant and creates an idempotent risk-scoped dispatch | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | Collaboration group Executor coordination › runs two collaboration rounds with parallel members in one manager session | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/legacy-team-execution.spec.ts` | runs one legacy two-Bot Team directly, as Issue assignee and as a dispatched group member | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/collaboration/legacy-team-execution.spec.ts` | dispatches six native Team configurations in one collaboration group | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › normal mode Chat Shell supports dialogue and follow-up | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Chat Shell persists a malformed model response as failed | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › handoff mention injects the referenced task and keeps the bubble clean | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › handoff mention finds a conversation beyond the first search window | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › handoff mention reaches a project conversation from a later project page | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › mention candidates survive a lost project page and reload when the menu reopens | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › saved ClaudeCode agent executes once with inherited base capabilities | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › normal mode ClaudeCode supports dialogue, follow-up, and session resume | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › legacy ClaudeCode completion without session proof starts a new session | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › ClaudeCode clarification submits the selected option to the resumed model turn | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › ClaudeCode preserves a new clarification after answering the previous form | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › coding mode ClaudeCode supports dialogue and follow-up | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › coding mode Codex executes through app-server and resumes a follow-up | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Codex phase changes keep one text block during streaming and after reload | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Codex completed text rewrites replace the same block and survive reload | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › standalone Codex Coordinate delegates to its configured worker Bot | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › standalone ClaudeCode Pipeline applies each Bot skill and MCP grant | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › standalone Codex Pipeline applies each Bot skill and MCP grant | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › coding mode Codex uses configured Skill and MCP | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › ordinary device task exposes its own Wework continuation link | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Wework app device supports ClaudeCode dialogue and follow-up | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › device ClaudeCode preserves streamed text order after completion and reload | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › device Codex preserves the native question across a reload and accepts an answer | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › device Codex expires an unanswered native question and releases its Home | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › traditional executor Responses stream completes and inherits its device | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › device Git project runs without server AES keys on the executor | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › preserves a draft until the explicitly requested agent is ready | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › manual pipeline next step sends handoff user message and next bot prompt to the second model | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › automatic pipeline next step sends configured user message and next bot prompt to the second model | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Socket.IO binds a Git checkout on the first turn and reuses it on follow-up | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | Agent conversation regression › Socket.IO rejects a whitespace-only Git URL before dispatch | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/claudecode-compaction.spec.ts` | Real Claude Code cloud-model compaction › proactive: preserves the cloud output budget through real Claude Code | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/claudecode-compaction.spec.ts` | Real Claude Code cloud-model compaction › overflow-400: preserves the cloud output budget through real Claude Code | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/claudecode-compaction.spec.ts` | Real Claude Code cloud-model compaction › overflow-460: preserves the cloud output budget through real Claude Code | Web／协议 |
| executor-device-chromium | `frontend/e2e/tests/tasks/claudecode-compaction.spec.ts` | Real Claude Code cloud-model compaction › unrelated-error: preserves the cloud output budget through real Claude Code | Web／协议 |
| executor-stalled-chromium | `frontend/e2e/tests/tasks/chat-stalled-execution.spec.ts` | Chat SSE with a real sandbox survives the stalled-task inspection | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/chat-sandbox-connector.spec.ts` | Chat executes sandbox commands with a lazy Connector and rejects missing required Skills | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | Real Claude background subagent lifecycle › background subagent outlives the inherited ceiling and completes | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | Real Claude background subagent lifecycle › background subagent stopped by the parent cannot complete the task | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | Real Claude background subagent lifecycle › Web coordinate chat runs a configured team member as a Claude subagent | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | Real Claude background subagent lifecycle › ClaudeCode persists a child message above 1 MiB and completes after a real background notification | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | cloud Claude registers downloadable artifacts before new and reused turns finish | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/device-artifact-declaration.spec.ts` | ClaudeCode: legacy Ghost delivers files without a prompt migration | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/device-artifact-declaration.spec.ts` | Codex: legacy Ghost delivers files without a prompt migration | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/device-artifact-declaration.spec.ts` | ClaudeCode: legacy Ghost delivers files after network recovery | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/device-ide.spec.ts` | opens a remote Executor IDE from the device card | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/executor-workspace-recovery.spec.ts` | Responses recovers a ClaudeCode executor and closes failed or cancelled recovery turns | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | Pipeline native session archive and continuation › ClaudeCode: executor restores both bots and resumes the native conversation | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | Pipeline native session archive and continuation › ClaudeCode: sandbox restores both bots and resumes the native conversation | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | Pipeline native session archive and continuation › ClaudeCode: cancelled-executor restores both bots and resumes the native conversation | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | Pipeline native session archive and continuation › Codex: executor restores both bots and resumes the native conversation | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | Pipeline native session archive and continuation › Codex: sandbox restores both bots and resumes the native conversation | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/provider-native-claudecode.spec.ts` | Provider-native ClaudeCode access › E2E-A2-010 executes selected knowledge through ClaudeCode Skill and MCP | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/provider-native-claudecode.spec.ts` | Provider-native ClaudeCode access › E2E-A2-013 keeps required DingTalk MCP mounted as one atomic ClaudeCode capability | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/provider-native-claudecode.spec.ts` | Provider-native ClaudeCode access › cloud ClaudeCode discovers and invokes static and lazy connector tools without keywords | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/provider-native-claudecode.spec.ts` | Provider-native ClaudeCode access › cloud ClaudeCode retains compact access to a keyword-preloaded long lazy identity | Web／协议 |
| executor-chromium | `frontend/e2e/tests/tasks/shell-reference-cancel.spec.ts` | stops ClaudeCode through a cross-namespace Shell reference after refresh | Web／协议 |
| executor_manager | `executor_manager/e2e_tests/test_redis_pool.py` | test_real_pool_exhaustion_returns_503_and_recovers | Redis 连接池与服务错误恢复 |
| executor_manager | `executor_manager/e2e_tests/test_sandbox_file_upload.py` | test_sandbox_proxy_large_upload_preserves_file_on_rejection | 服务端沙箱上传与拒绝写入 |

使用各项目自身的 Playwright 注册器重新发现参数化用例。下面的占位值只用于注册，命令不会启动服务或浏览器。

```sh
(cd wework && pnpm exec playwright test --list --reporter=list)
(cd frontend && E2E_BOOTSTRAP_ADMIN_PASSWORD=list-only E2E_ADMIN_PASSWORD=list-only pnpm exec playwright test --list --no-deps --project executor-device-chromium --project executor-chromium --project executor-stalled-chromium --reporter=list)
```

平台测试收集目录、CI 直接调用的协议用例、测试资源与构建脚本另有逐文件记录。[平台文件清单](platform-test-inventory.md)
