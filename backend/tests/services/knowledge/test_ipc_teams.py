"""Private Team resolution uses the selected runner and preserves binding order."""

from unittest.mock import Mock

import pytest

from app.ipc.teams import resolve_teams


def test_distinct_teams_and_missing_bot(test_db, monkeypatch):
    read = Mock(
        return_value=b'[null,{"id":7,"name":"team","collaboration_model":"solo","members":{"writer":null}}]'
    )
    monkeypatch.setattr("app.ipc.teams.post", read)
    keys = [("org", "team"), ("default", "team"), ("org", "team")]
    teams = resolve_teams(test_db, 4, keys)
    assert teams[keys[0]] is None
    assert teams[keys[1]].members == {"writer": None}
    assert read.call_args.args[1:] == (
        "/uds/teams/resolve",
        {
            "user_id": 4,
            "teams": [
                {"namespace": "org", "name": "team"},
                {"namespace": "default", "name": "team"},
            ],
        },
    )
    read.assert_called_once()


def test_no_local_team_after_transport_failure(test_db, monkeypatch):
    monkeypatch.setattr("app.ipc.teams.post", Mock(side_effect=ConnectionError))
    with pytest.raises(ConnectionError):
        resolve_teams(test_db, 4, [("default", "team")])
