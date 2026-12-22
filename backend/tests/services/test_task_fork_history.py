# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import json
from datetime import datetime

import pytest

from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.services.execution.agents.video import extensions as video_extensions
from app.services.task_fork_history import task_fork_history_resolver
from app.stores.tasks.history_window import HistoryTaskWindow


def _task(task_id: int, user_id: int, fork: dict | None = None) -> TaskResource:
    spec = {
        "title": f"task-{task_id}",
        "prompt": "prompt",
        "teamRef": {"name": "team", "namespace": "default"},
        "workspaceRef": {"name": f"workspace-{task_id}", "namespace": "default"},
    }
    if fork:
        spec["fork"] = fork
    return TaskResource(
        id=task_id,
        user_id=user_id,
        kind="Task",
        name=f"task-{task_id}",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Task",
            "metadata": {"name": f"task-{task_id}", "namespace": "default"},
            "spec": spec,
            "status": {"state": "Available", "status": "COMPLETED"},
        },
        is_active=TaskResource.STATE_ACTIVE,
        client_origin="wework",
    )


def _subtask(
    subtask_id: int,
    task_id: int,
    user_id: int,
    message_id: int,
    role: SubtaskRole,
) -> Subtask:
    return Subtask(
        id=subtask_id,
        task_id=task_id,
        user_id=user_id,
        team_id=1,
        title=f"message-{message_id}",
        role=role,
        prompt=f"prompt-{message_id}" if role == SubtaskRole.USER else None,
        result=(
            {"value": f"answer-{message_id}"} if role == SubtaskRole.ASSISTANT else None
        ),
        message_id=message_id,
        parent_id=max(message_id - 1, 0),
        status=SubtaskStatus.COMPLETED,
        progress=100,
        bot_ids=[1],
        created_at=datetime(2026, 1, 1),
        updated_at=datetime(2026, 1, 1),
    )


def test_resolve_for_plain_task_returns_local_history(monkeypatch):
    root = _task(1, 7)
    local = [_subtask(1, 1, 7, 1, SubtaskRole.USER)]

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: root if task_id == 1 else None,
    )
    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_by_task_ordered",
        lambda db, task_id, owner_user_id=None, recent_limit=None, **kwargs: (
            local if task_id == 1 else []
        ),
    )

    items = task_fork_history_resolver.resolve_for_task(
        db=None,
        task_id=1,
        user_id=7,
    )

    assert [item.subtask.id for item in items] == [1]
    assert items[0].inherited is False
    assert items[0].origin_task_id == 1


def test_resolve_for_task_passes_recent_limit_to_store(monkeypatch):
    root = _task(1, 7)
    local = [
        _subtask(1, 1, 7, 1, SubtaskRole.USER),
        _subtask(2, 1, 7, 2, SubtaskRole.ASSISTANT),
    ]
    calls = []

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: root if task_id == 1 else None,
    )

    def list_history_window(
        _db,
        *,
        tasks,
        limit,
        statuses=None,
        roles=None,
        after_message_id=None,
        summary_checkpoint_only=False,
    ):
        calls.append((tasks, limit, statuses, roles))
        return local[-limit:]

    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_history_window",
        list_history_window,
    )

    items = task_fork_history_resolver.resolve_for_task(
        db=None,
        task_id=1,
        user_id=7,
        limit=2,
    )

    assert calls == [([HistoryTaskWindow(1, 7)], 2, None, None)]
    assert [item.subtask.id for item in items] == [1, 2]


def test_resolve_for_fork_limits_parent_reads_after_cutoff(monkeypatch):
    root = _task(1, 7)
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 3, "rootTaskId": 1},
    )
    calls = []

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: {1: root, 2: fork}.get(task_id),
    )

    def list_history_window(
        _db,
        *,
        tasks,
        limit,
        **kwargs,
    ):
        calls.append((tasks, limit))
        return []

    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_history_window",
        list_history_window,
    )

    task_fork_history_resolver.resolve_for_task(
        db=None,
        task_id=2,
        user_id=7,
        limit=2,
    )

    assert calls == [([HistoryTaskWindow(1, 7, 4), HistoryTaskWindow(2, 7)], 2)]


@pytest.mark.parametrize("limit", [0, -1])
def test_nonpositive_shared_limit_preserves_unlimited_history(test_db, limit):
    test_db.add(_task(1, 7))
    test_db.add_all([_subtask(i, 1, 7, i, SubtaskRole.USER) for i in range(1, 61)])
    test_db.flush()
    items = task_fork_history_resolver.resolve_for_task(
        db=test_db, task_id=1, user_id=7, limit=limit
    )
    assert [item.subtask.id for item in items] == list(range(1, 61))


