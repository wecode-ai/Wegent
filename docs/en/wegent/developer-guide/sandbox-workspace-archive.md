---
sidebar_position: 19
---

# Sandbox Workspace Archive

Sandbox workspace archive preserves file state before a Sandbox runtime is deleted by the 24-hour idle cleanup, then restores those files when the same Task creates a new Sandbox runtime during a later conversation. The feature reuses the existing executor Pod workspace archive pipeline. Executor and sandbox archives both use `home/` and `workspace/` roots, with `runtime_type` selecting the runtime-specific home path.

## Scope

This feature covers Sandbox runtime lifecycle recovery:

- When a Sandbox is idle past the cleanup threshold, Executor Manager asks Backend to archive it before deletion.
- When the user continues the same Task later, Executor Manager creates a new Sandbox and asks Backend to restore the archive.
- Automatic cleanup retries archive failures during the grace period and can remove the runtime afterward. If a Sandbox already has a pending restore marker and the restore retry fails, creation returns `failed` and clears the runtime URL.

Regular executor Pods continue to use the code task recovery flow. Calls that omit `runtime_type` use the default executor behavior.

## Internal service authentication

Manual archive, sandbox archive, and sandbox restore requests require `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`. Backend and Executor Manager must use the same `INTERNAL_SERVICE_TOKEN`. Docker Compose reads it from the root `.env` file.

Before upgrading, check `TASK_API_DOMAIN` on Executor Manager. Archive and restore callbacks send the shared token to this URL. The Docker Compose default, `http://backend:8000`, sends the token in plaintext over `wegent-network`, which executor containers also use. All callbacks outside loopback, including those on this shared network, require HTTPS or an authenticated encrypted tunnel. Set `TASK_API_DOMAIN` to the protected endpoint and make sure executor containers can also reach it.

For rolling upgrades, configure and upgrade all Executor Manager instances before upgrading Backend. Older managers omit the credentials and will receive 401 responses from the upgraded Backend.

## Architecture

Archive flow:

1. `SandboxManager.cleanup_stale_sandboxes()` finds an expired Sandbox.
2. Executor Manager calls Backend internal API `POST /api/internal/workspace-archives/{task_id}/archive-sandbox`.
3. Backend `ArchiveService` generates a presigned object-storage upload URL and calls Executor Manager `/executor/archive`.
4. Executor Manager forwards `runtime_type=sandbox` to the target executor envd `/api/archive`.
5. envd packages Sandbox files and uploads the archive to object storage.
6. Backend stores archive metadata in `Task.status.archive`.
7. Executor Manager deletes the Sandbox.

Restore flow:

1. A later conversation needs a Sandbox, so Executor Manager creates one.
2. Once the container is running and its workspace is initialized, Executor Manager calls the Backend internal API `POST /api/internal/workspace-archives/{task_id}/restore-sandbox`. Executor Manager still attempts restoration if skill synchronization failed.
3. Backend checks that `Task.status.archive` exists, has not expired, and the object still exists.
4. Backend generates a presigned download URL and calls Executor Manager `/executor/restore`.
5. Executor Manager forwards `runtime_type=sandbox` to the new Sandbox envd `/api/restore`.
6. envd downloads the archive and restores it into the Sandbox filesystem.

## Path Strategy

executor Pods and Sandbox runtimes use the same executor/envd code. The archive format is unified as `home/` and `workspace/` roots, while envd selects the runtime home path by `runtime_type`:

| runtime_type | Archived paths | Archive roots | Notes |
| --- | --- | --- | --- |
| `executor` | Claude config under `$HOME` and `/workspace/{task_id}` | `home/`, `workspace/` | Default value; only keeps `.claude/` and `.claude.json` to avoid archiving credentials and runtime mounts |
| `sandbox` | `/home/user` and `/workspace/{task_id}` | `home/`, `workspace/` | Covers the Sandbox working directory and compatibility workspace path |

Archives exclude common large directories and caches, including:

- `node_modules`
- `.venv`, `venv`
- `__pycache__`
- `.cache`
- `.npm`
- `.pnpm-store`
- `.yarn`
- `build`, `dist`, `target`
- `*.log`

During restore, `workspace/*` is written back to `/workspace/{task_id}`. `home/*` is written back to `$HOME` for executor runtimes and `/home/user` for sandbox runtimes.

