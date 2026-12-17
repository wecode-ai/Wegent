# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for Backend internal service token configuration."""

from pathlib import Path

from chat_shell.core.config import Settings


def test_remote_storage_token_is_used_for_backend_internal_calls() -> None:
    settings = Settings(
        _env_file=None,
        REMOTE_STORAGE_TOKEN="remote-token",
        INTERNAL_SERVICE_TOKEN="internal-token",
    )

    assert settings.backend_internal_token == "remote-token"


def test_internal_service_token_is_remote_storage_fallback() -> None:
    settings = Settings(
        _env_file=None,
        REMOTE_STORAGE_TOKEN="",
        INTERNAL_SERVICE_TOKEN="internal-token",
    )

    assert settings.backend_internal_token == "internal-token"


def test_unprefixed_internal_service_token_env_is_read(monkeypatch) -> None:
    # Package mode: chat_shell runs inside Backend, which only exports the
    # unprefixed variable.
    monkeypatch.delenv("CHAT_SHELL_INTERNAL_SERVICE_TOKEN", raising=False)
    monkeypatch.delenv("CHAT_SHELL_REMOTE_STORAGE_TOKEN", raising=False)
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", "backend-token")

    settings = Settings(_env_file=None)

    assert settings.backend_internal_token == "backend-token"


def test_prefixed_internal_service_token_env_wins(monkeypatch) -> None:
    monkeypatch.delenv("CHAT_SHELL_REMOTE_STORAGE_TOKEN", raising=False)
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", "backend-token")
    monkeypatch.setenv("CHAT_SHELL_INTERNAL_SERVICE_TOKEN", "chat-shell-token")

    settings = Settings(_env_file=None)

    assert settings.INTERNAL_SERVICE_TOKEN == "chat-shell-token"


def test_dotenv_path_is_independent_of_working_directory() -> None:
    assert Path(Settings.model_config["env_file"]).is_absolute()
