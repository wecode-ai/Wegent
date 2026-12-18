# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for ConfigResolver builder methods."""

from unittest.mock import MagicMock, patch

import pytest

from knowledge_runtime.services.config_resolver import (
    ConfigResolutionError,
    ConfigResolver,
)
from shared.models import (
    RuntimeRetrieverConfig,
)

from .conftest import _make_model_kind, _make_retriever_kind


class TestBuildResolvedRetrieverConfig:
    """Tests for ConfigResolver._build_resolved_retriever_config."""

    def test_success(self, resolver: ConfigResolver, mock_db: MagicMock) -> None:
        """Test building resolved retriever config with decrypted credentials."""
        storage_config = {
            "type": "qdrant",
            "url": "http://localhost:6333",
            "username": "admin",
            "password": "enc_password",
            "apiKey": "enc_api_key",
            "indexStrategy": {"mode": "per_dataset"},
            "ext": {"timeout": 30},
        }
        retriever = _make_retriever_kind(storage_config=storage_config)

        with (
            patch.object(resolver, "_get_retriever_kind", return_value=retriever),
            patch.object(
                resolver,
                "_decrypt_optional_value",
                side_effect=lambda v: (
                    f"decrypted_{v}" if v and v.startswith("enc_") else v
                ),
            ),
        ):
            result = resolver._build_resolved_retriever_config(
                db=mock_db,
                user_id=42,
                name="test-retriever",
                namespace="default",
            )

        assert isinstance(result, RuntimeRetrieverConfig)
        assert result.name == "test-retriever"
        assert result.namespace == "default"
        assert result.storage_config["type"] == "qdrant"
        assert result.storage_config["url"] == "http://localhost:6333"
        assert result.storage_config["password"] == "decrypted_enc_password"
        assert result.storage_config["apiKey"] == "decrypted_enc_api_key"
        assert result.storage_config["indexStrategy"] == {"mode": "per_dataset"}
        assert result.storage_config["ext"] == {"timeout": 30}

    def test_default_index_strategy(
        self, resolver: ConfigResolver, mock_db: MagicMock
    ) -> None:
        """Test that missing indexStrategy defaults to per_dataset."""
        storage_config = {
            "type": "qdrant",
            "url": "http://localhost:6333",
        }
        retriever = _make_retriever_kind(storage_config=storage_config)

        with (
            patch.object(resolver, "_get_retriever_kind", return_value=retriever),
            patch.object(resolver, "_decrypt_optional_value", side_effect=lambda v: v),
        ):
            result = resolver._build_resolved_retriever_config(
                db=mock_db,
                user_id=42,
                name="test-retriever",
                namespace="default",
            )

        assert result.storage_config["indexStrategy"] == {"mode": "per_dataset"}
        assert result.storage_config["ext"] == {}

    def test_retriever_not_found(
        self, resolver: ConfigResolver, mock_db: MagicMock
    ) -> None:
        """Test that missing retriever raises ConfigResolutionError."""
        with patch.object(resolver, "_get_retriever_kind", return_value=None):
            with pytest.raises(ConfigResolutionError) as exc_info:
                resolver._build_resolved_retriever_config(
                    db=mock_db,
                    user_id=42,
                    name="missing-retriever",
                    namespace="default",
                )

            assert exc_info.value.code == "config_not_found"
            assert "missing-retriever" in str(exc_info.value)


def _embedding_model_kind(embedding_config: dict) -> MagicMock:
    """Build a Model Kind that declares an embedding configuration."""
    return _make_model_kind(
        model_name="qwen-embedding",
        spec={
            "modelType": "embedding",
            "protocol": "openai",
            "modelConfig": {
                "env": {
                    "base_url": "https://gateway.example.com/v1",
                    "model_id": "qwen3-embedding",
                }
            },
            "embeddingConfig": embedding_config,
        },
    )


class TestBuildEmbeddingConfigFromKind:
    """Tests for ConfigResolver._build_embedding_config_from_kind."""

    @pytest.mark.parametrize(
        ("embedding_config", "expected"),
        [
            pytest.param({"dimensions": 4096}, True, id="absent"),
            pytest.param(
                {"dimensions": 4096, "send_dimensions": True}, True, id="true"
            ),
            pytest.param(
                {"dimensions": 4096, "send_dimensions": False}, False, id="false"
            ),
        ],
    )
    def test_resolves_send_dimensions(
        self,
        resolver: ConfigResolver,
        embedding_config: dict,
        expected: bool,
    ) -> None:
        """Only an explicit false disables sending the declared dimension."""
        result = resolver._build_embedding_config_from_kind(
            _embedding_model_kind(embedding_config),
            model_name="qwen-embedding",
            model_namespace="default",
            user_name=None,
        )

        assert result.resolved_config["send_dimensions"] is expected
        assert result.resolved_config["dimensions"] == 4096
