---
sidebar_position: 19
---

# 沙箱工作区归档

沙箱工作区归档用于在 Sandbox runtime 被 24 小时空闲清理删除前保存文件状态，并在同一 Task 后续重新对话时恢复到新建的 Sandbox runtime。该机制复用现有 executor Pod 工作区归档链路，executor 与 sandbox 都使用 `home/` 和 `workspace/` 两个归档根目录，并通过 `runtime_type` 选择运行时 home 路径。

## 适用场景

该能力只处理 Sandbox runtime 的生命周期恢复：

- Sandbox 空闲超过清理阈值后，Executor Manager 在删除前请求 Backend 归档。
- 用户后续继续同一个 Task 的沙箱对话时，Executor Manager 新建 Sandbox，并请求 Backend 恢复归档。
- 自动清理中的归档失败会在宽限期内重试，超过宽限期后可继续清理。已有待恢复标记的 Sandbox 若重试恢复失败，创建会返回 `failed`，并清除运行时 URL。

普通 executor Pod 仍使用 code task 恢复链路。调用不传 `runtime_type` 时默认按 executor 行为处理。

## 内部服务鉴权

手动归档、沙箱归档和恢复请求都需要携带 `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`。Backend 和 Executor Manager 必须使用相同的 `INTERNAL_SERVICE_TOKEN`。Docker Compose 从根目录的 `.env` 读取该配置。

升级前，请检查 Executor Manager 的 `TASK_API_DOMAIN`。归档和恢复回调会向这个地址发送共享令牌。Docker Compose 默认使用 `http://backend:8000`，此地址通过与执行器容器共享的 `wegent-network` 明文传输令牌。除本机回环连接外，所有回调（包括通过该共享网络的回调）都必须使用 HTTPS 或经过身份验证的加密隧道。请将 `TASK_API_DOMAIN` 设为受保护的地址，并确保执行器容器也能访问该地址。

滚动升级时，先配置并升级所有 Executor Manager 实例，再升级 Backend。旧版 Manager 不发送凭证，升级后的 Backend 会拒绝这些回调并返回 401。

## 架构

归档路径：

1. `SandboxManager.cleanup_stale_sandboxes()` 找到过期 Sandbox。
2. Executor Manager 调用 Backend 内部接口 `POST /api/internal/workspace-archives/{task_id}/archive-sandbox`。
3. Backend `ArchiveService` 生成对象存储预签名上传 URL，并调用 Executor Manager `/executor/archive`。
4. Executor Manager 将 `runtime_type=sandbox` 转发到对应 executor envd `/api/archive`。
5. envd 打包 Sandbox 文件并上传到对象存储。
6. Backend 将归档元数据写入 `Task.status.archive`。
7. Executor Manager 删除 Sandbox。

恢复路径：

1. 后续对话需要 Sandbox 时，Executor Manager 新建 Sandbox。
2. 容器运行且工作区初始化后，Executor Manager 调用 Backend 内部接口 `POST /api/internal/workspace-archives/{task_id}/restore-sandbox`。Skill 同步失败时，Executor Manager 仍会尝试恢复。
3. Backend 检查 `Task.status.archive` 是否存在、未过期且对象仍存在。
4. Backend 生成预签名下载 URL，并调用 Executor Manager `/executor/restore`。
5. Executor Manager 将 `runtime_type=sandbox` 转发到新 Sandbox envd `/api/restore`。
6. envd 下载归档并恢复到 Sandbox 文件系统。

## 目录策略

executor Pod 和 Sandbox runtime 使用同一份 executor/envd 代码。归档格式统一为 `home/` 和 `workspace/` 两个根目录，但 envd 通过 `runtime_type` 选择运行时 home 路径：

| runtime_type | 归档目录 | tar 内部根目录 | 说明 |
| --- | --- | --- | --- |
| `executor` | `$HOME` 中的 Claude 配置、`/workspace/{task_id}` | `home/`、`workspace/` | 默认值，只保留 `.claude/` 与 `.claude.json`，避免归档凭证和运行时挂载 |
| `sandbox` | `/home/user`、`/workspace/{task_id}` | `home/`、`workspace/` | 覆盖 Sandbox 当前工作目录和兼容工作区路径 |

归档会排除常见大目录和缓存，例如：

- `node_modules`
- `.venv`、`venv`
- `__pycache__`
- `.cache`
- `.npm`
- `.pnpm-store`
- `.yarn`
- `build`、`dist`、`target`
- `*.log`

恢复时，`workspace/*` 写回 `/workspace/{task_id}`；`home/*` 对 executor 写回 `$HOME`，对 sandbox 写回 `/home/user`。

executor 的 home 恢复同样使用 allowlist。旧归档中如果包含 `.ssh/`、`.npmrc`、`.config/`、`.local/`、`.gvm/` 或 code-server 运行时目录，envd 会跳过这些成员，避免恢复凭证或写入 Kubernetes 只读挂载。

## 旧归档兼容

早期 executor 归档没有 `home/` 与 `workspace/` 根目录：工作区文件直接位于 tar 根目录，Claude home 配置位于 `__home__/.claude/` 与 `__home__/.claude.json`。当前恢复逻辑会兼容该格式：

