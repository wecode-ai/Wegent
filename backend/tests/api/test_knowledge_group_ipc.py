"""Group discovery keeps KB-specific policy when Rust supplies team roles."""

import json
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

from app.models.namespace import Namespace
from app.models.resource_member import ResourceMember


def test_memberships_keep_all_sources_in_execution_scope(test_db, monkeypatch):
    from app.ipc.group_roles import read_memberships
    from app.services.execution_permission_scope import execution_resource_scope
    from app.services.external_entity_resolver import (
        get_all_entity_types,
        read_only_entity_resolution,
    )

    entries = [
        ("org", "Owner", "user", "7"),
        ("org/team", "RestrictedAnalyst", "namespace", "8"),
    ]
    read = Mock(
        return_value=json.dumps(
            {"entries": entries, "entity_types": get_all_entity_types()}
        ).encode()
    )
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/api.sock")
    with execution_resource_scope(), read_only_entity_resolution():
        assert read_memberships(test_db, 7, None) == entries
    read.assert_called_once_with(
        "/private/api.sock",
        "/uds/groups/memberships",
        {
            "scope": {"user_id": 7, "execution": True, "read_only": True},
            "group_names": None,
        },
    )


def test_binding_denial_and_unavailable_provider(test_db, monkeypatch):
    from app.ipc.group_roles import match_bindings

    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/api.sock")
    read = Mock(side_effect=[b'{"matched":[]}', b'{"matched":null}'])
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    assert match_bindings(test_db, 7, "department", ["1"]) == []
    with pytest.raises(ValidationError):
        match_bindings(test_db, 7, "department", ["1"])


def test_memberships_use_committed_snapshot_during_writes(test_db, monkeypatch):
    from app.ipc.group_roles import read_memberships
    from app.services.external_entity_resolver import get_all_entity_types

    read = Mock(
        return_value=json.dumps(
            {"entity_types": get_all_entity_types(), "entries": []}
        ).encode()
    )
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    group = Namespace(name="private", owner_user_id=1, is_active=True)
    test_db.add(group)
    transaction = test_db.get_transaction()
    assert read_memberships(test_db, 7, None) == []
    assert group in test_db.new
    test_db.flush()
    test_db.add(
        ResourceMember(
            resource_type="Namespace",
            resource_id=group.id,
            entity_type="user",
            entity_id="7",
            role="Owner",
            status="approved",
        )
    )
    test_db.flush()
    assert read_memberships(test_db, 7, None) == []
    assert read.call_count == 2
    assert test_db.get_transaction() is transaction
    test_db.rollback()


def test_missing_group_resolver_fails_closed(test_db, monkeypatch):
    from app.services.knowledge.group_permissions import is_restricted_analyst

    parent = Namespace(name="team", owner_user_id=1, is_active=True)
    test_db.add(parent)
    test_db.flush()
    test_db.add(
        ResourceMember(
            resource_type="Namespace",
            resource_id=parent.id,
            entity_type="user",
            entity_id="7",
            role="RestrictedAnalyst",
            status="approved",
        )
    )
    test_db.commit()
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/api.sock")
    read = Mock(return_value=b'{"entity_types":["other"],"entries":[]}')
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    with pytest.raises(RuntimeError, match="provider mismatch"):
        is_restricted_analyst(test_db, 7, "team/sub")
    assert read.call_args.args[2]["group_names"] == ["team", "team/sub"]


def test_bulk_update_does_not_mask_socket_errors(test_db, monkeypatch):
    from app.ipc.group_roles import read_memberships

    test_db.query(Namespace).filter(Namespace.id == 7).update({"is_active": False})
    transaction = test_db.get_transaction()
    monkeypatch.setattr("app.ipc.group_roles.post", Mock(side_effect=ConnectionError))
    with pytest.raises(ConnectionError):
        read_memberships(test_db, 7, None)
    assert test_db.get_transaction() is transaction


def test_socket_failure_does_not_retry_local_permissions(test_db, monkeypatch):
    from app.services.knowledge.group_permissions import is_restricted_analyst

    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/api.sock")
    monkeypatch.setattr("app.ipc.group_roles.post", Mock(side_effect=ConnectionError))
    with pytest.raises(ConnectionError):
        is_restricted_analyst(test_db, 7, "team")


def test_retriever_requires_membership_service_by_default(test_db, monkeypatch):
    from app.services.knowledge.retrieval_resource_resolver import (
        resolve_retriever_resource,
    )

    monkeypatch.delenv("WEGENT_IPC_SOCKET", raising=False)
    read = Mock(side_effect=ConnectionError)
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    with pytest.raises(ConnectionError):
        resolve_retriever_resource(test_db, user_id=7, name="docs", namespace="team")
    assert read.call_args.args[0] == "/run/wegent-ipc/backend.sock"


def test_scalar_denial_and_grant_share_one_snapshot(test_db, monkeypatch):
    from app.services.external_entity_resolver import (
        entity_resolution_scope,
        get_all_entity_types,
    )
    from app.services.knowledge.group_permissions import (
        check_group_permission,
        is_restricted_analyst,
    )

    read = Mock(
        return_value=json.dumps(
            {
                "entries": [
                    ("team", "Owner", "user", "7"),
                    ("team/sub", "RestrictedAnalyst", "namespace", "8"),
                ],
                "entity_types": get_all_entity_types(),
            }
        ).encode()
    )
    monkeypatch.setattr("app.ipc.group_roles.post", read)
    with entity_resolution_scope(test_db):
        assert is_restricted_analyst(test_db, 7, "team/sub")
        assert check_group_permission(test_db, 7, "team/sub", "Reporter")
    read.assert_called_once()
