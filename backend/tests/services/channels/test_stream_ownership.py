# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""The native gateway owns DingTalk even when its Stream switch is off."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services.channels.callback import ChannelType
from app.services.channels.manager import get_channel_manager


@pytest.mark.asyncio
async def test_python_starts_only_python_owned_channels(monkeypatch):
    manager = get_channel_manager()
    providers = manager.get_supported_channel_types()
    assert ChannelType.DINGTALK.value in providers
    for channel in (ChannelType.TELEGRAM, ChannelType.DISCORD, ChannelType.WEIBO):
        assert channel.value in providers

    db = MagicMock()
    db.query.return_value.filter.return_value.all.return_value = [
        SimpleNamespace(id=i, name=str(i), json={"spec": spec})
        for i, spec in enumerate(
            [
                {"channelType": "dingtalk"},
                {},
                {"channelType": "telegram", "isEnabled": False},
                {"channelType": "discord"},
            ]
        )
    ]
    start = AsyncMock(return_value=True)
    monkeypatch.setattr(manager, "start_channel", start)
    assert await manager.start_all_enabled(db) == 1
    start.assert_awaited_once()
    assert start.await_args.args[0].channel_type == "discord"


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [None, "true", "false"])
async def test_dingtalk_never_starts_in_python(monkeypatch, enabled):
    if enabled is None:
        monkeypatch.delenv("WEGENT_DINGTALK_STREAM_ENABLED", raising=False)
    else:
        monkeypatch.setenv("WEGENT_DINGTALK_STREAM_ENABLED", enabled)
    manager = get_channel_manager()
    channel = SimpleNamespace(id=71, name="chat", channel_type="dingtalk")
    factory = MagicMock()
    monkeypatch.setattr(manager, "_create_provider", factory)
    assert not await manager.start_channel(channel)
    assert not await manager.restart_channel(channel)
    factory.assert_not_called()
