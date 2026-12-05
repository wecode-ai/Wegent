# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from app.schemas.runtime_work import (
    LocalTaskSummary,
    RuntimeGuidanceRequest,
    RuntimeTaskAddress,
    RuntimeTaskCreatePayload,
    RuntimeTaskCreateRequest,
    RuntimeTaskMaterializeRequest,
)

PROTOCOL_DIR = Path(__file__).resolve().parents[3] / "shared" / "protocol"


def test_connection_event_attribution_survives_cloud_transcript_and_send() -> None:
    from app.schemas.runtime_work import NormalizedRuntimeMessage, RuntimeSendRequest

    source = {"source": "connection_event"}
    message = NormalizedRuntimeMessage.model_validate(
        {"id": "event", "role": "user", "content": "Document updated", "source": source}
    )
    assert message.model_dump()["source"] == source
    request = RuntimeSendRequest.model_validate(
        {
            "address": {"deviceId": "device", "taskId": "task"},
            "message": "Continue after event",
            "source": source,
            "resourceEventKeys": ["a" * 64],
        }
    )
    assert request.resource_event_keys == ["a" * 64]
    assert request.model_dump(by_alias=True)["source"] == source
    with pytest.raises(ValidationError):
        NormalizedRuntimeMessage.model_validate(
            {"id": "event", "role": "user", "source": {"source": "im"}}
        )


def test_stand_in_source_attributions_survive_cloud_transcript_without_widening_send() -> (
    None
):
    from app.schemas.runtime_work import NormalizedRuntimeMessage, RuntimeSendRequest

    for source in [
        {"source": "connection_work"},
        {"source": "stand_in_activity"},
        {"source": "stand_in_activity", "taskId": "child-1"},
        {"source": "connection_event", "sourceName": "发布文档"},
    ]:
        message = NormalizedRuntimeMessage.model_validate(
            {"id": "msg", "role": "user", "content": "Follow-up", "source": source}
        )
        assert message.model_dump(by_alias=True)["source"] == source

    for executor_only_source in [
        {"source": "connection_work"},
        {"source": "stand_in_activity"},
    ]:
        with pytest.raises(ValidationError):
            RuntimeSendRequest.model_validate(
                {
                    "address": {"deviceId": "device", "taskId": "task"},
                    "message": "Forbidden client attribution",
                    "source": executor_only_source,
                }
            )


def test_transcript_preserves_canonical_turns_and_execution_state():
    from app.schemas.runtime_work import RuntimeTranscriptResponse

    payload = {
        "taskId": "task-1",
        "threadId": "thread-native",
        "workspacePath": "/repo",
        "runtime": "codex",
        "runtimeTurns": [
            {"id": "turn-1", "items": [{"id": "live-command", "type": "block"}]}
        ],
        "supersededTurnIds": ["old-attempt"],
        "turns": [
            {
                "id": "turn-1",
                "status": "done",
                "items": [
                    {"id": "text-1", "type": "assistant_text", "content": "Done"}
                ],
            }
        ],
        "running": False,
        "historyUnavailable": False,
        "origin": {"projectStore": "backend", "projectId": "p"},
        "turnNavigation": [{"turnId": "turn-1", "messageIndex": 0}],
    }
    result = RuntimeTranscriptResponse.model_validate(payload).model_dump(by_alias=True)
    for key, value in payload.items():
        assert result[key] == value
    del payload["turns"]
    with pytest.raises(ValidationError):
        RuntimeTranscriptResponse.model_validate(payload)


def test_transcript_preserves_guidance_correction_prompt_visibility():
    from app.schemas.runtime_work import RuntimeTranscriptResponse

    result = RuntimeTranscriptResponse.model_validate(
        {
            "taskId": "task-1",
            "workspacePath": "/repo",
            "runtime": "codex",
            "turns": [],
            "messages": [
                {
                    "id": "original-guidance-1",
                    "role": "user",
                    "content": "Revised guidance",
                    "runtimeGuidance": True,
                },
                {
                    "id": "continuation-1",
                    "role": "user",
                    "content": "Continue with the revised guidance",
                    "suppressedUserMessage": True,
                },
            ],
        }
    ).model_dump(by_alias=True)

    guidance, continuation = result["messages"]
    assert guidance["runtimeGuidance"] is True
    assert "suppressedUserMessage" not in guidance
    assert continuation["suppressedUserMessage"] is True