Executor home restore uses the same allowlist. If an old archive contains `.ssh/`, `.npmrc`, `.config/`, `.local/`, `.gvm/`, or code-server runtime directories, envd skips those members to avoid restoring credentials or writing into Kubernetes read-only mounts.

## Legacy Archive Compatibility

Early executor archives did not use the `home/` and `workspace/` roots: workspace files lived directly at the tar root, while Claude home config lived under `__home__/.claude/` and `__home__/.claude.json`. The current restore logic remains compatible with that format:

- Tar root members that are not under `home/`, `workspace/`, or `__home__/` are restored as legacy workspace content to `/workspace/{task_id}`.
- `__home__/.claude/` and `__home__/.claude.json` are restored to the runtime home through the executor home allowlist.
- Restore still applies exclusion rules and skips caches, large directories, and code-server runtime state.
- Restore logs include member counts for new and legacy formats to help diagnose cases where the download succeeds but no content is restored.

## Failure Handling

Sandbox archive and restore are best effort:

- After a failed archive, idle GC retains the Docker workspace if the container still exists or its absence cannot be confirmed. If the binding is missing, GC checks for managed containers for the task, including stopped containers and containers without a type label. When archiving is explicitly disabled with `WORKSPACE_ARCHIVE_ENABLED=false`, idle GC can clean up containers that still have a session after the grace period.
- The archive HTTP endpoint requires a running Docker container. On the Docker host, find the full container ID in the task binding and verify its name, task ownership, and Sandbox scope. Run `docker start <container-id>` to start that same container. When it is healthy, request the archive again and verify the receipt before cleanup. If it cannot start, retain the container and its mounts for workspace recovery.
- Each Sandbox archive attempt uses a distinct object key. Configure object expiration for the `workspace-archives/` prefix with a lifetime at least as long as `WORKSPACE_ARCHIVE_RETENTION_DAYS` to reclaim older or uncommitted uploads.
- On a fresh activation with no pending restore, an archive-only failure is logged and the Sandbox remains available.
- If skill synchronization and archive restoration both fail, creation records a pending restore and returns `failed`. A subsequent create attempt stays failed if restoration still fails, even when skill synchronization succeeds. Cleanup preserves the prior archive.
- Cleanup removes the runtime and executions. A saved pending restore marker has a TTL of at least the greater of the normal sandbox session lifetime and `WORKSPACE_ARCHIVE_RETENTION_DAYS` (30 days by default). Saving a pending state again resets the TTL. When changing archive retention, set the same value in Backend and Executor Manager.
- Sandbox has no `task_id`: skip archive and restore.
- The archive has expired or storage confirms the object is missing: Backend acknowledges the skipped restore. After a storage request fails, a later create retries restoration when the pending restore marker exists.

## Admin Cleanup API

In addition to full stale cleanup, administrators can clean up one Sandbox runtime by Task without scanning every Sandbox:

```bash
curl -X POST http://localhost:8000/api/admin/runtime-cleanup/sandbox \
  -H 'Content-Type: application/json' \
  -d '{"task_id": 1973, "dry_run": false, "archive_before_delete": true}'
```

Backend forwards the request to Executor Manager:

```bash
curl -X POST http://localhost:8001/executor-manager/sandboxes/cleanup-by-task \
  -H 'Content-Type: application/json' \
  -d '{"task_id": 1973, "dry_run": false, "archive_before_delete": true}'
```

The cleanup first deletes by the container name stored in Redis. If that name is stale or no longer matches a live container, it falls back to deleting Sandbox containers by their `task_id` label, then clears the Sandbox metadata from Redis.

## Stale Cache Handling

The Chat Shell Sandbox client revalidates a cached `sandbox_id` with Executor Manager before reuse. If the cached Sandbox was deleted, returns 404, or is not `running`, the client clears the cache and creates a new Sandbox.

If the Sandbox is deleted between validation and execution start, `execute` clears the cache, creates a new Sandbox, and retries once when it sees 404 or not found. The retry is limited to one attempt to avoid loops during infrastructure failures.

## Concurrent Recreation Handling

Executor Manager serializes Sandbox recreation per `task_id`. The first request starts the container, attempts restoration, and records the create result while holding the lock. Concurrent requests recheck state inside the lock and reuse a healthy `running` Sandbox.

## Local Verification

Run unit tests:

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

For a manual check, write files under both `/home/user` and `/workspace/{task_id}` inside a Sandbox, trigger stale cleanup, then continue the same Task conversation and confirm both paths are restored in the new Sandbox.
