"""MCP configuration checks never send user preferences over UDS."""

from unittest.mock import Mock, call

import pytest

from app.services.dingtalk_doc_service import DingTalkDocService


def test_personal_configuration_flags(test_db, test_user, monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private/api.sock")
    read = Mock(
        side_effect=[
            b'{"configured":{"table":false,"ai_table":true}}',
        ]
    )
    monkeypatch.setattr("app.ipc.mcp.post", read)
    result = DingTalkDocService.get_spreadsheet_sync_status(test_user, test_db)
    assert result["ai_table_configured"] is True
    assert result["table_configured"] is False
    assert read.call_args_list == [
        call(
            "/private/api.sock",
            "/uds/mcp/configured",
            {
                "user_id": test_user.id,
                "provider_id": "dingtalk",
                "service_ids": ["table", "ai_table"],
            },
        ),
    ]


def test_mcp_default_socket_fails_without_local_lookup(test_db, test_user, monkeypatch):
    monkeypatch.delenv("WEGENT_IPC_SOCKET", raising=False)
    read = Mock(side_effect=ConnectionError)
    monkeypatch.setattr("app.ipc.mcp.post", read)
    with pytest.raises(ConnectionError):
        DingTalkDocService.is_configured(test_user, test_db)
    assert read.call_args.args[0] == "/run/wegent-ipc/backend.sock"


def test_mcp_flags_ignore_pending_preferences(test_db, test_user, monkeypatch):
    from app.ipc.mcp import configured_services

    user_id = test_user.id
    test_user.preferences = (
        '{"mcps":{"dingtalk":{"services":{"docs":{"enabled":true}}}}}'
    )
    read = Mock(return_value=b'{"configured":{"docs":false}}')
    monkeypatch.setattr("app.ipc.mcp.post", read)
    assert configured_services(test_db, user_id, "dingtalk", ["docs"]) == {
        "docs": False
    }
    assert test_user in test_db.dirty
    assert read.call_args.args[2] == {
        "user_id": user_id,
        "provider_id": "dingtalk",
        "service_ids": ["docs"],
    }
