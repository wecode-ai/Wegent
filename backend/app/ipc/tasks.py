# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Task reads for knowledge consumers. Local writes keep their ORM transaction."""


from pydantic import BaseModel, StrictBool, StrictInt

from app.ipc.client import post, socket_path


class Parent(BaseModel):
    task_id: StrictInt | None


class Defaults(BaseModel):
    ids: list[StrictInt]


class Membership(BaseModel):
    member: StrictBool


class Snapshot(BaseModel):
    document: dict | None


def parent(subtask_id: int) -> int | None:
    return Parent.model_validate_json(
        post(socket_path(), "/uds/tasks/parent", {"subtask_id": subtask_id})
    ).task_id


def default_ids(
    task_id: int, user_id: int, knowledge_base_id: int | None = None
) -> list[int]:
    return Defaults.model_validate_json(
        post(
            socket_path(),
            "/uds/tasks/default-knowledge",
            dict(task_id=task_id, user_id=user_id, knowledge_base_id=knowledge_base_id),
        )
    ).ids


def read_user(db, task_id: int, user_id: int, knowledge_base_id: int) -> int | None:
    if knowledge_base_id not in default_ids(task_id, user_id, knowledge_base_id):
        return None
    from app.models.kind import Kind

    row = (
        db.query(Kind.user_id)
        .filter(
            Kind.id == knowledge_base_id,
            Kind.kind == "KnowledgeBase",
            Kind.is_active.is_(True),
        )
        .first()
    )
    return row.user_id if row else None


def snapshot(task_id: int, scope: str, **extra) -> dict | None:
    return Snapshot.model_validate_json(
        post(
            socket_path(),
            "/uds/tasks/snapshot",
            dict(task_id=task_id, scope=scope, **extra),
        )
    ).document


def is_member(task_id: int, user_id: int) -> bool:
    return Membership.model_validate_json(
        post(socket_path(), "/uds/tasks/member", dict(task_id=task_id, user_id=user_id))
    ).member


class BackfillResult(BaseModel):
    updated: StrictBool


def backfill(task_id: int, refs: list[dict], resolved: list[tuple[int, int]]) -> bool:
    return BackfillResult.model_validate_json(
        post(
            socket_path(),
            "/uds/tasks/backfill-knowledge-ids",
            dict(task_id=task_id, refs=refs, resolved=resolved),
        )
    ).updated