def test_bounded_fork_history_keeps_messages_before_parent_cutoff(test_db):
    root = _task(1, 7)
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 3, "rootTaskId": 1},
    )
    test_db.add_all(
        [root, fork]
        + [_subtask(i, 1, 7, i, SubtaskRole.USER) for i in range(1, 10)]
        + [_subtask(10, 2, 7, 4, SubtaskRole.USER)]
    )
    test_db.flush()

    items = task_fork_history_resolver.resolve_for_task(
        test_db, task_id=2, user_id=7, limit=3
    )

    assert [
        (item.origin_task_id, item.subtask.message_id, item.inherited) for item in items
    ] == [(1, 2, True), (1, 3, True), (2, 4, False)]


def test_bounded_history_keeps_messages_before_requested_message(test_db):
    test_db.add(_task(1, 7))
    test_db.add_all([_subtask(i, 1, 7, i, SubtaskRole.USER) for i in range(1, 10)])
    test_db.flush()

    items = task_fork_history_resolver.resolve_for_task(
        test_db, task_id=1, user_id=7, before_message_id=4, limit=2
    )

    assert [item.subtask.message_id for item in items] == [2, 3]


# def test_task_history_page_crosses_fork_and_equal_message_ids(
#     test_client, test_db, test_user, test_token, test_admin_token, monkeypatch
# ):
#     user_id = test_user.id
#     root = _task(1, user_id)
#     fork = _task(
#         2, user_id, fork={"sourceTaskId": 1, "afterMessageId": 2, "rootTaskId": 1}
#     )
#     rows = [
#         _subtask(1, 1, user_id, 1, SubtaskRole.USER),
#         _subtask(2, 1, user_id, 2, SubtaskRole.ASSISTANT),
#         _subtask(3, 1, user_id, 3, SubtaskRole.USER),
#         _subtask(4, 2, user_id, 3, SubtaskRole.USER),
#         _subtask(5, 2, user_id, 3, SubtaskRole.ASSISTANT),
#     ]
#     original_prompt = '[{"type":"text","text":"Preserve this JSON"}]'
#     rows[1].executor_deleted_at = True
#     rows[1].result = {
#         "blocks": [{"type": "video", "video_url": "https://media.example/expired"}]
#     }

#     class VideoUrlExtension:
#         def refresh_result_urls(self, *, task: dict, user_id: int) -> None:
#             assert user_id == test_user.id
#             for subtask in task["subtasks"]:
#                 for block in (subtask.get("result") or {}).get("blocks", []):
#                     if block["type"] == "video":
#                         block["video_url"] = "https://media.example/refreshed"

#     monkeypatch.setattr(video_extensions, "_extensions", [VideoUrlExtension()])
#     rows[0].prompt = json.dumps(
#         [
#             {"type": "text", "text": original_prompt},
#             {"type": "text", "text": "<system-reminder>Metadata</system-reminder>"},
#         ]
#     )
#     test_db.add_all([root, fork, *rows])
#     test_db.flush()

#     def get_page(before: Subtask, token: str):
#         return test_client.get(
#             "/api/subtasks",
#             headers={"Authorization": f"Bearer {token}"},
#             params={
#                 "task_id": fork.id,
#                 "limit": 2,
#                 "before_message_id": before.message_id,
#                 "before_created_at": before.created_at.isoformat(),
#                 "before_subtask_id": before.id,
#             },
#         )

#     first = get_page(rows[-1], test_token)
#     assert first.status_code == 200, first.text
#     assert [(row["id"], row["inherited"]) for row in first.json()["items"]] == [
#         (2, True),
#         (4, False),
#     ]
#     assert first.json()["has_more"] is True
#     assert (
#         first.json()["items"][0]["result"]["blocks"][0]["video_url"]
#         == "https://media.example/refreshed"
#     )
#     assert [row["executor_deleted_at"] for row in first.json()["items"]] == [
#         True,
#         False,
#     ]

#     last = get_page(rows[1], test_token)
#     assert last.status_code == 200, last.text
#     assert [row["id"] for row in last.json()["items"]] == [1]
#     assert last.json()["items"][0]["prompt"] == original_prompt
#     assert last.json()["has_more"] is False
#     assert get_page(rows[-1], test_admin_token).status_code == 404

