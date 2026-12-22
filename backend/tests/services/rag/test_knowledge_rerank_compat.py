# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared Python/Rust compatibility vectors and environment setting decoding."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.core.config import Settings, settings
from app.services.rag import rerank, rerank_policy

VECTORS = json.loads(
    (
        Path(__file__).resolve().parents[4]
        / "shared"
        / "knowledge_module"
        / "rerank_compat_vectors.json"
    ).read_text(encoding="utf-8")
)


def test_rerank_allowed_targets_decode_real_environment_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def load(value: str | None) -> list[str]:
        if value is None:
            monkeypatch.delenv("KNOWLEDGE_RERANK_ALLOWED_TARGETS", raising=False)
        else:
            monkeypatch.setenv("KNOWLEDGE_RERANK_ALLOWED_TARGETS", value)
        return Settings(_env_file=None).KNOWLEDGE_RERANK_ALLOWED_TARGETS

    assert load(None) == []
    assert load("") == []
    assert load("   ") == []
    assert load("http://rerank.local") == ["http://rerank.local"]
    assert load("http://rerank.local, https://rerank.local") == [
        "http://rerank.local",
        "https://rerank.local",
    ]
    assert load('["http://rerank.local","https://rerank.local"]') == [
        "http://rerank.local",
        "https://rerank.local",
    ]
    for invalid in (
        "[broken",
        '{"origin":"http://rerank.local"}',
        '["http://rerank.local", 1]',
        '[""]',
        "null",
    ):
        with pytest.raises(ValidationError):
            load(invalid)


def test_shared_fingerprint_vectors_match_python() -> None:
    for entry in VECTORS["fingerprints"]:
        model = entry["model"]
        updated_at = model["updated_at"]
        kind = SimpleNamespace(
            id=model["id"],
            kind=model["kind"],
            name=model["name"],
            namespace=model["namespace"],
            user_id=model["user_id"],
            updated_at=(
                datetime.fromisoformat(updated_at) if updated_at is not None else None
            ),
            json=model["json"],
        )
        assert rerank_policy.model_fingerprint(kind) == entry["expected"], entry["name"]


def test_shared_origin_vectors_match_python(monkeypatch: pytest.MonkeyPatch) -> None:
    for entry in VECTORS["origins"]:
        monkeypatch.setattr(
            settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", [entry["entry"]]
        )
        assert rerank.allowed_rerank_origins() == {tuple(entry["origin"])}
        spec = {
            "modelType": "rerank",
            "modelConfig": {
                "env": {"model_id": "m", "base_url": f"{entry['entry'].rstrip('/')}/v1"}
            },
        }
        endpoint = rerank.build_rerank_endpoint(
            spec, resource_id=7, fingerprint="vector"
        )
        assert endpoint.url.startswith(entry["entry"].rstrip("/") + "/v1")
    for invalid in VECTORS["invalid_origin_entries"]:
        monkeypatch.setattr(settings, "KNOWLEDGE_RERANK_ALLOWED_TARGETS", [invalid])
        assert rerank.allowed_rerank_origins() == set()
        with pytest.raises(rerank.RerankTargetNotAllowed):
            rerank.build_rerank_endpoint(
                {
                    "modelType": "rerank",
                    "modelConfig": {
                        "env": {"model_id": "m", "base_url": "http://rerank.local/v1"}
                    },
                },
                resource_id=7,
                fingerprint="vector",
            )


def test_shared_capacity_and_version_vectors_match_policy_contract() -> None:
    capacity = VECTORS["capacity"]
    assert capacity["accepted_length"] == capacity["max_chars"]
    accepted = "x" * capacity["accepted_length"]
    rejected = "x" * capacity["rejected_length"]
    assert rerank_policy._policy_fits_capacity(accepted)
    assert not rerank_policy._policy_fits_capacity(rejected)
    for check in VECTORS["version_checks"]:
        assert (
            rerank_policy._version_conflict(check["expected"], check["version"])
            is check["conflict"]
        )