def test_runtime_task_create_v2_matches_cross_runtime_golden_contract() -> None:
    fixtures = json.loads(
        (PROTOCOL_DIR / "runtime_task_create_request_v2.golden.json").read_text()
    )
    schema = json.loads(
        (PROTOCOL_DIR / "runtime_task_create_request_v2.schema.json").read_text()
    )
    validator = Draft202012Validator(schema)

    for fixture in fixtures.values():
        validator.validate(fixture)
        request = RuntimeTaskCreateRequest.model_validate(fixture)
        serialized = request.model_dump(by_alias=True, exclude_none=True)

        assert serialized["schemaVersion"] == 2
        assert serialized["deviceId"] == fixture["deviceId"]
        assert serialized["modelId"] == fixture["modelId"]
        assert serialized["modelType"] == fixture["modelType"]
        assert serialized["modelOptions"] == fixture["modelOptions"]
        assert "modelConfig" not in serialized


def test_runtime_task_create_v3_adds_team_without_changing_legacy_request() -> None:
    legacy = RuntimeTaskCreateRequest(
        deviceId="device-1",
        workspacePath="/repo",
        runtime="codex",
        message="legacy request",
    )
    assert "teamId" not in legacy.model_dump(by_alias=True, exclude_none=True)
    assert "newSession" not in legacy.model_dump(by_alias=True, exclude_none=True)

    request = RuntimeTaskCreateRequest(
        schemaVersion=3,
        wegentTeamId=7,
        deviceId="device-1",
        workspacePath="/repo",
        runtime="codex",
        message="team request",
    )
    assert request.wegent_team_id == 7

    with pytest.raises(
        ValidationError,
        match="wegentTeamId requires RuntimeTaskCreateRequest V3",
    ):
        RuntimeTaskCreateRequest(
            schemaVersion=2,
            wegentTeamId=7,
            deviceId="device-1",
            workspacePath="/repo",
            runtime="codex",
            message="old protocol",
        )


def test_runtime_task_materialize_request_controls_session_boundary() -> None:
    request = RuntimeTaskMaterializeRequest(
        schemaVersion=3,
        wegentTeamId=7,
        deviceId="device-1",
        workspacePath="/repo",
        runtime="codex",
        message="continue",
        newSession=False,
    )

    assert request.new_session is False
    assert request.model_dump(by_alias=True)["newSession"] is False


def test_runtime_task_address_accepts_additive_team_binding() -> None:
    address = RuntimeTaskAddress.model_validate(
        {
            "deviceId": "device-1",
            "taskId": "runtime-1",
            "runtimeHandle": {"wegentTeam": {"id": 7}},
        }
    )

    assert address.runtime_handle == {"wegentTeam": {"id": 7}}


def test_local_task_summary_projects_model_identity_without_runtime_handle() -> None:
    summary = LocalTaskSummary.model_validate(
        {
            "taskId": "codex-queue-293",
            "workspacePath": "/workspace",
            "title": "Issue execution",
            "runtime": "codex",
            "runtimeHandle": {
                "threadId": "private-thread",
                "transcript": "must not escape",
                "modelSelection": {
                    "modelName": "moonshot-kimi-k2.7-code-highspeed",
                    "modelType": "public",
                    "options": {
                        "weworkCloudModelNamespace": "default",
                        "weworkCloudModelResourceUserId": "0",
                    },
                },
            },
        }
    )

    payload = summary.model_dump(by_alias=True, exclude_none=True)

    assert "runtimeHandle" not in payload
    assert payload["modelSelection"] == {
        "modelName": "moonshot-kimi-k2.7-code-highspeed",
        "modelType": "public",
        "options": {
            "weworkCloudModelNamespace": "default",
            "weworkCloudModelResourceUserId": "0",
        },
    }


def test_runtime_guidance_accepts_image_attachment_without_text() -> None:
    request = RuntimeGuidanceRequest(
        address=RuntimeTaskAddress(deviceId="device-1", taskId="runtime-1"),
        attachmentIds=[1],
    )

    assert request.message == ""
    assert request.attachment_ids == [1]


def test_runtime_guidance_requires_text_or_attachment() -> None:
    with pytest.raises(ValidationError, match="message or attachment is required"):
        RuntimeGuidanceRequest(
            address=RuntimeTaskAddress(deviceId="device-1", taskId="runtime-1"),
        )


def test_runtime_task_create_preserves_ordered_message_group() -> None:
    batch = {
        "id": "batch-1",
        "steps": [
            {
                "id": "first",
                "mode": "goal",
                "content": "Finish the implementation",
                "attachmentIds": [17],
                "attachments": [],
            },
            {
                "id": "second",
                "mode": "normal",
                "content": "Summarize the verification",
                "attachmentIds": [],
                "attachments": [],
            },
        ],
    }
    request = RuntimeTaskCreateRequest(
        schemaVersion=2,
        taskId="runtime-1",
        runtime="codex",
        message="Finish the implementation",
        clientUserMessageId="first",
        initialMessageSequence=batch,
    )

    assert request.model_dump(by_alias=True)["initialMessageSequence"] == batch
    payload = RuntimeTaskCreatePayload(
        schemaVersion=2,
        runtime=request.runtime,
        taskId=request.local_task_id,
        message=request.message,
        title="Verify message group",
        executionRequest={},
        clientUserMessageId=request.client_user_message_id,
        initialMessageSequence=request.initial_message_sequence,
    )
    assert payload.model_dump(by_alias=True)["initialMessageSequence"] == batch


