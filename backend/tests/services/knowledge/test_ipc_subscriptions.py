# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.ipc import subscriptions
from app.services.knowledge.code_wiki.scheduled_update import next_wiki_slot
from app.tasks import subscription_tasks as jobs


@pytest.mark.parametrize("execution_id", [None, 91])
def test_dispatch_only_after_winning_slot(monkeypatch, execution_id):
    plan = SimpleNamespace(
        id=7, json={"_internal": {"next_execution_time": "2026-01-01T00:00:00"}}
    )
    claim = Mock(return_value=execution_id)
    send = Mock()
    monkeypatch.setattr(subscriptions, "claim", claim)
    monkeypatch.setattr(jobs, "_send_wiki_execution", send)
    db = Mock()
    assert jobs._claim_and_dispatch_wiki(db, plan, use_sync=False) is (
        execution_id is not None
    )
    assert claim.call_args.args[:3] == (db, 7, "2026-01-01T00:00:00")
    if execution_id is None:
        send.assert_not_called()
    else:
        send.assert_called_once_with(7, execution_id, False)


def test_invalid_interval_cannot_claim_slot():
    with pytest.raises(ValueError, match="interval"):
        next_wiki_slot({"schedule": {"interval_days": 0}})
