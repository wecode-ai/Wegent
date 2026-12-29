# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Inject a DingTalk Stream event into the frozen handler inside Legacy."""

import asyncio
import json
import sys

from dingtalk_stream import AckMessage, CallbackMessage

from app.services.channels.dingtalk.handler import WegentChatbotHandler
from app.services.channels.messager_config import get_channel_user_mapping_config


def main(channel_id: int, payload: dict) -> None:
    callback = CallbackMessage()
    callback.headers.extensions = {}
    callback.data = payload
    handler = WegentChatbotHandler(
        use_ai_card=False,
        get_user_mapping_config=lambda: get_channel_user_mapping_config(channel_id),
        channel_id=channel_id,
    )
    status, message = asyncio.run(handler.process(callback))
    if status != AckMessage.STATUS_OK:
        raise RuntimeError(f"DingTalk Stream binding failed ({status}): {message}")


if __name__ == "__main__":
    main(int(sys.argv[1]), json.loads(sys.argv[2]))
