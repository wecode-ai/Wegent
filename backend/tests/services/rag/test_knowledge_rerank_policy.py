# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0


from __future__ import annotations

import asyncio
import contextlib
import json
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.knowledge import DocumentStatus, KnowledgeDocument
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User
from app.schemas.knowledge_rerank import (
    KnowledgeRerankPolicyUpdate,
    RerankModelRefInput,
)
from app.services.rag import ranking, rerank, rerank_access, rerank_policy
from app.services.rag.remote_gateway import (
    CandidateOverflow,
    CandidateUnsupported,
    RemoteRagGatewayError,
)
from app.services.rag.runtime_specs import QueryRuntimeSpec
from shared.knowledge_module.operations import QueryTarget, query_candidates
from shared.models import (
    CANDIDATE_PROTOCOL_VERSION,
    RemoteAuthorizedRetrievalResources,
    RemoteCandidateGroup,
    RemoteCandidateRecord,
    RemoteCandidateResponse,
    RemoteRetrievalResourceRef,
    RetrievalScope,
)
from tests.services.rag.knowledge_rerank_helpers import (
    FakeGateway,
    _enable_policy,
    _model_kind,
    _model_payload,
    _model_spec,
    _record,
    _session_factory,
    _setup_kb,
    _spec,
    configure_rerank_settings,
)
from tests.utils.retrieval_resources import embedding_model_kind, retriever_kind


@pytest.fixture(autouse=True)
def fast_rerank_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    configure_rerank_settings(monkeypatch)


def test_system_policy_admin_round_trip_and_approval_change(
    test_client,
    test_db: Session,
    test_admin_token: str,
    test_token: str,
) -> None:
    model = _model_kind(test_db)
    admin_headers = {"Authorization": f"Bearer {test_admin_token}"}
    user_headers = {"Authorization": f"Bearer {test_token}"}

    assert (
        test_client.get(
            "/api/admin/system-config/knowledge-rerank", headers=user_headers
        ).status_code
        == 403
    )
    payload = {
        "enabled": True,
        "default_model": {
            "id": model.id,
            "name": model.name,
            "namespace": model.namespace,
        },
        "approved_models": [
            {"id": model.id, "name": model.name, "namespace": model.namespace}
        ],
        "expected_version": 0,
    }
    saved = test_client.put(
        "/api/admin/system-config/knowledge-rerank",
        json=payload,
        headers=admin_headers,
    )
    assert saved.status_code == 200
    body = saved.json()
    assert body["version"] == 1
    assert body["enabled"] is True
    assert body["default_model_valid"] is True
    assert body["approved_models"][0]["valid"] is True
    assert "base_url" not in saved.text
    assert "rerank.local" not in saved.text

    stale = test_client.put(
        "/api/admin/system-config/knowledge-rerank",
        json=payload,
        headers=admin_headers,
    )
    assert stale.status_code == 409

    changed_spec = json.loads(json.dumps(model.json))
    changed_spec["spec"]["modelConfig"]["env"]["base_url"] = "http://evil.local/v1"
    model.json = changed_spec
    test_db.commit()
    changed = test_client.get(
        "/api/admin/system-config/knowledge-rerank", headers=admin_headers
    )
    assert changed.status_code == 200
    assert changed.json()["approved_models"][0]["valid"] is False
    assert changed.json()["default_model_valid"] is False


