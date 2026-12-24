# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for Artifact agent execution scheduling."""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.core.constants import CLIENT_ORIGIN_FRONTEND
from app.schemas.knowledge_artifact import KnowledgeArtifactType
from app.services.knowledge.artifact_task_launcher import (
    ArtifactTaskConfigurationError,
    ArtifactTaskLauncher,
)


@pytest.mark.asyncio
async def test_launch_schedules_execution():
    launcher = ArtifactTaskLauncher(
        MagicMock(),
        SimpleNamespace(id=7),
    )
    session = SimpleNamespace(
        task=MagicMock(),
        task_id=31,
        user_subtask=SimpleNamespace(id=40),
        assistant_subtask_id=41,
    )
    request = SimpleNamespace(task_id=31, subtask_id=41)
    prepared_team = MagicMock()

    with (
        patch(
            "app.ipc.launch.knowledge_session",
            return_value=session,
        ) as prepare_session,
        patch(
            "app.ipc.launch.execution_request", return_value=request
        ) as prepare_request,
        patch(
            "app.services.knowledge.artifact_task_launcher.enrich_artifact_request"
        ) as enrich,
        patch("app.ipc.launch.dispatch") as schedule_execution,
    ):
        result = await launcher.launch(
            artifact_id="artifact-1",
            attempt=2,
            artifact_type=KnowledgeArtifactType.BRIEFING,
            title="",
            knowledge_base_id=12,
            document_ids=[101],
            instruction=None,
            prepared_team=prepared_team,
        )

    assert prepare_session.call_args.args[3].client_origin == CLIENT_ORIGIN_FRONTEND
    assert prepare_session.call_args.args[3].title == "简报"
    enrich.assert_called_once_with(launcher.db, request, 12, [101])
    assert (
        prepare_session.call_args.args[3].task_name == "knowledge-artifact-artifact-1-2"
    )
    prepare_request.assert_awaited_once()
    schedule_execution.assert_awaited_once_with(request)
    assert result.task_id == 31
    assert result.assistant_subtask_id == 41


@pytest.mark.asyncio
async def test_preflight_rejects_missing_model_before_session_creation():
    launcher = ArtifactTaskLauncher(
        MagicMock(),
        SimpleNamespace(id=7),
    )
    with (
        patch(
            "app.services.knowledge.artifact_task_launcher.settings.DEFAULT_TEAM_KNOWLEDGE",
            "team#default",
        ),
        patch(
            "app.ipc.launch.knowledge_preflight",
            side_effect=ValueError("Bot wegent-knowledge-bot has no model configured"),
        ),
        patch("app.ipc.launch.knowledge_session") as prepare_session,
        pytest.raises(
            ArtifactTaskConfigurationError,
            match="has no model configured",
        ),
    ):
        await launcher.launch(
            artifact_id="artifact-1",
            attempt=1,
            artifact_type=KnowledgeArtifactType.BRIEFING,
            title="项目简报",
            knowledge_base_id=12,
            document_ids=[101],
            instruction=None,
        )

    prepare_session.assert_not_called()


def test_mind_map_prompt_requires_structured_json():
    prompt = ArtifactTaskLauncher._build_prompt(
        KnowledgeArtifactType.MIND_MAP,
        None,
    )

    assert '"schema_version":1' in prompt
    assert "不要使用 Markdown 代码围栏" in prompt
    assert "mermaid" not in prompt.lower()


def test_selected_documents_narrow_only_the_bound_knowledge_base():
    from app.services.knowledge.selected_documents import enrich_artifact_request
    from shared.models.execution import ExecutionRequest
    from shared.models.knowledge import KnowledgeBaseScope

    request = ExecutionRequest(
        user_id=7,
        user_subtask_id=40,
        model_config={"context_window": 16384},
        knowledge_base_ids=[8, 12],
        knowledge_base_scopes=[KnowledgeBaseScope(8), KnowledgeBaseScope(12)],
        prompt="question",
        system_prompt="instructions",
    )
    with patch(
        "app.services.knowledge.selected_documents.process_selected_documents_contexts",
        return_value=("selected text", "updated instructions", []),
    ) as inject:
        enrich_artifact_request(MagicMock(), request, 12, [102, 101])
    assert request.prompt == "selected text"
    assert request.system_prompt == "updated instructions"
    assert request.knowledge_base_ids == [8, 12]
    assert request.knowledge_base_scopes == [
        KnowledgeBaseScope(8),
        KnowledgeBaseScope(12, True, [102, 101]),
    ]
    assert inject.call_args.kwargs["context_window"] == 16384
    assert inject.call_args.kwargs["user_subtask_id"] == 40