def test_runtime_task_create_v2_accepts_input_composer_capabilities() -> None:
    request = RuntimeTaskCreateRequest(
        schemaVersion=2,
        projectId=7,
        deviceWorkspaceId=9,
        taskId="runtime-1",
        runtime="codex",
        runtimePermissionMode="plan",
        message="Implement the task",
        clientUserMessageId="message-1",
        modelSelection={
            "modelName": "gpt-5.6",
            "modelType": "cloud",
            "options": {"reasoningEffort": "high"},
        },
        initialGoal={
            "objective": "Finish the implementation",
            "status": "active",
            "tokenBudget": 100_000,
        },
        initialSupervisor={
            "mode": "auto",
            "instructions": "Check progress and correct deviations",
            "modelSelection": {
                "modelName": "gpt-5.6",
                "modelType": "cloud",
                "options": {},
            },
            "intervalSeconds": 60,
        },
        additionalSkills=[{"name": "project-space"}],
        attachments=[{"id": 11, "name": "requirements.md"}],
        origin={
            "type": "board_task",
            "cloudProjectId": "5",
            "loopItemId": "item-1",
        },
    )

    assert request.schema_version == 2
    assert request.local_task_id == "runtime-1"
    assert request.runtime_permission_mode == "plan"
    assert request.initial_goal is not None
    assert request.initial_goal.token_budget == 100_000
    assert request.initial_supervisor is not None
    assert request.initial_supervisor.interval_seconds == 60
    assert request.origin == {
        "type": "board_task",
        "cloudProjectId": "5",
        "loopItemId": "item-1",
    }


def test_runtime_task_create_v2_rejects_materialized_model_config() -> None:
    with pytest.raises(ValidationError, match="cannot carry materialized modelConfig"):
        RuntimeTaskCreateRequest(
            schemaVersion=2,
            runtime="codex",
            message="Implement the task",
            modelConfig={"api_key": "must-not-cross-intent-boundary"},
        )


def test_runtime_task_create_accepts_plugin_credential_references() -> None:
    request = RuntimeTaskCreateRequest(
        schemaVersion=2,
        runtime="codex",
        message="Implement the task",
        projectPlugins=[
            {
                "id": "github@openai",
                "config": {"repository": "wecode-ai/Wegent"},
                "credentialRefs": [
                    {"name": "github", "ref": "plugin-connection/github"}
                ],
            }
        ],
    )

    assert request.project_plugins[0]["credentialRefs"][0]["name"] == "github"


@pytest.mark.parametrize(
    "secret_config",
    [
        {"api_key": "plaintext-key"},
        {"nested": [{"clientSecret": "plaintext-secret"}]},
        {"material": "-----BEGIN RSA PRIVATE KEY-----\nplaintext"},
    ],
)
def test_runtime_task_create_rejects_plugin_credentials(
    secret_config: dict,
) -> None:
    with pytest.raises(ValidationError, match="use credential_refs"):
        RuntimeTaskCreateRequest(
            schemaVersion=2,
            runtime="codex",
            message="Implement the task",
            projectPlugins=[{"id": "github@openai", "config": secret_config}],
        )


def test_runtime_task_create_preserves_cloud_project_id_as_string() -> None:
    request = RuntimeTaskCreateRequest(
        runtime="codex",
        message="Implement the task",
        cloudProjectId="3925292983218430463",
    )

    payload = request.model_dump(by_alias=True, exclude_none=True)

    assert payload["cloudProjectId"] == "3925292983218430463"


def test_runtime_task_create_rejects_invalid_supervisor_interval() -> None:
    with pytest.raises(ValidationError):
        RuntimeTaskCreateRequest(
            schemaVersion=2,
            projectId=7,
            deviceWorkspaceId=9,
            runtime="codex",
            message="Implement the task",
            initialSupervisor={
                "mode": "auto",
                "modelSelection": {
                    "modelName": "gpt-5.6",
                    "modelType": "cloud",
                    "options": {},
                },
                "intervalSeconds": 15,
            },
        )


def test_transcript_message_preserves_guidance_boundary():
    from app.schemas.runtime_work import NormalizedRuntimeMessage

    message = NormalizedRuntimeMessage(id="guidance", role="user", runtimeGuidance=True)
    assert message.model_dump(by_alias=True)["runtimeGuidance"] is True