#     for overrides in (
#         {"before_subtask_id": 2**63},
#         {"before_message_id": 2**63},
#         {"before_created_at": "0001-01-01T00:00:00+01:00"},
#     ):
#         params = {
#             "task_id": fork.id,
#             "before_message_id": 3,
#             "before_created_at": "2026-01-01T00:00:00",
#             "before_subtask_id": rows[-1].id,
#             **overrides,
#         }
#         assert (
#             test_client.get(
#                 "/api/subtasks",
#                 headers={"Authorization": f"Bearer {test_token}"},
#                 params=params,
#             ).status_code
#             == 422
#         )


def test_resolve_for_fork_with_zero_limit_preserves_inherited_history(test_db):
    root = _task(1, 7)
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 2, "rootTaskId": 1},
    )

    test_db.add_all(
        [root, fork] + [_subtask(i, 1, 7, i, SubtaskRole.USER) for i in range(1, 4)]
    )
    test_db.flush()
    items = task_fork_history_resolver.resolve_for_task(
        db=test_db,
        task_id=2,
        user_id=7,
        limit=0,
    )
    assert [item.subtask.id for item in items] == [1, 2]
    assert all(item.inherited for item in items)


@pytest.mark.parametrize("before_message_id", [None, 7])
def test_bounded_fork_memory_only_loads_eligible_window(
    test_db, monkeypatch, before_message_id
):
    from app.services.task_fork_history import subtask_store

    root = _task(1, 8)
    fork = _task(2, 7, fork={"sourceTaskId": 1, "afterMessageId": 8, "rootTaskId": 1})
    rows = [
        _subtask(i, 1, 8, i, SubtaskRole.USER if i % 2 else SubtaskRole.ASSISTANT)
        for i in range(1, 11)
    ]
    rows[7].status = SubtaskStatus.FAILED
    current = _subtask(11, 2, 7, 9, SubtaskRole.USER)
    current.status = SubtaskStatus.CANCELLED
    test_db.add_all([root, fork, *rows, current])
    test_db.flush()
    loaded_ids = []
    load_ordered = subtask_store._load_ordered

    def record_load(db, subtask_ids):
        loaded_ids.append(list(subtask_ids))
        return load_ordered(db, subtask_ids)

    monkeypatch.setattr(subtask_store, "_load_ordered", record_load)

    items = task_fork_history_resolver.resolve_for_task(
        test_db,
        task_id=2,
        user_id=7,
        before_message_id=before_message_id,
        limit=2,
        statuses=(SubtaskStatus.COMPLETED,),
        roles=(SubtaskRole.USER, SubtaskRole.ASSISTANT),
    )

    expected_ids = [5, 6] if before_message_id else [6, 7]
    assert [item.subtask.id for item in items] == expected_ids
    assert all(item.inherited for item in items)
    assert loaded_ids == [expected_ids]


@pytest.mark.parametrize(
    ("before_message_id", "expected_bounds"),
    [(None, [4, 8, None]), (6, [4, 6, 6]), (3, [3, 3, 3])],
)
def test_nested_fork_queries_keep_limit_and_strictest_message_bound(
    monkeypatch, before_message_id, expected_bounds
):
    tasks = {
        1: _task(1, 8),
        2: _task(2, 7, fork={"sourceTaskId": 1, "afterMessageId": 3, "rootTaskId": 1}),
        3: _task(3, 7, fork={"sourceTaskId": 2, "afterMessageId": 7, "rootTaskId": 1}),
    }
    calls = []
    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: tasks[task_id],
    )

    def list_history_window(db, **kwargs):
        calls.append(kwargs)
        return []

    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_history_window",
        list_history_window,
    )

    task_fork_history_resolver.resolve_for_task(
        None,
        task_id=3,
        user_id=7,
        limit=2,
        before_message_id=before_message_id,
        statuses=(SubtaskStatus.COMPLETED,),
        roles=(SubtaskRole.USER, SubtaskRole.ASSISTANT),
    )

    assert len(calls) == 1
    assert [task.task_id for task in calls[0]["tasks"]] == [1, 2, 3]
    assert [task.owner_user_id for task in calls[0]["tasks"]] == [8, 7, 7]
    assert [task.before_message_id for task in calls[0]["tasks"]] == expected_bounds
    assert all(call["limit"] == 2 for call in calls)
    assert all(call["statuses"] == (SubtaskStatus.COMPLETED,) for call in calls)
    assert all(
        call["roles"] == (SubtaskRole.USER, SubtaskRole.ASSISTANT) for call in calls
    )