def test_admin_rejects_unapproved_default_and_hidden_model(
    test_db: Session, test_admin_token: str, test_client
) -> None:
    model = _model_kind(test_db)
    other = _model_kind(test_db, "rerank-b")
    response = test_client.put(
        "/api/admin/system-config/knowledge-rerank",
        json={
            "enabled": True,
            "default_model": {
                "id": other.id,
                "name": other.name,
                "namespace": other.namespace,
            },
            "approved_models": [
                {"id": model.id, "name": model.name, "namespace": model.namespace}
            ],
        },
        headers={"Authorization": f"Bearer {test_admin_token}"},
    )
    assert response.status_code == 422

    hidden_spec = json.loads(json.dumps(model.json))
    hidden_spec["spec"]["isVisible"] = False
    model.json = hidden_spec
    test_db.commit()
    hidden = test_client.put(
        "/api/admin/system-config/knowledge-rerank",
        json={
            "enabled": True,
            "default_model": {
                "id": model.id,
                "name": model.name,
                "namespace": model.namespace,
            },
            "approved_models": [
                {"id": model.id, "name": model.name, "namespace": model.namespace}
            ],
        },
        headers={"Authorization": f"Bearer {test_admin_token}"},
    )
    assert hidden.status_code == 422


def test_effective_target_team_policy_and_spoofed_identity(
    test_db: Session, test_user: User
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    sender = User(
        user_name="sender",
        password_hash="unused",
        email="sender@example.com",
        is_active=True,
    )
    test_db.add(sender)
    test_db.commit()
    test_db.refresh(sender)
    team = Kind(
        user_id=test_user.id,
        kind="Team",
        name="team-a",
        namespace="default",
        json={
            "metadata": {"name": "team-a", "namespace": "default"},
            "spec": {
                "members": [],
                "collaborationModel": "solo",
                "knowledgeRerank": {"mode": "inherit"},
            },
        },
        is_active=True,
    )
    test_db.add(team)
    test_db.commit()
    test_db.refresh(team)
    task = TaskResource(
        user_id=test_user.id,
        kind="Task",
        name="task-a",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Task",
            "metadata": {"name": "task-a", "namespace": "default"},
            "spec": {
                "title": "task",
                "prompt": "q",
                "teamRef": {
                    "name": team.name,
                    "namespace": team.namespace,
                    "user_id": team.user_id,
                },
                "workspaceRef": {"name": "ws", "namespace": "default"},
            },
        },
        is_active=TaskResource.STATE_ACTIVE,
    )
    test_db.add(task)
    test_db.commit()
    test_db.refresh(task)
    test_db.add_all(
        [
            ResourceMember.create(
                resource_type="Team",
                resource_id=team.id,
                entity_type="user",
                entity_id=str(sender.id),
                role="Reporter",
                status=MemberStatus.APPROVED.value,
                invited_by_user_id=test_user.id,
            ),
            ResourceMember.create(
                resource_type="Task",
                resource_id=task.id,
                entity_type="user",
                entity_id=str(sender.id),
                role="Reporter",
                status=MemberStatus.APPROVED.value,
                invited_by_user_id=test_user.id,
            ),
        ]
    )
    test_db.commit()
    user_subtask = Subtask(
        user_id=test_user.id,
        task_id=task.id,
        team_id=team.id,
        title="user",
        bot_ids=[],
        role=SubtaskRole.USER,
        prompt="q",
        message_id=1,
        parent_id=0,
        status=SubtaskStatus.COMPLETED,
        sender_user_id=sender.id,
    )
    test_db.add(user_subtask)
    test_db.commit()
    test_db.refresh(user_subtask)

    resolved = rerank_policy.effective_rerank_target(
        test_db,
        user_id=sender.id,
        task_id=task.id,
        subtask_id=user_subtask.id,
    )
    assert resolved is not None and resolved.model_id == model.id
    with pytest.raises(rerank.RerankAccessDenied):
        rerank_policy.effective_rerank_target(
            test_db,
            user_id=test_user.id,
            task_id=task.id,
            subtask_id=user_subtask.id,
        )

    team.json = {
        **team.json,
        "spec": {**team.json["spec"], "knowledgeRerank": {"mode": "disabled"}},
    }
    test_db.commit()
    assert (
        rerank_policy.effective_rerank_target(
            test_db,
            user_id=sender.id,
            task_id=task.id,
            subtask_id=user_subtask.id,
        )
        is None
    )

    override_model = _model_kind(test_db, "rerank-b")
    _enable_policy(test_db, model, approved=[model, override_model])
    team.json = {
        **team.json,
        "spec": {
            **team.json["spec"],
            "knowledgeRerank": {
                "mode": "override",
                "modelRef": {"name": override_model.name, "namespace": "default"},
            },
        },
    }
    test_db.commit()
    override = rerank_policy.effective_rerank_target(
        test_db,
        user_id=sender.id,
        task_id=task.id,
        subtask_id=user_subtask.id,
    )
    assert override is not None and override.model_id == override_model.id

    team.json = {
        **team.json,
        "spec": {
            **team.json["spec"],
            "knowledgeRerank": {
                "mode": "override",
                "modelRef": {"name": "missing", "namespace": "default"},
            },
        },
    }
    test_db.commit()
    assert (
        rerank_policy.effective_rerank_target(
            test_db,
            user_id=sender.id,
            task_id=task.id,
            subtask_id=user_subtask.id,
        )
        is None
    )


