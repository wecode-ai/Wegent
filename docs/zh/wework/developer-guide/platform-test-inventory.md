---
sidebar_position: 86
---

# 平台端 E2E 文件逐项对照

从前端 Playwright 的 testDir、后端协议脚本、执行器管理与知识运行时测试目录、平台 E2E 工作流及其直接引用脚本收集入口。设备协议用例仍由 Web 或服务端发起。Wework 桌面调用链的对应用户故事见[桌面清单](executor-e2e-coverage.md)，平台设备套件的逐例发现结果见[Playwright 入口](executor-playwright-inventory.md)。夹具按实际调用方使用。

| 文件 | 是否需要独立桌面云端验证 | 入口或职责 |
| --- | --- | --- |
| `.github/actions/build-frontend-e2e/action.yml` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/actions/build-minio-e2e/action.yml` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/actions/setup-minio-e2e/action.yml` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/ci/backend-e2e-routes.toml` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/runtime-images/backend-rs-e2e.Dockerfile` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/archive-executor-e2e-runtime.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/archive-frontend-e2e-build.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/build-macos-e2e-runtimes.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/ci-prebuilt-images.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/classify-ci-changes.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/download-actions-artifact.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/e2e-runner-network.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/free-runner-disk-space-if-needed.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/frontend-e2e-build-oci.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/frontend-e2e-build.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/frontend-e2e-build.test.mjs` | 无需独立运行 | 构建、调度或运行环境 · frontend keys cover complete output inputs and do not depend on Backend, tests or repository docs |
| `.github/scripts/install-e2e-apt-packages.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/install-executor-rust-system-dependencies.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/macos-e2e-build.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/macos-e2e-build.test.mjs` | 无需独立运行 | 构建、调度或运行环境 · complete macOS reuse binds the same bytes to each producer and preserves the origin |
| `.github/scripts/macos-e2e-source-digest.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/macos-e2e-source-digest.test.mjs` | 无需独立运行 | 构建、调度或运行环境 · ${component} hashes embedded sources and the native build recipe |
| `.github/scripts/prepare-chat-shell-tokenizers.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/prepare-macos-inspector-e2e.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/prepare-windows-e2e-display.ps1` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/publish-macos-e2e-runtime-oci.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/resolve-backend-rs-e2e-dependencies.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/resolve-backend-rs-e2e-runtime.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/resolve-executor-e2e-runtime.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/restore-executor-e2e-runtime.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/restore-frontend-e2e-build.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/restore-macos-e2e-runtime-oci.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/run-attachment-replica-e2e.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/run-isolated-e2e-browser.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/run-knowledge-provider-e2e.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/run-with-resource-logging.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/runtime-artifact.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/setup-dingtalk-oauth-e2e.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/start-frontend-e2e-server.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/start-local-e2e-executor.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/test-backend-rs-e2e-runtime.rb` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/test-build-macos-e2e-runtimes.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/test-e2e-resource-reuse.mjs` | 无需独立运行 | 构建、调度或运行环境 · CI package installation preserves distribution repositories and trust |
| `.github/scripts/test-macos-e2e-runtime-oci.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/test-restore-executor-e2e-runtime.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/verify-backend-delivery-image.mjs` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/verify-executor-e2e-image.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/scripts/verify-local-harness-clis.sh` | 无需独立运行 | 构建、调度或运行环境 |
| `.github/workflows/e2e-tests.yml` | 无需独立运行 | 构建、调度或运行环境 |
| `backend-rs/be-server/examples/attachment_hosting_e2e.rs` | 无需独立运行 | 后端示例程序 |
| `backend-rs/be-server/examples/attachment_s3_e2e.rs` | 无需独立运行 | 后端示例程序 |
| `backend/app/services/web_scraper/strategies/playwright_frame_strategy.py` | 无需独立运行 | 后端协议或数据准备 · Playwright frame extraction fallback strategy. |
| `backend/e2e_checks/__init__.py` | 无需独立运行 | 后端协议或数据准备 · Live-service E2E suites, isolated from unit-test fixtures. |
| `backend/e2e_checks/check_dingtalk_provider.py` | 无需独立运行 | 后端协议或数据准备 · Exercise the external simulator over HTTP and the unmodified MCP client. |
| `backend/e2e_checks/dingtalk_oauth/README.md` | 无需独立运行 | 后端协议或数据准备 |
| `backend/e2e_checks/dingtalk_oauth/__init__.py` | 无需独立运行 | 后端协议或数据准备 · HTTP E2E checks with a simulated external DingTalk provider. |
| `backend/e2e_checks/dingtalk_oauth/broker_probe.py` | 无需独立运行 | 后端协议或数据准备 · Read-only Redis broker observations; retain only import task identifiers. |
| `backend/e2e_checks/dingtalk_oauth/conftest.py` | 无需独立运行 | 后端协议或数据准备 · No unit-test fixtures or in-process Wegent overrides are loaded here. |
| `backend/e2e_checks/dingtalk_oauth/provider.py` | 无需独立运行 | 后端协议或数据准备 · External OAuth/MCP/download simulator; never replaces Wegent collaborators. |
| `backend/e2e_checks/dingtalk_oauth/support.py` | 无需独立运行 | 后端协议或数据准备 · Live product requests and narrowly scoped E2E state/lock inspection. |
| `backend/e2e_checks/dingtalk_oauth/test_direct_import.py` | 无需独立运行 | 后端协议或数据准备 · Node-import protocol integration; real DingTalk compatibility is unverified. |
| `backend/e2e_checks/dingtalk_oauth/test_import.py` | 无需独立运行 | 后端协议或数据准备 · Authorization, import, export download, and queued automatic refresh. |
| `backend/e2e_checks/dingtalk_oauth/test_races.py` | 无需独立运行 | 后端协议或数据准备 · Concurrent HTTP requests, worker reads, OAuth callbacks, and real row locks. |
| `backend/tests/e2e/_dingtalk_card_server.py` | 无需独立运行 | 后端协议或数据准备 · Local external-service boundaries for the notification-card E2E. |
| `backend/tests/e2e/artifact_task_state.py` | 无需独立运行 | 后端协议或数据准备 · Arrange and inspect only artifacts belonging to an owned E2E device. |
| `backend/tests/e2e/attachment_media_hosting.py` | 无需独立运行 | 后端协议或数据准备 · Run real media-hosting E2E outside pytest's service-mocking conftest. |
| `backend/tests/e2e/attachment_replica_fixture.py` | 无需独立运行 | 后端协议或数据准备 · Real, disposable MySQL replication and hybrid gateway for upload E2E. |
| `backend/tests/e2e/attachment_s3_upload.py` | 无需独立运行 | 后端协议或数据准备 · Upload through the production Rust handler to real MySQL, Redis and MinIO. |
| `backend/tests/e2e/attachment_upload_replica.py` | 无需独立运行 | 后端协议或数据准备 · Upload through the real hybrid gateway while real MySQL replication is paused. |
| `backend/tests/e2e/chat_mcp_fault_isolation.py` | 无需独立运行 | 后端协议或数据准备 · Real MCP processes and Chat Shell graph; only the model is simulated. |
| `backend/tests/e2e/cloud_gateway_goal_recovery.py` | 无需独立运行 | 后端协议或数据准备 · Exercise the real Executor and Backend with the existing E2E model service. |
| `backend/tests/e2e/dingtalk_ai_card_conversation.py` | 无需独立运行 | 后端协议或数据准备 · Protocol integration coverage for DingTalk private-chat stand-in conversations. |
| `backend/tests/e2e/dingtalk_docs_connector_state.py` | 无需独立运行 | 后端协议或数据准备 · Temporarily unpublish the DingTalk Docs connector in the isolated E2E catalog. |
| `backend/tests/e2e/dingtalk_notification_card_context.py` | 无需独立运行 | 后端协议或数据准备 · CI E2E coverage for the item context every DingTalk notification card needs. |
| `backend/tests/e2e/event_probe/sitecustomize.py` | 无需独立运行 | 后端协议或数据准备 · Install the knowledge-event probe only in explicitly configured E2E processes. |
| `backend/tests/e2e/executor_recovery_fixture.py` | 无需独立运行 | 后端协议或数据准备 · Gate real Executor Manager responses and inject faults into CI services. |
| `backend/tests/e2e/im_stand_in_fixture.py` | 无需独立运行 | 后端协议或数据准备 · External IM input fixtures; Backend storage, routing and Executor stay real. |
| `backend/tests/e2e/issue_participation_im.py` | 无需独立运行 | 后端协议或数据准备 · Issue participation protocol integration through the real private IM sender. |
| `backend/tests/e2e/knowledge_batch_confirmed_deletion.py` | 无需独立运行 | 后端协议或数据准备 · Real batch continuation and isolation in one fixture-owned shared collection. |
| `backend/tests/e2e/knowledge_confirmed_deletion.py` | 无需独立运行 | 后端协议或数据准备 · Explicit continuation against real unavailable storage, in the existing suite. |
| `backend/tests/e2e/knowledge_deleted_content_visibility.py` | 无需独立运行 | 后端协议或数据准备 · Residual-index checks inside the existing real Qdrant deletion scenario. |
| `backend/tests/e2e/knowledge_event_e2e.py` | 无需独立运行 | 后端协议或数据准备 · Knowledge event checks using the CI's real Backend, worker and Runtime. |
| `backend/tests/e2e/knowledge_milvus_e2e.py` | 无需独立运行 | 后端协议或数据准备 · Real Milvus lifecycle regression; only the embedding model is simulated. |
| `backend/tests/e2e/knowledge_milvus_readiness.py` | 无需独立运行 | 后端协议或数据准备 · Exercise missing-index readiness through real Backend, Runtime and Milvus. |
| `backend/tests/e2e/knowledge_python_gateway.py` | 无需独立运行 | 后端协议或数据准备 · 真实混合网关知识库回迁契约；由 GitHub CI 启动真实服务后执行。 |
| `backend/tests/e2e/knowledge_remote_index.py` | 无需独立运行 | 后端协议或数据准备 · CI E2E coverage for document indexing through the remote runtime. |
| `backend/tests/e2e/knowledge_remote_index_admin.py` | 无需独立运行 | 后端协议或数据准备 · CI E2E scenarios for managing a knowledge base's remote index. |
| `backend/tests/e2e/knowledge_remote_index_contracts.py` | 无需独立运行 | 后端协议或数据准备 · Real API coverage for sharing, transfer and personal-key MCP access. |
| `backend/tests/e2e/knowledge_remote_index_delete.py` | 无需独立运行 | 后端协议或数据准备 · CI E2E scenarios for removing a document's remote index. |
| `backend/tests/e2e/knowledge_remote_index_public.py` | 无需独立运行 | 后端协议或数据准备 · Public explicit-resource retrieval over the real remote data plane. |
| `backend/tests/e2e/knowledge_remote_index_support.py` | 无需独立运行 | 后端协议或数据准备 · Shared fixtures and invariants for the knowledge remote index E2E. |
| `backend/tests/e2e/knowledge_retrieval_parameters.py` | 无需独立运行 | 后端协议或数据准备 · Temporary query settings must affect retrieval without changing saved settings. |
| `backend/tests/e2e/legacy_pipeline_team.py` | 无需独立运行 | 后端协议或数据准备 · Insert the historical two-Bot Team shape without invoking current Team writers. |
| `backend/tests/e2e/legacy_share_state.py` | 无需独立运行 | 后端协议或数据准备 · Fixtures for the CI-covered real share authorization browser scenario. |
| `backend/tests/e2e/mcp_marketplace_app.py` | 无需独立运行 | 后端协议或数据准备 · Lazily build the real Backend with the local MCP catalog provider registered. |
| `backend/tests/e2e/mcp_marketplace_extension.py` | 无需独立运行 | 后端协议或数据准备 · Register the real local catalog provider used by marketplace browser E2E. |
| `backend/tests/e2e/media_hosting/application.py` | 无需独立运行 | 后端协议或数据准备 · Assemble the real Backend with an application-owned MinIO media extension. |
| `backend/tests/e2e/media_hosting/fixture.py` | 无需独立运行 | 后端协议或数据准备 · Real service and resource assembly shared by the hosting E2E scenarios. |
| `backend/tests/e2e/media_hosting/generation_cases.py` | 无需独立运行 | 后端协议或数据准备 · Real chat WebSocket and MCP HTTP requests, durable jobs and owner isolation. |
| `backend/tests/e2e/media_hosting/image_cases.py` | 无需独立运行 | 后端协议或数据准备 · Exercise real image execution through the public Socket.IO transport. |
| `backend/tests/e2e/media_hosting/model.py` | 无需独立运行 | 后端协议或数据准备 · Simulated video and image models used by the real hybrid Backend. |
| `backend/tests/e2e/media_hosting/upload_cases.py` | 无需独立运行 | 后端协议或数据准备 · Exercise hosting decisions and rollback through the production HTTP API. |
| `backend/tests/e2e/personal_task_history_state.py` | 无需独立运行 | 后端协议或数据准备 · Seed and remove task history owned by an isolated E2E account. |
| `backend/tests/e2e/prepare_code_wiki_schedule.py` | 无需独立运行 | 后端协议或数据准备 · Create a Code Wiki fixture without starting a generation job. |
| `backend/tests/e2e/prepare_github_skill_user.py` | 无需独立运行 | 后端协议或数据准备 · Seed real GitHub archive authentication in the disposable platform E2E DB. |
| `backend/tests/e2e/project_mention_index.py` | 无需独立运行 | 后端协议或数据准备 · Arrange and verify real external-Issue index rows for Playwright tests. |
| `backend/tests/e2e/project_mention_runner.py` | 无需独立运行 | 后端协议或数据准备 · Arrange an assigned robot with unavailable runners for mention regression. |
| `backend/tests/e2e/public_model_write_auth.py` | 无需独立运行 | 后端协议或数据准备 · Public model write authorization through the real hybrid gateway. |
| `backend/tests/e2e/responses_device_cancel.py` | 无需独立运行 | 后端协议或数据准备 · Exercise Responses cancellation with the Executor E2E job's real local device. |
| `backend/tests/e2e/runtime_notification_reconnect_fixture.py` | 无需独立运行 | 后端协议或数据准备 · Seed IM configuration in the isolated desktop CI database and Redis only. |
| `backend/tests/e2e/runtime_question_reply_fixture.py` | 无需独立运行 | 后端协议或数据准备 · IM protocol input for real Backend, Redis and Executor question replies. |
| `backend/tests/e2e/sandbox_archive_cleanup.py` | 无需独立运行 | 后端协议或数据准备 · Verify real Sandbox cleanup, workspace uploads, and durable archive recovery. |
| `backend/tests/e2e/sandbox_command_deadline.py` | 无需独立运行 | 后端协议或数据准备 · Exercise command deadlines through the SDK, Executor Manager, and envd. |
| `backend/tests/e2e/socketio_ack_readiness.py` | 无需独立运行 | 后端协议或数据准备 · Exercise HTTP readiness on the running Backend and disposable CI Redis. |
| `backend/tests/e2e/subscription_callback_gateway.py` | 无需独立运行 | 后端协议或数据准备 · Verify subscription MCP and completion through the real hybrid gateway. |
| `backend/tests/e2e/subscription_execution_notification_directives.py` | 无需独立运行 | 后端协议或数据准备 · Execute real subscriptions through supported shells and verify notifications. |
| `backend/tests/e2e/subscription_notification_directives.py` | 无需独立运行 | 后端协议或数据准备 · Verify subscription notification directives through the real product path. |
| `backend/tests/e2e/system_mcp_gateway.py` | 无需独立运行 | 后端协议或数据准备 · Exercise injected system MCP URLs through real Rust/Python, MySQL and Redis. |
| `backend/tests/e2e/team_detail_gateway.py` | 无需独立运行 | 后端协议或数据准备 · Team details through the real hybrid gateway, authentication and MySQL. |
| `backend/tests/e2e/terminal_handoff_cancel_protocol.py` | 无需独立运行 | 后端协议或数据准备 · Real Redis cancellation coordination and existing SQL race witnesses. |
| `backend/tests/e2e/terminal_handoff_frames.py` | 无需独立运行 | 后端协议或数据准备 · Read target chat emits from the shared Socket.IO Redis manager protocol. |
| `backend/tests/e2e/terminal_handoff_gateway.py` | 无需独立运行 | 后端协议或数据准备 · Exercise terminal handoff through the real hybrid gateway and Chat Shell. |
| `backend/tests/e2e/terminal_response_attachments.py` | 无需独立运行 | 后端协议或数据准备 · Verify Responses attachment linking through the real hybrid gateway. |
| `backend/tests/e2e/test_completed_issue_activity.py` | 无需独立运行 | 后端协议或数据准备 · Exercise late Runtime callbacks through the public execution API. |
| `backend/tests/e2e_admin_device_fixture.py` | 无需独立运行 | 后端协议或数据准备 · Prepare real Redis and MySQL state for the admin device E2E scenario. |
| `backend/tests/e2e_remove_executor_session.py` | 无需独立运行 | 后端协议或数据准备 · Inspect or remove executor session proof for the CI-covered E2E. |
| `backend/tests/e2e_seed_legacy_app_devices.py` | 无需独立运行 | 后端协议或数据准备 · Seed historical duplicates for the CI-covered app identity browser scenario. |
| `backend/tests/e2e_set_task_member_state.py` | 无需独立运行 | 后端协议或数据准备 · Set task membership states for the CI-covered Rust access E2E scenario. |
| `backend/tests/integration/device_registration_mysql.py` | 无需独立运行 | 后端协议或数据准备 · CI-covered MySQL checks for owner-scoped registration serialization. |
| `backend/tests/integration/dingtalk_sync_mysql.py` | 无需独立运行 | 后端协议或数据准备 · Explicit CI-only MySQL transaction check; run by e2e-tests.yml, never skipped. |
| `backend/tests/integration/issue_assignment_mysql.py` | 无需独立运行 | 后端协议或数据准备 · CI-covered assignment concurrency checks using the application's MySQL engines. |
| `backend/tests/integration/plugin_local_sync_mysql.py` | 无需独立运行 | 后端协议或数据准备 · Verify plugin recovery uses existing Kind rows across schema upgrades. |
| `backend/tests/integration/project_task_detachment_mysql.py` | 无需独立运行 | 后端协议或数据准备 · CI-covered MySQL regression for project deletion beside task creation. |
| `backend/tests/integration/runtime_activity_mysql.py` | 无需独立运行 | 后端协议或数据准备 · CI-covered MySQL checks for concurrent Runtime activity projection. |
| `backend/tests/models/test_wework_file_delivery_migration.py` | 无需独立运行 | 后端协议或数据准备 · Withdrawing the prompt revision must never rewrite Ghost or version data. |
| `backend/tests/services/knowledge/test_e2e_event_probe.py` | 无需独立运行 | 后端协议或数据准备 |
| `backend/tests/services/knowledge/test_remote_e2e_bootstrap_login.py` | 无需独立运行 | 后端协议或数据准备 · The remote E2E uses bootstrap credentials independently of isolated users. |
| `backend/tests/services/knowledge/test_remote_e2e_query_contract.py` | 无需独立运行 | 后端协议或数据准备 · E2E HTTP requests must satisfy the real Runtime transport contract. |
| `backend/tests/services/web_scraper/test_playwright_frame_strategy.py` | 无需独立运行 | 后端协议或数据准备 |
| `backend/tests/test_artifact_e2e_python_isolation.py` | 无需独立运行 | 后端协议或数据准备 · Exercise uv against a foreign service venv without touching that environment. |
| `docker-compose.e2e.yml` | 无需独立运行 | 构建、调度或运行环境 |
| `executor_manager/e2e_tests/test_redis_pool.py` | 无需独立运行 | 执行器管理服务 |
| `executor_manager/e2e_tests/test_sandbox_file_upload.py` | 无需独立运行 | 执行器管理服务 |
| `frontend/e2e/E2E_TEST_FIXES.md` | 无需独立运行 | Web 运行器或夹具 · Authentication - Login |
| `frontend/e2e/README.md` | 无需独立运行 | Web 运行器或夹具 · my test with coverage |
| `frontend/e2e/config/environment.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/config/index.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/config/test-users.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/claudecode-executor/Dockerfile` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/data-builders.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/README.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/测试对象与权限.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/钉钉_产品说明_v1.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/钉钉_产品说明_v2.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/钉钉_归档说明.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/dingtalk-import/钉钉_接口规范.md` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/executor-test.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/index.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/provider-native-knowledge.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/recent-team-history.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/remote-workspace-executor/Dockerfile` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/subscription-chat-cancel-state.py` | 无需独立运行 | Web 运行器或夹具 · Drive and inspect an owned subscription in the existing browser CI stack. |
| `frontend/e2e/fixtures/task-runtime.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/test-file.txt` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/test-fixtures.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/fixtures/test-image.png` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/helpers/coverage.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/admin/admin.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/admin/users.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/auth/login.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/base.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/groups/group-list.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/index.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/settings/bots.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/settings/models.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/settings/settings-base.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/settings/shells.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/settings/teams.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/tasks/chat-task.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/pages/tasks/provider-native-knowledge.page.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/tests/admin/admin-device-delete.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · an admin can remove another user’s offline device registration |
| `frontend/e2e/tests/admin/admin-public-models.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Admin - Public Model search and pagination |
| `frontend/e2e/tests/admin/admin-users.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Admin - Access Control |
| `frontend/e2e/tests/api/admin-public-models-api.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Admin - Public Model API Tests |
| `frontend/e2e/tests/api/chat-image-api.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat Image API Tests |
| `frontend/e2e/tests/api/chat-image-e2e.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat Image E2E with Mock Model Server |
| `frontend/e2e/tests/api/groups-api.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · API - Groups |
| `frontend/e2e/tests/api/internal-services-auth.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · internal service authentication protects persisted task preview data |
| `frontend/e2e/tests/api/personal-task-history.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · personal history follows IDs and cannot page beyond the newest 10000 tasks |
| `frontend/e2e/tests/api/project-optional-counts.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · project metadata and task pages can omit counts independently |
| `frontend/e2e/tests/api/project-task-source-update.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Rust project update preserves and validates ${source} taskSource |
| `frontend/e2e/tests/api/public-model-write-auth.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Public model write authorization |
| `frontend/e2e/tests/api/remote-workspace-physical-root.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Rust workspace API browses a real Executor repository using returned physical paths |
| `frontend/e2e/tests/api/subscription-workdays.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · subscription workday calendar survives create, list, edit and opt-out |
| `frontend/e2e/tests/api/task-member-access.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Task member access through Rust routes |
| `frontend/e2e/tests/auth/login.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Authentication - Login |
| `frontend/e2e/tests/capability-center.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Capability Center |
| `frontend/e2e/tests/collaboration/automation-operation-attribution.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/collaboration-agent-execution.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Collaboration agent execution |
| `frontend/e2e/tests/collaboration/collaboration-board-preferences.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · keeps unrelated tags during real multi-column drops and persists manual same-column order |
| `frontend/e2e/tests/collaboration/collaboration-catalog-recovery.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · creates and persists a workspace draft after delayed account initialization |
| `frontend/e2e/tests/collaboration/collaboration-cloud-capabilities.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Collaboration cloud capabilities |
| `frontend/e2e/tests/collaboration/collaboration-git-configuration.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · execution environment Git errors open domain-specific settings and keep the original project |
| `frontend/e2e/tests/collaboration/collaboration-home-style.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · keeps the personal Issue toolbar steady while loading the list |
| `frontend/e2e/tests/collaboration/collaboration-metrics-v2.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/collaboration-project-views.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · removes My Work and Run Center from navigation and their former URLs |
| `frontend/e2e/tests/collaboration/collaboration-status-automation.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/collaboration-tag-changes.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/collaboration.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Collaboration module |
| `frontend/e2e/tests/collaboration/dual-turn-delivery.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · preserves one dispatched model answer across the Issue, device event stream and recovered conversation |
| `frontend/e2e/tests/collaboration/external-issue-mentions.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · ${provider} mentions, local index=${localIndex} |
| `frontend/e2e/tests/collaboration/issue-attachment-preview.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · uploads, reopens and removes a Chinese-named Issue image with decoded previews |
| `frontend/e2e/tests/collaboration/issue-comment-links.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/issue-dispatch-executor.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Collaboration group Executor coordination |
| `frontend/e2e/tests/collaboration/issue-dispatch.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Issue Dispatch human assignment |
| `frontend/e2e/tests/collaboration/issue-outside-people.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/legacy-team-execution.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · runs one legacy two-Bot Team directly, as Issue assignee and as a dispatched group member |
| `frontend/e2e/tests/collaboration/project-mentions.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · ${scope} mention permissions |
| `frontend/e2e/tests/collaboration/shared-independent-issue.spec.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/collaboration/template-use.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · uses a marketplace template in a ${destination} project and persists its configuration |
| `frontend/e2e/tests/collaboration/templates.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · imports a portable collaboration template, saves privately and explicitly publishes it |
| `frontend/e2e/tests/collaboration/workspace-initialization.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · workspace creation survives authenticated account initialization |
| `frontend/e2e/tests/devices/advanced-device-visibility.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · gates OpenClaw behind advanced mode and keeps ordinary chat on Executor |
| `frontend/e2e/tests/devices/app-device-identity.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · keeps app identity unique across concurrent registration and reconnect without merging installations |
| `frontend/e2e/tests/global-setup.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/global-teardown.ts` | 无需独立运行 | Web 浏览器或平台 API |
| `frontend/e2e/tests/knowledge/company-url-scope.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · company URL keeps its document requests scoped despite same-name personal and team KBs |
| `frontend/e2e/tests/knowledge/dingtalk-import.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · External DingTalk document import |
| `frontend/e2e/tests/knowledge/document-upload-scroll.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · add materials keeps its controls visible and scrolls errors in a small window |
| `frontend/e2e/tests/knowledge/relationship-navigation.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · relationship navigation deduplicates libraries and filters by owning space instead of receiving teams |
| `frontend/e2e/tests/knowledge/stable-id-navigation.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · a clicked same-name group KB keeps its ID through reload, sharing and rename |
| `frontend/e2e/tests/preview/docx-pagination.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · DOCX floating drawings preserve readable bounded pages (${useWorker ?  |
| `frontend/e2e/tests/settings-bot-shell-identity.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · group list and detail report the Bot owner shell, not the viewer shell |
| `frontend/e2e/tests/settings-bot.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Resource Library - Bot-backed Agent Management |
| `frontend/e2e/tests/settings-github.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Settings - Git Integration |
| `frontend/e2e/tests/settings-model.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Settings - Model Management |
| `frontend/e2e/tests/settings-team-member-skills.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · member edit and same-namespace clones keep group Skill authority and persist |
| `frontend/e2e/tests/settings-team-members.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · keeps a new member after editing its prompt, saving the agent, and reloading |
| `frontend/e2e/tests/settings-team.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Settings - Team Management |
| `frontend/e2e/tests/settings/connector-oauth-loop.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Connector app OAuth loop |
| `frontend/e2e/tests/settings/settings-shell.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Settings - Shell API Tests |
| `frontend/e2e/tests/settings/shell-self-sharing.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · group shell remains editable after sharing to itself and another group |
| `frontend/e2e/tests/shared/legacy-share-access.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · legacy URLs require existing access while newly issued opaque shares stay public |
| `frontend/e2e/tests/shared/task-access.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · generated Task access links preserve permissions (approval=${requireApproval}) |
| `frontend/e2e/tests/skill-management-scope.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Agent skill management scope |
| `frontend/e2e/tests/tasks/CHAT_IMAGE_UPLOAD_TEST_PLAN.md` | 无需独立运行 | Web 浏览器或平台 API · Chat Image Upload and Send |
| `frontend/e2e/tests/tasks/agent-conversation-regression.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Agent conversation regression |
| `frontend/e2e/tests/tasks/app-preview-security.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · a same-origin app preview executes but cannot access parent DOM or authentication storage |
| `frontend/e2e/tests/tasks/attachment-upload-regression.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · CSV upload persists parsed text and original bytes: ${sample.name} |
| `frontend/e2e/tests/tasks/chat-cancel-access.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · only an authorized caller can cancel a running Chat turn |
| `frontend/e2e/tests/tasks/chat-image-browser-e2e.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat Image Browser E2E with Mock Model Server |
| `frontend/e2e/tests/tasks/chat-sandbox-connector.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat executes sandbox commands with a lazy Connector and rejects missing required Skills |
| `frontend/e2e/tests/tasks/chat-skill-bindings.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat consumes Ghost skills and automatic bindings with legacy shell metadata |
| `frontend/e2e/tests/tasks/chat-stalled-execution.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Chat SSE with a real sandbox survives the stalled-task inspection |
| `frontend/e2e/tests/tasks/claude-background-lifecycle.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Real Claude background subagent lifecycle |
| `frontend/e2e/tests/tasks/claudecode-compaction.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Real Claude Code cloud-model compaction |
| `frontend/e2e/tests/tasks/device-artifact-declaration.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · ${shell}: legacy Ghost delivers files ${recovery ?  |
| `frontend/e2e/tests/tasks/device-chat-retry.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · a failed retry stays retryable until the device reconnects |
| `frontend/e2e/tests/tasks/device-ide.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · opens a remote Executor IDE from the device card |
| `frontend/e2e/tests/tasks/executor-workspace-recovery.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Responses recovers a ClaudeCode executor and closes failed or cancelled recovery turns |
| `frontend/e2e/tests/tasks/pipeline-session-archive.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Pipeline native session archive and continuation |
| `frontend/e2e/tests/tasks/provider-native-chat.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Provider-native Wegent knowledge access |
| `frontend/e2e/tests/tasks/provider-native-claudecode.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Provider-native ClaudeCode access |
| `frontend/e2e/tests/tasks/provider-native-dingtalk.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Provider-native DingTalk and multi-provider access |
| `frontend/e2e/tests/tasks/provider-native-state-and-contract.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Provider-native binding state and contracts |
| `frontend/e2e/tests/tasks/recent-team-history.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · real sends restore the last same-mode team after refresh and in a new tab |
| `frontend/e2e/tests/tasks/remote-workspace.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Remote Workspace |
| `frontend/e2e/tests/tasks/shell-reference-cancel.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · stops ClaudeCode through a cross-namespace Shell reference after refresh |
| `frontend/e2e/tests/tasks/socket-user-room.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · group chat stores a plain message and starts an assistant only on mention |
| `frontend/e2e/tests/tasks/task-runtime-consistency.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Task runtime consistency |
| `frontend/e2e/tests/tasks/team-mode-navigation.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Agent selection keeps the current page mode |
| `frontend/e2e/tests/team-catalog-pagination.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · finds older agents in management and chat after creating 205 agents |
| `frontend/e2e/tests/team-share-scope.spec.ts` | 无需独立运行 | Web 浏览器或平台 API · Agent share scope |
| `frontend/e2e/utils/admin-device-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/api-client.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/app-preview-server.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/artifact-database-state.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/artifact-device-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/artifact-device-user.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/auth-state.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/auth.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/bootstrap-admin.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/claude-tool-fallback.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/cleanup-dedicated-bot-model.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/cleanup.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/codex-phase-regression.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/collaboration-board-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/collaboration-project-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/collaboration-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/device-git-http-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/docx-pagination-fixture.mjs` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/e2e-account.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/executor-request-scope.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/external-import-retrieval.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/external-import-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/external-issue-http-fixture.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/group-agent-editor.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/group-bot-capabilities.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/group-native-matrix.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/helpers.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/index.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/isolated-database-state.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/issue-dispatch-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mention-task-fixtures.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-anthropic-tools.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-anthropic.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-claude-background.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-claude-compaction.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-connector-oauth-provider.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-embedding.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-mineru.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-model-server.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-model-vision.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-provider-mcp.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-response-gate.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-responses-phase.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-scope.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/mock-server-lifecycle.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/model-tool-discovery.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/pipeline-archive-runtime.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/preview-file-fixtures.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/preview-file-source.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/process-diagnostics-reporter.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/project-mention-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/provider-native-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/restricted-preview-test-support.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/same-source-team.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/shell-recovery-permission.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/standalone-bot-capabilities.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/e2e/utils/transport-faults.ts` | 无需独立运行 | Web 运行器或夹具 |
| `frontend/playwright.config.ts` | 无需独立运行 | 构建、调度或运行环境 |
| `frontend/src/__tests__/e2e/admin-device-fixture.test.ts` | 无需独立运行 | 前端测试运行器 · sequential database actions share one process and close it after the final acknowledgement |
| `frontend/src/__tests__/e2e/artifact-database-state.test.ts` | 无需独立运行 | 前端测试运行器 · artifact database process isolation |
| `frontend/src/__tests__/e2e/artifact-device-user.test.ts` | 无需独立运行 | 前端测试运行器 · native artifact device identity |
| `frontend/src/__tests__/e2e/auth-state.test.ts` | 无需独立运行 | 前端测试运行器 · E2E auth state helpers |
| `frontend/src/__tests__/e2e/bootstrap-admin.test.ts` | 无需独立运行 | 前端测试运行器 · E2E bootstrap admin setup helper |
| `frontend/src/__tests__/e2e/claude-tool-fallback.test.ts` | 无需独立运行 | 前端测试运行器 |
| `frontend/src/__tests__/e2e/claudecode-executor-fixture.test.ts` | 无需独立运行 | 前端测试运行器 · ClaudeCode executor E2E fixture image |
| `frontend/src/__tests__/e2e/cleanup-dedicated-bot-model.test.ts` | 无需独立运行 | 前端测试运行器 |
| `frontend/src/__tests__/e2e/executor-request-scope.test.ts` | 无需独立运行 | 前端测试运行器 · Executor worker isolation |
| `frontend/src/__tests__/e2e/executor-scheduling.test.ts` | 无需独立运行 | 前端测试运行器 · Executor scheduling boundaries |
| `frontend/src/__tests__/e2e/external-import-lifecycle.test.ts` | 无需独立运行 | 前端测试运行器 |
| `frontend/src/__tests__/e2e/external-import-test-support.test.ts` | 无需独立运行 | 前端测试运行器 · cleanupExternalImportScenario |
| `frontend/src/__tests__/e2e/external-issue-http-fixture.test.ts` | 无需独立运行 | 前端测试运行器 |
| `frontend/src/__tests__/e2e/isolated-database-process.test.ts` | 无需独立运行 | 前端测试运行器 · isolated database process handling |
| `frontend/src/__tests__/e2e/mention-task-fixtures.test.ts` | 无需独立运行 | 前端测试运行器 · mention task fixtures |
| `frontend/src/__tests__/e2e/mock-claude-background.test.ts` | 无需独立运行 | 前端测试运行器 |
| `frontend/src/__tests__/e2e/mock-connector-oauth-provider.test.ts` | 无需独立运行 | 前端测试运行器 · Connector OAuth HTTP protocol fixture |
| `frontend/src/__tests__/e2e/mock-embedding.test.ts` | 无需独立运行 | 前端测试运行器 · E2E embedding HTTP boundary |
| `frontend/src/__tests__/e2e/mock-model-control-connections.test.ts` | 无需独立运行 | 前端测试运行器 · mock model controls |
| `frontend/src/__tests__/e2e/mock-model-observability.test.ts` | 无需独立运行 | 前端测试运行器 · mock model E2E observability |
| `frontend/src/__tests__/e2e/mock-provider-mcp.test.ts` | 无需独立运行 | 前端测试运行器 · MCP import response gate |
| `frontend/src/__tests__/e2e/model-tool-discovery.test.ts` | 无需独立运行 | 前端测试运行器 · mock model deferred tool discovery |
| `frontend/src/__tests__/e2e/transport-faults.test.ts` | 无需独立运行 | 前端测试运行器 · transport fault injection |
| `knowledge_runtime/tests/e2e/milvus_snapshot.py` | 无需独立运行 | 知识运行时 · Read real Milvus data for E2E assertions from the Runtime-owned environment. |
| `scripts/run-e2e-local.sh` | 无需独立运行 | 构建、调度或运行环境 |
