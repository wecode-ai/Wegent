# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from executor_manager.routers import sandbox as sandbox_routes
from executor_manager.services.sandbox.manager import SandboxLifecycleUnavailable


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "status_code"),
    [
        (SandboxLifecycleUnavailable("coordination unavailable"), 503),
        ("Sandbox 123 not found", 404),
    ],
)
async def test_keep_alive_reports_retryable_coordination_failure(
    mocker, error, status_code
):
    manager = mocker.Mock(keep_alive=mocker.AsyncMock(return_value=(None, error)))
    mocker.patch.object(sandbox_routes, "get_sandbox_manager", return_value=manager)

    with pytest.raises(HTTPException) as exc_info:
        await sandbox_routes.keep_alive(
            sandbox_id="123",
            request=sandbox_routes.KeepAliveRequest(timeout=60),
            http_request=SimpleNamespace(client=None),
        )

    assert exc_info.value.status_code == status_code
    manager.keep_alive.assert_awaited_once_with("123", 60)


@pytest.mark.asyncio
async def test_cleanup_stale_sandboxes_returns_not_stale_reasons(mocker):
    manager = mocker.Mock()
    manager.cleanup_stale_sandboxes = mocker.AsyncMock(
        return_value={
            "target": "sandboxes",
            "inactive_hours": 24,
            "dry_run": False,
            "deleted": [],
            "skipped": [
                {
                    "sandbox_id": "123",
                    "reason": "not_stale",
                    "last_activity_at": "2026-05-18T10:30:00",
                    "eligible_after": "2026-05-19T10:30:00",
                }
            ],
            "failed": [],
        }
    )
    mocker.patch.object(sandbox_routes, "get_sandbox_manager", return_value=manager)

    result = await sandbox_routes.cleanup_stale_sandboxes(
        request=sandbox_routes.CleanupStaleSandboxesRequest(
            inactive_hours=24,
            dry_run=False,
        ),
        http_request=SimpleNamespace(client=SimpleNamespace(host="127.0.0.1")),
    )

    assert result["skipped"][0]["reason"] == "not_stale"
    manager.cleanup_stale_sandboxes.assert_awaited_once_with(
        inactive_hours=24,
        dry_run=False,
    )


@pytest.mark.asyncio
async def test_cleanup_sandbox_by_task_id_calls_manager(mocker):
    manager = mocker.Mock()
    manager.cleanup_sandbox_by_task_id = mocker.AsyncMock(
        return_value={
            "target": "sandbox",
            "task_id": 1967,
            "sandbox_id": "1967",
            "dry_run": False,
            "archive_before_delete": False,
            "deleted": True,
            "redis_cleared": True,
        }
    )
    mocker.patch.object(sandbox_routes, "get_sandbox_manager", return_value=manager)

    result = await sandbox_routes.cleanup_sandbox_by_task_id(
        request=sandbox_routes.CleanupSandboxByTaskRequest(
            task_id=1967,
            dry_run=False,
            archive_before_delete=False,
        ),
        http_request=SimpleNamespace(client=SimpleNamespace(host="127.0.0.1")),
    )

    assert result["deleted"] is True
    manager.cleanup_sandbox_by_task_id.assert_awaited_once_with(
        task_id=1967,
        dry_run=False,
        archive_before_delete=False,
        delete_on_archive_failure=False,
    )


def test_delayed_termination_cannot_reacquire_a_later_turn(mocker):
    from executor_manager.services.sandbox import SandboxManager

    manager = SandboxManager()
    mocker.patch.object(sandbox_routes, "get_sandbox_manager", return_value=manager)
    lock = manager._lifecycle_lock
    mocker.patch.object(lock, "transfer_owned", return_value=None)
    acquire = mocker.patch.object(lock, "acquire_owned", return_value="later-owner")
    terminate = mocker.patch.object(manager, "_terminate_sandbox_locked")
    app = FastAPI()
    app.include_router(sandbox_routes.router)
    with TestClient(app) as client:
        response = client.post(
            "/sandboxes/123/terminate-with-lease", json={"owner_token": "stale"}
        )

    assert response.status_code == 503
    assert "stale" not in response.text
    acquire.assert_not_called()
    terminate.assert_not_called()


def test_cleanup_state_never_reports_storage_failure_as_absence(mocker):
    from executor_manager.services.sandbox import SandboxManager

    manager = SandboxManager()
    mocker.patch.object(sandbox_routes, "get_sandbox_manager", return_value=manager)
    mocker.patch.object(
        manager._repository, "load_sandbox", side_effect=OSError("unavailable")
    )
    app = FastAPI()
    app.include_router(sandbox_routes.router)
    with TestClient(app) as client:
        response = client.get("/sandboxes/123/cleanup-state")
    assert response.status_code == 503