- tar 根目录下不属于 `home/`、`workspace/`、`__home__/` 的成员按旧工作区内容恢复到 `/workspace/{task_id}`。
- `__home__/.claude/` 与 `__home__/.claude.json` 按 executor home allowlist 恢复到运行时 home。
- 恢复仍会应用排除规则，跳过缓存、大目录和 code-server 运行状态。
- 恢复日志会输出新旧格式分别恢复的成员数量，便于排查“下载成功但内容为空”的情况。

## 失败处理

Sandbox 清理和恢复采用 best-effort 策略：

- Docker Sandbox 归档失败时，若容器仍存在或无法确认已删除，空闲 GC 会保留工作区。绑定缺失时会查询该任务的受管容器，包括已停止或缺少类型标签的容器。显式设置 `WORKSPACE_ARCHIVE_ENABLED=false` 时，空闲 GC 可在宽限期后清理仍有会话的容器。
- 停止的 Docker 容器无法通过 envd 上传。运维人员可在对应 Docker 主机上从任务绑定取得完整容器 ID，核对容器名称、任务归属和 Sandbox 类型，再用 `docker start <container-id>` 启动同一个容器。待容器健康后重新发起归档，确认归档回执后再清理。若容器无法启动，保留该容器及其挂载，以便提取工作区。
- 每次 Sandbox 归档写入独立对象键。对象存储应配置覆盖 `workspace-archives/` 的生命周期规则，保留期至少与 `WORKSPACE_ARCHIVE_RETENTION_DAYS` 一致，以回收较旧或未提交的上传对象。
- 首次激活且没有待恢复标记时，如果仅归档恢复失败，服务会记录 warning，Sandbox 仍可用于后续对话。
- Skill 同步和归档恢复同时失败时，创建结果为 `failed`，并留下待恢复标记。只要恢复仍失败，后续创建就会继续返回失败，即使 Skill 同步已成功。清理会保留原归档。
- 清理会删除运行时和执行记录。保存待恢复标记时，TTL 至少为 Sandbox 常规会话有效期和 `WORKSPACE_ARCHIVE_RETENTION_DAYS`（默认 30 天）中的较大值。再次保存待恢复状态会重新计算 TTL。若修改归档保留期，请在 Backend 和 Executor Manager 配置相同值。
- 没有 `task_id` 的 Sandbox：跳过归档和恢复。
- 归档已过期或确认对象不存在：Backend 返回跳过恢复的回执。对象存储请求失败且已有待恢复标记时，后续创建会重试恢复。

## 管理清理接口

除全量 stale cleanup 外，管理员可以按 Task 精确清理一个 Sandbox runtime，避免遍历全部 Sandbox：

```bash
curl -X POST http://localhost:8000/api/admin/runtime-cleanup/sandbox \
  -H 'Content-Type: application/json' \
  -d '{"task_id": 1973, "dry_run": false, "archive_before_delete": true}'
```

Backend 会转发到 Executor Manager：

```bash
curl -X POST http://localhost:8001/executor-manager/sandboxes/cleanup-by-task \
  -H 'Content-Type: application/json' \
  -d '{"task_id": 1973, "dry_run": false, "archive_before_delete": true}'
```

该接口会优先使用 Redis 中记录的容器名删除；如果 Redis 容器名已过期或不匹配，会回退到 `task_id` 标签删除对应 Sandbox 容器，并清理 Redis 中的 Sandbox 元数据。

## Stale Cache 处理

Chat Shell 的 Sandbox client 在复用本地缓存的 `sandbox_id` 前会重新查询 Executor Manager。若缓存的 Sandbox 已被删除、返回 404 或状态不是 `running`，client 会清空缓存并重新创建。

如果执行请求发出时 Sandbox 刚好被删除，`execute` 遇到 404 或 not found 后会清空缓存、重新创建 Sandbox，并重试一次。只重试一次是为了避免基础设施故障时进入循环。

## 并发重建处理

同一个 Task 的 Sandbox 重建在 Executor Manager 内按 `task_id` 串行化。第一个请求在锁内启动容器、尝试恢复归档并写入创建结果。并发进入的后续请求在锁内重新检查状态，并复用健康的 `running` 实例。

## 本地验证

单元测试：

```bash
cd executor
uv run pytest tests/test_envd_workspace_archive.py

cd ../executor_manager
uv run pytest tests/services/test_sandbox_manager.py tests/routers/test_sandbox_cleanup_routes.py tests/routers/test_workspace_archive_routes.py -q

cd ../backend
uv run pytest tests/api/endpoints/internal/test_workspace_archives_api.py tests/api/endpoints/test_admin_runtime_cleanup_api.py -q

cd ../chat_shell
uv run pytest tests/test_sandbox_client.py
```

手工验证时，在 Sandbox 中分别写入 `/home/user` 和 `/workspace/{task_id}` 文件，触发 stale cleanup 后继续同一 Task 对话，确认新 Sandbox 中两个路径的文件都已恢复。