@pytest.mark.parametrize("limit", [1, 20, 50])
def test_fork_window_loads_global_payload_limit_with_overlapping_keys(
    test_db, monkeypatch, limit
):
    from app.services.task_fork_history import subtask_store

    tasks = [
        _task(1, 8),
        _task(2, 7, fork={"sourceTaskId": 1, "afterMessageId": 29, "rootTaskId": 1}),
        _task(3, 7, fork={"sourceTaskId": 2, "afterMessageId": 29, "rootTaskId": 1}),
    ]
    rows = [
        _subtask(
            task.id * 100 + message, task.id, task.user_id, message, SubtaskRole.USER
        )
        for task in tasks
        for message in range(1, 31)
    ]
    test_db.add_all(tasks + rows)
    test_db.flush()
    loaded_ids = []
    load_ordered = subtask_store._load_ordered

    def capture(db, ids):
        loaded_ids.extend(ids)
        return load_ordered(db, ids)

    monkeypatch.setattr(subtask_store, "_load_ordered", capture)
    eligible = [row for row in rows if row.message_id < 30 and row.message_id > 3]
    ordered = sorted(eligible, key=lambda row: (row.message_id, row.created_at, row.id))
    expected = ordered[-limit:]
    items = task_fork_history_resolver.resolve_for_task(
        test_db,
        task_id=3,
        user_id=7,
        limit=limit,
        before_message_id=30,
        after_message_id=3,
    )
    assert [item.subtask.id for item in items] == [row.id for row in expected]
    assert loaded_ids == [row.id for row in expected]
    assert len(loaded_ids) == limit


def test_resolve_for_fork_uses_parent_cutoff(monkeypatch):
    root = _task(1, 7)
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 2, "rootTaskId": 1},
    )
    subtasks = {
        1: [
            _subtask(1, 1, 7, 1, SubtaskRole.USER),
            _subtask(2, 1, 7, 2, SubtaskRole.ASSISTANT),
            _subtask(3, 1, 7, 3, SubtaskRole.USER),
        ],
        2: [_subtask(4, 2, 7, 3, SubtaskRole.USER)],
    }

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: {1: root, 2: fork}.get(task_id),
    )
    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_by_task_ordered",
        lambda db, task_id, owner_user_id=None, recent_limit=None, **kwargs: subtasks[
            task_id
        ],
    )

    items = task_fork_history_resolver.resolve_for_task(
        db=None,
        task_id=2,
        user_id=7,
    )

    assert [
        (item.origin_task_id, item.subtask.message_id, item.inherited) for item in items
    ] == [
        (1, 1, True),
        (1, 2, True),
        (2, 3, False),
    ]


def test_resolve_for_fork_uses_parent_task_owner(monkeypatch):
    root = _task(1, 8)
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 1, "rootTaskId": 1},
    )
    calls = []
    subtasks = {
        1: [_subtask(1, 1, 8, 1, SubtaskRole.USER)],
        2: [_subtask(2, 2, 7, 2, SubtaskRole.USER)],
    }

    def get_by_id(_db, *, task_id, owner_user_id=None):
        calls.append((task_id, owner_user_id))
        if task_id == 2 and owner_user_id == 7:
            return fork
        if task_id == 1 and owner_user_id is None:
            return root
        return None

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        get_by_id,
    )
    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.list_by_task_ordered",
        lambda db, task_id, owner_user_id=None, recent_limit=None, **kwargs: (
            subtasks[task_id] if owner_user_id in {7, 8} else []
        ),
    )

    items = task_fork_history_resolver.resolve_for_task(
        db=None,
        task_id=2,
        user_id=7,
    )

    assert calls == [(2, 7), (1, None)]
    assert [
        (item.origin_task_id, item.subtask.user_id, item.subtask.message_id)
        for item in items
    ] == [(1, 8, 1), (2, 7, 2)]


def test_next_message_id_uses_inherited_boundary(monkeypatch):
    fork = _task(
        2,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 8, "rootTaskId": 1},
    )

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: fork,
    )
    monkeypatch.setattr(
        "app.services.task_fork_history.subtask_store.get_next_message_id",
        lambda db, task_id, owner_user_id=None: 1,
    )

    assert (
        task_fork_history_resolver.get_next_message_id(None, task_id=2, user_id=7) == 9
    )


def test_resolver_rejects_cycles(monkeypatch):
    task = _task(
        1,
        7,
        fork={"sourceTaskId": 1, "afterMessageId": 1, "rootTaskId": 1},
    )

    monkeypatch.setattr(
        "app.services.task_fork_history.task_store.get_by_id",
        lambda db, task_id, owner_user_id=None: task,
    )

    with pytest.raises(ValueError, match="cycle"):
        task_fork_history_resolver.resolve_for_task(None, task_id=1, user_id=7)
