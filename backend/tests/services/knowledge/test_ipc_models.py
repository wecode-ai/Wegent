# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.ipc import models


def test_empty_catalog_is_authoritative(monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/test.sock")
    post = Mock(return_value=b"[]")
    monkeypatch.setattr(models, "post", post)
    user = SimpleNamespace(id=17, user_name="alice")
    assert models.available_models(user, "group", "embedding") == []
    post.assert_called_once_with(
        "/test.sock",
        "/uds/models/list",
        {
            "user_id": 17,
            "user_name": "alice",
            "namespace": "group",
            "category": "embedding",
        },
    )


def test_config_keeps_worker_env_and_source_spec(monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/test.sock")
    monkeypatch.setenv("TEST_MODEL_VAR", "test")
    post = Mock(return_value=b'{"api_key":"test-alice"}')
    monkeypatch.setattr(models, "post", post)
    env = {"api_key": "${TEST_MODEL_VAR}-${user.name}"}
    spec = {"modelConfig": {"env": env}}
    assert (
        models.extract_and_process_model_config(spec, 17, "alice")["api_key"]
        == "test-alice"
    )
    assert (
        post.call_args.args[2]["model_spec"]["modelConfig"]["env"]["api_key"]
        == "test-${user.name}"
    )
    assert env["api_key"] == "${TEST_MODEL_VAR}-${user.name}"


def test_unavailable_socket_never_dispatches_locally(monkeypatch):
    post = Mock(side_effect=ConnectionError())
    monkeypatch.setattr(models, "post", post)
    with pytest.raises(ConnectionError):
        models.available_models(
            SimpleNamespace(id=17, user_name="alice"), "default", "llm"
        )
    with pytest.raises(ConnectionError):
        models.extract_and_process_model_config(
            {"modelConfig": {"env": {"api_key": "sk-test"}}}, 17, "alice"
        )
    assert post.call_count == 2


async def test_summary_runs_once_and_keeps_task_identity(monkeypatch):
    from unittest.mock import AsyncMock

    from app.schemas.background_task import BackgroundTaskConfig

    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/test.sock")
    post = AsyncMock(
        return_value=b'{"task_id":8,"subtask_id":9,"raw_content":"{}","parsed_content":{}}'
    )
    monkeypatch.setattr("app.ipc.client.post_async", post)
    executor = models.SummaryExecutor(17)
    config = BackgroundTaskConfig(
        task_type="summary",
        summary_type="document",
        knowledge_base_id=4,
        document_id=5,
        model_config={"model": "openai"},
    )

    async def run():
        return await executor.execute(
            system_prompt="summary",
            user_message="message",
            config=config,
            parse_json=True,
        )

    result = await run()
    assert result.success and (result.task_id, result.subtask_id) == (8, 9)
    assert post.call_args.args[2]["document_id"] == 5
    post.side_effect = TimeoutError()
    assert not (await run()).success
    assert post.await_count == 2
