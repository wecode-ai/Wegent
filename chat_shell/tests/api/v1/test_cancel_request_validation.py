# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Cancellation IDs must reject JSON booleans, strings and floats before dispatch."""

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client() -> TestClient:
    """Create test client."""
    from chat_shell.main import app

    return TestClient(app)


@pytest.mark.parametrize("subtask_id", [False, True, "1", 1.0])
def test_cancel_rejects_non_integer_id(client: TestClient, subtask_id: object) -> None:
    response = client.post("/v1/responses/cancel", json={"subtask_id": subtask_id})

    assert response.status_code == 422
    assert "detail" in response.json()


@pytest.mark.parametrize("subtask_id", [0, 1, 999999])
def test_cancel_accepts_integer_id(client: TestClient, subtask_id: int) -> None:
    response = client.post("/v1/responses/cancel", json={"subtask_id": subtask_id})

    assert response.status_code != 422
