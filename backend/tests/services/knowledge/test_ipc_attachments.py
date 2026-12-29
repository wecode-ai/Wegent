# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy.orm import Session

from app.ipc import attachments


def test_attachment_read_checks_identity_and_handles_missing(monkeypatch):
    monkeypatch.setenv("WEGENT_IPC_SOCKET", "/private.sock")
    db = Session()
    post = Mock(return_value=b"")
    monkeypatch.setattr(attachments, "post", post)
    row = SimpleNamespace(context_type="attachment", id=4, user_id=8, storage_key="key")
    assert attachments.read_attachment(db, row) == b""
    post.assert_called_once_with(
        "/private.sock",
        "/uds/attachments/content",
        {"context_id": 4, "owner_id": 8, "storage_key": "key"},
    )
    request = httpx.Request("POST", "http://localhost")
    for status in (404, 500):
        post.side_effect = httpx.HTTPStatusError(
            "failed", request=request, response=httpx.Response(status)
        )
        if status == 404:
            assert attachments.read_attachment(db, row) is None
        else:
            with pytest.raises(httpx.HTTPStatusError):
                attachments.read_attachment(db, row)
    assert post.call_count == 3


def test_only_uncommitted_attachment_is_read_in_its_transaction(test_db, monkeypatch):
    from app.models.subtask_context import SubtaskContext

    monkeypatch.delenv("WEGENT_IPC_SOCKET", raising=False)
    post = Mock(return_value=b"committed")
    monkeypatch.setattr(attachments, "post", post)
    row = SubtaskContext(
        user_id=17, name="document", context_type="attachment", binary_data=b"private"
    )
    test_db.add(row)
    test_db.flush()
    row.type_data = {
        "storage_key": f"attachments/test_1_17_{row.id}",
        "storage_backend": "mysql",
    }
    test_db.flush()
    assert attachments.read_attachment(test_db, row) == b"private"
    post.assert_not_called()
    test_db.commit()
    assert attachments.read_attachment(test_db, row) == b"committed"
    assert post.call_args.args[0] == "/run/wegent-ipc/backend.sock"
