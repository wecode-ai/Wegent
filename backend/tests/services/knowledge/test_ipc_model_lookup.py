"""Model selection is authoritative, scoped and independent of local names."""

import json
from unittest.mock import Mock

import pytest

from app.ipc.model_lookup import scoped_model
from app.models.kind import Kind
from app.services.knowledge.retrieval_resource_resolver import (
    resolve_embedding_model_resource,
)


def test_model_materialization_rechecks_identity(test_db, test_user, monkeypatch):
    model = Kind(
        kind="Model",
        user_id=test_user.id,
        name="my-model",
        namespace="default",
        is_active=True,
        json={"spec": {}},
    )
    test_db.add(model)
    test_db.commit()
    identity = {
        "name": model.name,
        "namespace": model.namespace,
        "user_id": model.user_id,
        "id": model.id,
    }
    read = Mock(
        side_effect=[
            json.dumps({"identities": [row], "category": None}).encode()
            for row in (identity, {**identity, "user_id": 0})
        ]
    )
    monkeypatch.setattr("app.ipc.model_lookup.post", read)
    args = dict(
        name=model.name, namespace="default", model_type="user", user_id=test_user.id
    )
    assert scoped_model(test_db, **args) is model
    assert scoped_model(test_db, **args) is None
    assert scoped_model(test_db, **{**args, "model_type": "group"}) is None
    assert read.call_count == 2
    assert read.call_args.args[2] == {
        "scope": "owned",
        "user_id": test_user.id,
        "refs": [{"name": "my-model", "namespace": "default"}],
    }


def test_embedding_uses_authorized_category_and_does_not_retry(test_db, monkeypatch):
    read = Mock(
        side_effect=[
            b'{"identities":[],"name":"Model","category":"embedding"}',
            ConnectionError(),
        ]
    )
    monkeypatch.setattr("app.ipc.model_lookup.post", read)
    resolved = resolve_embedding_model_resource(test_db, user_id=7, name="model")
    assert (resolved.name, resolved.namespace, resolved.category) == (
        "Model",
        "default",
        "embedding",
    )
    with pytest.raises(ConnectionError):
        resolve_embedding_model_resource(test_db, user_id=7, name="model")
