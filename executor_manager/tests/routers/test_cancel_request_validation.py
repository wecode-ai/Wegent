# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cancellation IDs must reject JSON booleans, strings and floats before dispatch."""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client() -> TestClient:
    with patch(
        "executor_manager.executors.docker.executor.subprocess.run",
        return_value=MagicMock(stdout="Docker version 27.0.0", returncode=0),
    ):
        from executor_manager.routers.routers import app

    return TestClient(app)


TASK_CANCEL = "/executor-manager/tasks/cancel"
V1_CANCEL = "/executor-manager/v1/cancel"


@pytest.mark.parametrize(
    ("endpoint", "field"),
    [(TASK_CANCEL, "task_id"), (V1_CANCEL, "task_id"), (V1_CANCEL, "subtask_id")],
)
@pytest.mark.parametrize("value", [False, True, "1", 1.0])
def test_cancel_rejects_non_integer_id(
    client: TestClient, endpoint: str, field: str, value: object
) -> None:
    payload = {"task_id": 0, field: value}
    response = client.post(endpoint, json=payload)

    assert response.status_code == 422
    assert "detail" in response.json()


@pytest.mark.parametrize("endpoint", [TASK_CANCEL, V1_CANCEL])
@pytest.mark.parametrize("task_id", [0, 1, 999999])
def test_cancel_accepts_task_id(
    client: TestClient, endpoint: str, task_id: int
) -> None:
    response = client.post(endpoint, json={"task_id": task_id})

    assert response.status_code != 422


@pytest.mark.parametrize("subtask_id", [None, 1, 999999])
def test_cancel_accepts_optional_subtask_id(
    client: TestClient, subtask_id: int | None
) -> None:
    response = client.post(V1_CANCEL, json={"task_id": 0, "subtask_id": subtask_id})

    assert response.status_code != 422