def test_trigger_for_execution_requires_unique_user_message(test_db: Session) -> None:
    task = SimpleNamespace(id=901, user_id=7)
    execution = SimpleNamespace(
        task_id=task.id,
        role=SubtaskRole.ASSISTANT,
        user_id=task.user_id,
        parent_id=11,
        team_id=5,
    )
    trigger = Subtask(
        user_id=task.user_id,
        task_id=task.id,
        team_id=execution.team_id,
        title="user",
        bot_ids=[],
        role=SubtaskRole.USER,
        prompt="q",
        message_id=execution.parent_id,
        parent_id=0,
        status=SubtaskStatus.COMPLETED,
    )
    test_db.add(trigger)
    test_db.commit()
    assert (
        rerank_policy._trigger_for_execution(test_db, task=task, execution=execution)
        is trigger
    )
    test_db.add(
        Subtask(
            user_id=task.user_id,
            task_id=task.id,
            team_id=execution.team_id,
            title="duplicate",
            bot_ids=[],
            role=SubtaskRole.USER,
            prompt="q",
            message_id=execution.parent_id,
            parent_id=0,
            status=SubtaskStatus.COMPLETED,
        )
    )
    test_db.commit()
    assert (
        rerank_policy._trigger_for_execution(test_db, task=task, execution=execution)
        is None
    )


@pytest.mark.asyncio
async def test_try_rank_off_has_no_candidate_or_model_request(
    test_db: Session, test_user: User
) -> None:
    kb, docs = _setup_kb(test_db, test_user)
    gateway = FakeGateway({kb.id: [_record(kb.id, docs[0].id, "alpha")]})
    spec = _spec(kb, test_user.id)
    result = await ranking.try_rank(
        gateway,
        [spec],
        actor=test_user.id,
        session_factory=_session_factory(test_db),
    )
    assert result is None
    assert gateway.calls == []
    assert gateway.query_calls == []
    assert spec.query_deadline is None


