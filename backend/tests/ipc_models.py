# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""In-process replies for knowledge tests that use the SQLite test database."""

import json


def install_storage(monkeypatch, read):
    from app.ipc import attachments
    from shared.utils.crypto import decrypt_attachment

    def read_committed(context):
        data = read(context)
        if data and (context.type_data or {}).get("is_encrypted"):
            return decrypt_attachment(data)
        return data

    monkeypatch.setattr(attachments, "_read_committed", read_committed)


def install(monkeypatch):
    from app.ipc import models

    def post(path, endpoint, payload):
        if endpoint == "/uds/models/list":
            return b"[]"
        assert endpoint == "/uds/models/config"
        env = payload["model_spec"].get("modelConfig", {}).get("env")
        if not env:
            raise ValueError("Missing model env")
        return json.dumps({"api_key": "", **env}).encode()

    install_storage(monkeypatch, lambda context: context.binary_data)
    monkeypatch.setattr(models, "post", post)
