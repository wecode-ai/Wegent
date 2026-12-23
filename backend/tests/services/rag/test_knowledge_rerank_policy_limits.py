# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Policy query batching, capacity, and atomic conditional write contracts."""

from __future__ import annotations

import pytest
from fastapi import HTTPException
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.user import User
from app.schemas.knowledge_rerank import (
    KnowledgeRerankPolicyUpdate,
    RerankModelRefInput,
)
from app.services.rag import rerank_policy
from tests.services.rag.knowledge_rerank_helpers import _model_kind


@pytest.fixture(autouse=True)
def allow_target(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", ["http://rerank.local"]
    )


def _ref(kind) -> RerankModelRefInput:
    return RerankModelRefInput(id=kind.id, name=kind.name, namespace=kind.namespace)


def _update(models, *, enabled: bool = True, expected_version=None):
    return KnowledgeRerankPolicyUpdate(
        enabled=enabled,
        default_model=_ref(models[0]),
        approved_models=[_ref(model) for model in models],
        expected_version=expected_version,
    )


def test_policy_save_batches_model_lookup_and_conditional_write(
    test_db: Session,
) -> None:
    models = [_model_kind(test_db, f"rerank-{index}") for index in range(3)]
    statements: list[str] = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    engine = test_db.get_bind().engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        response = rerank_policy.save_system_policy(
            test_db, _update(models), updated_by=1
        )
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert response.version == 1
    assert len(response.approved_models) == 3
    kind_selects = [sql for sql in statements if "FROM kinds" in sql]
    # One batched approved-model lookup and one public-model catalog read.
    assert len(kind_selects) == 2
    assert "IN (" in kind_selects[0]

    original_load = rerank_policy.load_stored_policy
    monkeypatch = pytest.MonkeyPatch()

    def stale_load(db):
        _version, policy, row = original_load(db)
        return 0, policy, row

    monkeypatch.setattr(rerank_policy, "load_stored_policy", stale_load)
    try:
        with pytest.raises(HTTPException) as error:
            rerank_policy.save_system_policy(
                test_db, _update(models[:1], enabled=False), updated_by=1
            )
        assert error.value.status_code == 409
    finally:
        monkeypatch.undo()
    version, stored, _row = rerank_policy.load_stored_policy(test_db)
    assert version == 1
    assert stored.enabled is True
    assert len(stored.approved_models) == 3


def test_policy_save_rejects_oversized_config_without_writing(
    test_db: Session,
) -> None:
    initial = [_model_kind(test_db, "rerank-base")]
    rerank_policy.save_system_policy(test_db, _update(initial), updated_by=1)
    many = [_model_kind(test_db, f"rerank-size-{index}") for index in range(35)]
    with pytest.raises(HTTPException) as error:
        rerank_policy.save_system_policy(
            test_db, _update(many, expected_version=1), updated_by=1
        )
    assert error.value.status_code == 422
    assert "maximum size" in str(error.value.detail)
    version, stored, _row = rerank_policy.load_stored_policy(test_db)
    assert version == 1
    assert [record.id for record in stored.approved_models] == [initial[0].id]


def test_team_rerank_options_filter_public_model_user_allowlist(
    test_db: Session,
) -> None:
    model = _model_kind(test_db, "rerank-private", namespace="private-rerank")
    model.json = {
        **model.json,
        "spec": {
            **model.json["spec"],
            "allowedUsersEnabled": True,
            "allowedUsers": ["alice"],
        },
    }
    test_db.commit()
    other = _model_kind(test_db, "rerank-visible")
    rerank_policy.save_system_policy(test_db, _update([model, other]), updated_by=1)
    alice = User(
        user_name="alice",
        password_hash="unused",
        email="alice@example.com",
        is_active=True,
    )
    bob = User(
        user_name="bob",
        password_hash="unused",
        email="bob@example.com",
        is_active=True,
    )
    test_db.add_all([alice, bob])
    test_db.commit()
    test_db.refresh(alice)
    test_db.refresh(bob)
    alice_options = rerank_policy.get_team_rerank_options(test_db, alice)
    assert [item.id for item in alice_options.models] == [model.id, other.id]
    assert alice_options.default_model is not None
    assert alice_options.default_model.model_dump() == {
        "id": model.id,
        "name": model.name,
        "namespace": model.namespace,
        "display_name": "Rerank rerank-private",
    }
    assert alice_options.default_model_valid is True

    bob_options = rerank_policy.get_team_rerank_options(test_db, bob)
    assert bob_options.default_model is None
    assert bob_options.default_model_valid is False
    assert [item.id for item in bob_options.models] == [other.id]
    assert bob_options.model_dump(mode="json") == {
        "system_enabled": True,
        "default_model": None,
        "default_model_valid": False,
        "models": [
            {
                "id": other.id,
                "name": other.name,
                "namespace": other.namespace,
                "display_name": "Rerank rerank-visible",
            }
        ],
    }
    hidden_values = (
        f'"id":{model.id},',
        model.name,
        model.namespace,
        "Rerank rerank-private",
    )
    for value in hidden_values:
        assert value not in bob_options.model_dump_json()

    model.json = {
        **model.json,
        "spec": {**model.json["spec"], "isVisible": False},
    }
    test_db.commit()
    hidden_options = rerank_policy.get_team_rerank_options(test_db, alice)
    assert hidden_options.default_model is None
    assert hidden_options.default_model_valid is False
    assert [item.id for item in hidden_options.models] == [other.id]
    for value in hidden_values:
        assert value not in hidden_options.model_dump_json()


def test_read_verification_sql_cost_is_constant_for_one_three_eight_libraries(
    test_db: Session, test_user: User
) -> None:
    from app.services.rag import rerank_access
    from tests.services.rag.knowledge_rerank_helpers import _setup_kb, _spec

    counts: list[int] = []
    engine = test_db.get_bind().engine
    for count in (1, 3, 8):
        kbs = [
            _setup_kb(
                test_db,
                test_user,
                name=f"sql-kb-{count}-{index}",
                doc_names=("doc",),
            )[0]
            for index in range(count)
        ]
        specs = []
        for kb in kbs:
            spec = _spec(kb, test_user.id)
            spec.authorized_resources = []
            specs.append(spec)
        statements: list[str] = []

        def capture(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)

        event.listen(engine, "before_cursor_execute", capture)
        try:
            rerank_access.verify_rerank_read_access(
                test_db, user_id=test_user.id, specs=specs
            )
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        counts.append(len(statements))
    assert counts[0] == counts[1] == counts[2]
    assert counts[-1] <= 16