def test_deployment_target_scope_defaults_untrusted_and_binds_origins(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", [])
    with pytest.raises(rerank.RerankTargetNotAllowed):
        rerank.build_rerank_endpoint(_model_spec(), resource_id=model.id)
    with pytest.raises(Exception) as error:
        rerank_policy.save_system_policy(
            test_db,
            KnowledgeRerankPolicyUpdate(
                enabled=True,
                default_model=RerankModelRefInput(
                    id=model.id, name=model.name, namespace=model.namespace
                ),
                approved_models=[
                    RerankModelRefInput(
                        id=model.id, name=model.name, namespace=model.namespace
                    )
                ],
            ),
            updated_by=1,
        )
    assert getattr(error.value, "status_code", None) == 422
    assert "target_not_allowed" in str(getattr(error.value, "detail", ""))

    monkeypatch.setattr(
        settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", ["http://rerank.local"]
    )
    endpoint = rerank.build_rerank_endpoint(_model_spec(), resource_id=model.id)
    assert endpoint.url == "http://rerank.local/v1/rerank"
    for base_url in (
        "https://rerank.local/v1",
        "http://rerank.local:8080/v1",
        "http://rerank.local.evil/v1",
        "http://evil.local/v1",
    ):
        spec = json.loads(json.dumps(_model_spec()))
        spec["modelConfig"]["env"]["base_url"] = base_url
        with pytest.raises(rerank.RerankTargetNotAllowed):
            rerank.build_rerank_endpoint(spec)


@pytest.mark.asyncio
async def test_runtime_rejects_target_removed_from_deployment_scope(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user)
    gateway = FakeGateway({kb.id: [_record(kb.id, docs[0].id, "alpha")]})
    spec = _spec(kb, test_user.id)
    monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", [])
    assert (
        await ranking.try_rank(
            gateway,
            [spec],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
        is None
    )
    assert gateway.calls == []
    assert spec.query_deadline is None


@pytest.mark.asyncio
async def test_model_eligibility_loss_after_model_falls_back_but_read_loss_denies(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = _model_kind(test_db)
    _enable_policy(test_db, model)
    kb, docs = _setup_kb(test_db, test_user, doc_names=("a", "b"))
    gateway = FakeGateway(
        {
            kb.id: [
                _record(kb.id, docs[0].id, "alpha"),
                _record(kb.id, docs[1].id, "beta", score=0.8),
            ]
        }
    )
    spec = _spec(kb, test_user.id)
    calls = 0

    async def disable_policy(endpoint, body, deadline):
        nonlocal calls
        calls += 1
        row = rerank_policy._load_policy_row(test_db)
        assert row is not None
        row.config_value = {**row.config_value, "enabled": False}
        test_db.commit()
        return _model_payload(2)

    monkeypatch.setattr(rerank, "_post_model", disable_policy)
    assert (
        await ranking.try_rank(
            gateway,
            [spec],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )
        is None
    )
    assert calls == 1
    assert spec.query_deadline is not None

    _enable_policy(test_db, model)
    docs[1].is_active = True
    test_db.commit()
    spec2 = _spec(kb, test_user.id)
    gateway2 = FakeGateway(
        {
            kb.id: [
                _record(kb.id, docs[0].id, "alpha"),
                _record(kb.id, docs[1].id, "beta", score=0.8),
            ]
        }
    )

    def revoke() -> None:
        docs[0].is_active = False
        test_db.commit()

    gateway2.on_cancel = revoke

    async def should_not_post(endpoint, body, deadline):
        raise AssertionError("model must not be called after document revocation")

    monkeypatch.setattr(rerank, "_post_model", should_not_post)
    with pytest.raises(rerank.RerankAccessDenied):
        await ranking.try_rank(
            gateway2,
            [spec2],
            actor=test_user.id,
            session_factory=_session_factory(test_db),
        )


def test_actor_embedding_checks_actual_resource_identity(
    test_db: Session, test_user: User
) -> None:
    _setup_kb(test_db, test_user)
    other = User(
        user_name="embed-actor",
        password_hash="unused",
        email="embed-actor@example.com",
        is_active=True,
    )
    test_db.add(other)
    test_db.commit()
    test_db.refresh(other)
    entry = RemoteAuthorizedRetrievalResources(
        knowledge_base_id=1,
        index_owner_user_id=test_user.id,
        operation="query",
        retriever=RemoteRetrievalResourceRef(
            kind="Retriever", name="retriever-a", namespace="default"
        ),
        embedding_model=RemoteRetrievalResourceRef(
            kind="Model", name="embed-a", namespace="default"
        ),
    )
    assert rerank_access._actor_can_use_actual_embedding(
        test_db, test_user, test_user.id, entry, {}
    )
    test_db.add(embedding_model_kind(other.id, "embed-a"))
    test_db.commit()
    assert not rerank_access._actor_can_use_actual_embedding(
        test_db, other, test_user.id, entry, {}
    )
