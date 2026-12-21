# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import json as json_lib
import logging
import uuid
from collections import defaultdict
from datetime import datetime
from time import perf_counter
from typing import Any, Callable, Generator, Iterator, Literal, Optional, Sequence

from sqlalchemy import and_, exists, func, or_, select, text, tuple_, union_all
from sqlalchemy.orm import Query, Session
from sqlalchemy.orm.attributes import flag_modified
from sqlalchemy.sql.selectable import Subquery

from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.stores.tasks.interfaces import (
    ProjectTaskSummary,
    RecentTaskTeamRef,
    RecentTeamMode,
    WorkspaceRefLookup,
)
from app.stores.tasks.project_task_summaries import list_project_task_summaries
from app.stores.tasks.recent_team_refs import (
    list_recent_task_team_refs,
    recent_owner_only_query,
)
from app.stores.tasks.title_search import (
    filter_tasks_by_title,
    search_owned_task_ids_by_title,
)

logger = logging.getLogger(__name__)

TASK_ARCHIVE_BATCH_SIZE = 100

_ACCESSIBLE_COUNT_SQL = text(
    """
    SELECT COUNT(DISTINCT k.id)
    FROM tasks k
    LEFT JOIN resource_members tm ON k.id = tm.resource_id
        AND tm.resource_type = 'Task'
        AND tm.entity_type = 'user'
        AND tm.entity_id = :entity_id
        AND tm.status = 'approved'
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND (k.user_id = :user_id OR tm.id IS NOT NULL)
"""
)

_ACCESSIBLE_IDS_SQL = text(
    """
    SELECT DISTINCT k.id, k.created_at
    FROM tasks k
    LEFT JOIN resource_members tm ON k.id = tm.resource_id
        AND tm.resource_type = 'Task'
        AND tm.entity_type = 'user'
        AND tm.entity_id = :entity_id
        AND tm.status = 'approved'
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND (k.user_id = :user_id OR tm.id IS NOT NULL)
    ORDER BY k.created_at DESC
    LIMIT :limit OFFSET :skip
"""
)

_OWNED_COUNT_SQL = text(
    """
    SELECT COUNT(*)
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
"""
)

_OWNED_IDS_SQL = text(
    """
    SELECT k.id, k.created_at
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
    ORDER BY k.created_at DESC
    LIMIT :limit OFFSET :skip
"""
)

_PERSONAL_STANDALONE_COUNT_SQL = text(
    """
    SELECT COUNT(*)
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
    AND k.is_group_chat = 0
    AND k.project_id = 0
"""
)

_PERSONAL_STANDALONE_COUNT_BY_ORIGIN_SQL = text(
    """
    SELECT COUNT(*)
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
    AND k.is_group_chat = 0
    AND k.client_origin = :client_origin
    AND k.project_id = 0
"""
)

_PERSONAL_STANDALONE_IDS_SQL = text(
    """
    SELECT k.id, k.created_at
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
    AND k.is_group_chat = 0
    AND k.project_id = 0
    ORDER BY k.created_at DESC
    LIMIT :limit OFFSET :skip
"""
)

_PERSONAL_STANDALONE_IDS_BY_ORIGIN_SQL = text(
    """
    SELECT k.id, k.created_at
    FROM tasks k
    WHERE k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
    AND k.user_id = :user_id
    AND k.is_group_chat = 0
    AND k.client_origin = :client_origin
    AND k.project_id = 0
    ORDER BY k.created_at DESC
    LIMIT :limit OFFSET :skip
"""
)

_OWNED_GROUP_CHAT_SQL = text(
    """
    SELECT id
    FROM tasks
    WHERE kind = 'Task'
    AND is_active = :is_active
    AND namespace != 'system'
    AND user_id = :user_id
    AND is_group_chat = 1
"""
)

_MEMBER_TASK_IDS_SQL = text(
    """
    SELECT k.id
    FROM resource_members tm
    JOIN tasks k ON k.id = tm.resource_id
    WHERE tm.resource_type = 'Task'
    AND tm.entity_type = 'user'
    AND tm.entity_id = :entity_id
    AND tm.status = 'approved'
    AND tm.copied_resource_id = 0
    AND k.kind = 'Task'
    AND k.is_active = :is_active
    AND k.namespace != 'system'
"""
)


def _timed_scalar(
    db: Session, sql: object, params: dict[str, object], query_name: str
) -> int:
    started_at = perf_counter()
    value = db.execute(sql, params).scalar()
    elapsed_ms = (perf_counter() - started_at) * 1000
    logger.debug("[task_query:%s] scalar elapsed_ms=%.2f", query_name, elapsed_ms)
    return int(value or 0)


def _timed_rows(
    db: Session, sql: object, params: dict[str, object], query_name: str
) -> list:
    started_at = perf_counter()
    rows = db.execute(sql, params).fetchall()
    elapsed_ms = (perf_counter() - started_at) * 1000
    logger.debug(
        "[task_query:%s] rows=%s elapsed_ms=%.2f",
        query_name,
        len(rows),
        elapsed_ms,
    )
    return rows


class SqlAlchemyTaskStore:
    """SQLAlchemy implementation for Task and Workspace resource access."""

    def _filter_owner_user_id(
        self,
        query,
        *,
        owner_user_id: Optional[int],
    ):
        if owner_user_id is None:
            return query
        return query.filter(TaskResource.user_id == owner_user_id)

    def create_placeholder_task_id(self, db: Session, *, user_id: int) -> int:
        placeholder_name = f"temp-placeholder-{uuid.uuid4().hex}"
        placeholder_json = {
            "kind": "Placeholder",
            "metadata": {"name": placeholder_name, "namespace": "default"},
            "spec": {},
            "status": {"state": "Reserved"},
        }
        now = datetime.now()
        result = db.execute(
            text(
                """
                INSERT INTO tasks
                    (user_id, kind, name, namespace, json, is_active, created_at,
                     updated_at, project_id, is_group_chat)
                VALUES
                    (:user_id, 'Placeholder', :name, 'default', :json, false,
                     :created_at, :updated_at, 0, false)
                """
            ),
            {
                "user_id": user_id,
                "name": placeholder_name,
                "json": json_lib.dumps(placeholder_json),
                "created_at": now,
                "updated_at": now,
            },
        )
        allocated_id = result.lastrowid
        if not allocated_id:
            raise RuntimeError("Failed to allocate task ID")
        db.commit()
        return int(allocated_id)

    def is_valid_task_id(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> bool:
        query = db.query(TaskResource.id).filter(TaskResource.id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first() is not None

    def create_pending_task_shell(
        self,
        db: Session,
        *,
        user_id: int,
        client_origin: str,
        is_group_chat: bool = False,
        project_id: int = 0,
    ) -> TaskResource:
        task = TaskResource(
            user_id=user_id,
            kind="Task",
            name=f"task-pending-{uuid.uuid4().hex}",
            namespace="default",
            json={"kind": "Task"},
            is_active=TaskResource.STATE_ACTIVE,
            is_group_chat=is_group_chat,
            client_origin=client_origin,
            project_id=project_id,
        )
        db.add(task)
        db.flush()
        return task

    def create_workspace(
        self,
        db: Session,
        *,
        user_id: int,
        name: str,
        namespace: str,
        payload: dict[str, Any],
        client_origin: str,
    ) -> TaskResource:
        workspace = TaskResource(
            user_id=user_id,
            kind="Workspace",
            name=name,
            namespace=namespace,
            json=payload,
            is_active=TaskResource.STATE_ACTIVE,
            client_origin=client_origin,
        )
        db.add(workspace)
        return workspace

    def create_pending_task_shell_with_workspace(
        self,
        db: Session,
        *,
        user_id: int,
        client_origin: str,
        workspace_factory: Callable[[int], tuple[str, str, dict[str, Any]]],
        is_group_chat: bool = False,
        project_id: int = 0,
    ) -> tuple[TaskResource, TaskResource]:
        task = self.create_pending_task_shell(
            db,
            user_id=user_id,
            client_origin=client_origin,
            is_group_chat=is_group_chat,
            project_id=project_id,
        )
        workspace_name, workspace_namespace, workspace_payload = workspace_factory(
            task.id
        )
        workspace = self.create_workspace(
            db,
            user_id=user_id,
            name=workspace_name,
            namespace=workspace_namespace,
            payload=workspace_payload,
            client_origin=client_origin,
        )
        return task, workspace

    def create_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        name: str,
        namespace: str,
        payload: dict[str, Any],
        client_origin: str,
        project_id: int = 0,
        is_group_chat: bool = False,
    ) -> TaskResource:
        task = (
            db.query(TaskResource)
            .filter(TaskResource.id == task_id, TaskResource.kind == "Placeholder")
            .first()
        )
        if task is None:
            task = TaskResource(id=task_id)
            db.add(task)

        task.user_id = user_id
        task.kind = "Task"
        task.name = name
        task.namespace = namespace
        task.json = payload
        task.is_active = TaskResource.STATE_ACTIVE
        task.project_id = project_id
        task.client_origin = client_origin
        task.is_group_chat = is_group_chat
        task.updated_at = datetime.now()
        self._flag_json_modified(task)
        return task

    def create_task_resource(
        self,
        db: Session,
        *,
        user_id: int,
        name: str,
        namespace: str,
        payload: dict[str, Any],
        client_origin: str,
        state: int = TaskResource.STATE_ACTIVE,
        project_id: int = 0,
        is_group_chat: bool = False,
    ) -> TaskResource:
        task = TaskResource(
            user_id=user_id,
            kind="Task",
            name=name,
            namespace=namespace,
            json=payload,
            is_active=state,
            client_origin=client_origin,
            project_id=project_id,
            is_group_chat=is_group_chat,
        )
        db.add(task)
        return task

    def get_by_id(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(TaskResource.id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_by_id_for_update(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        nowait: bool = False,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(TaskResource.id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.populate_existing().with_for_update(nowait=nowait).one_or_none()

    def get_active_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(TaskResource.is_active_query()),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_non_deleted_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == "Task",
            TaskResource.is_active != TaskResource.STATE_DELETED,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_regular_active_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == "Task",
            TaskResource.namespace != "system",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_owned_active_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_owned_task_by_name(
        self,
        db: Session,
        *,
        user_id: int,
        name: str,
        namespace: str,
    ) -> Optional[TaskResource]:
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.user_id == user_id,
                TaskResource.kind == "Task",
                TaskResource.namespace == namespace,
                TaskResource.name == name,
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
            )
            .first()
        )

    def get_active_non_deleted_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(TaskResource.is_active_query()),
            text("JSON_EXTRACT(json, '$.status.status') != 'DELETE'"),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_active_or_archived_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(
                [TaskResource.STATE_ACTIVE, TaskResource.STATE_ARCHIVED]
            ),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_owned_task_by_state(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        state: int,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.is_active == state,
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_task_by_states(
        self,
        db: Session,
        *,
        task_id: int,
        states: Sequence[int],
        kind: str = "Task",
        user_id: Optional[int] = None,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        if not states:
            return None
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.kind == kind,
            TaskResource.is_active.in_(states),
        )
        if user_id is not None:
            query = query.filter(TaskResource.user_id == user_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_project_task_by_states(
        self,
        db: Session,
        *,
        task_id: int,
        project_id: int,
        states: Sequence[int],
        kind: str = "Task",
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        if not states:
            return None
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.project_id == project_id,
            TaskResource.kind == kind,
            TaskResource.is_active.in_(states),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def get_task_by_workspace_ref(
        self,
        db: Session,
        *,
        user_id: int,
        workspace_name: str,
        workspace_namespace: str,
    ) -> Optional[TaskResource]:
        tasks = (
            db.query(TaskResource)
            .filter(
                TaskResource.user_id == user_id,
                TaskResource.kind == "Task",
                TaskResource.is_active.in_(TaskResource.is_active_query()),
            )
            .all()
        )
        for task in tasks:
            workspace_ref = (task.json or {}).get("spec", {}).get("workspaceRef", {})
            if (
                workspace_ref.get("name") == workspace_name
                and workspace_ref.get("namespace") == workspace_namespace
            ):
                return task
        return None

    def get_workspace_by_ref(
        self,
        db: Session,
        *,
        user_id: int,
        name: str,
        namespace: str,
    ) -> Optional[TaskResource]:
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.user_id == user_id,
                TaskResource.kind == "Workspace",
                TaskResource.name == name,
                TaskResource.namespace == namespace,
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
            )
            .first()
        )

    def get_active_workspace_by_id(
        self,
        db: Session,
        *,
        workspace_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == workspace_id,
            TaskResource.kind == "Workspace",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_owned_active_workspace_by_id(
        self, db: Session, *, workspace_id: int, user_id: int
    ) -> Optional[TaskResource]:
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.id == workspace_id,
                TaskResource.user_id == user_id,
                TaskResource.kind == "Workspace",
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
            )
            .first()
        )

    def list_active_workspaces_by_ids(
        self,
        db: Session,
        *,
        workspace_ids: Sequence[int],
        owner_user_id: Optional[int] = None,
    ) -> list[TaskResource]:
        if not workspace_ids:
            return []
        query = db.query(TaskResource).filter(
            TaskResource.id.in_(workspace_ids),
            TaskResource.kind == "Workspace",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_active_workspaces_by_user(
        self, db: Session, *, user_id: int
    ) -> list[TaskResource]:
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.user_id == user_id,
                TaskResource.kind == "Workspace",
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
            )
            .all()
        )

    def list_by_ids(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        owner_user_id: Optional[int] = None,
    ) -> list[TaskResource]:
        if not task_ids:
            return []
        query = db.query(TaskResource).filter(TaskResource.id.in_(task_ids))
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_recent_group_chat_tasks(
        self,
        db: Session,
        *,
        since: datetime,
    ) -> list[TaskResource]:
        tasks = (
            db.query(TaskResource)
            .filter(
                TaskResource.kind == "Task",
                TaskResource.updated_at >= since,
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
            )
            .all()
        )
        return [task for task in tasks if self._is_group_chat_task(task)]

    def list_regular_active_tasks(
        self,
        db: Session,
        *,
        user_id: Optional[int] = None,
        user_ids: Optional[Sequence[int]] = None,
        client_origin: Optional[str] = None,
        exclude_system_namespace: bool = False,
        limit: Optional[int] = None,
        order_by_id_desc: bool = False,
        order_by_updated_at_desc: bool = False,
    ) -> list[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.kind == "Task",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        if user_id is not None:
            query = query.filter(TaskResource.user_id == user_id)
        if user_ids:
            query = query.filter(TaskResource.user_id.in_(user_ids))
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        if exclude_system_namespace:
            query = query.filter(TaskResource.namespace != "system")
        if order_by_id_desc:
            query = query.order_by(TaskResource.id.desc())
        if order_by_updated_at_desc:
            query = query.order_by(TaskResource.updated_at.desc())
        if limit is not None:
            query = query.limit(limit)
        return query.all()

    def list_recent_owner_only_tasks(
        self,
        db: Session,
        *,
        user_id: int,
        limit: int,
        client_origin: Optional[str] = None,
    ) -> list[TaskResource]:
        return recent_owner_only_query(
            db,
            TaskResource,
            user_id=user_id,
            limit=limit,
            client_origin=client_origin,
        ).all()

    def list_recent_task_team_refs(
        self,
        db: Session,
        *,
        user_id: int,
        limit: int,
        mode: RecentTeamMode | None = None,
    ) -> list[RecentTaskTeamRef]:
        return list_recent_task_team_refs(
            db,
            TaskResource,
            user_id=user_id,
            limit=limit,
            mode=mode,
        )

    def list_recent_owner_only_used_tasks(
        self,
        db: Session,
        *,
        user_id: int,
        limit: int,
    ) -> list[TaskResource]:
        """Return owner-only Tasks ordered by their latest submitted user message."""
        approved_member_exists = exists().where(
            ResourceMember.resource_type == ResourceType.TASK,
            ResourceMember.resource_id == TaskResource.id,
            ResourceMember.status == MemberStatus.APPROVED,
        )
        activity_rows = (
            db.query(
                Subtask.task_id, func.max(Subtask.created_at).label("last_used_at")
            )
            .join(TaskResource, TaskResource.id == Subtask.task_id)
            .filter(
                TaskResource.kind == "Task",
                TaskResource.user_id == user_id,
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
                TaskResource.is_group_chat.is_(False),
                ~approved_member_exists,
                Subtask.user_id == user_id,
                Subtask.role == SubtaskRole.USER,
                Subtask.status != SubtaskStatus.DELETE,
            )
            .group_by(Subtask.task_id)
            .order_by(func.max(Subtask.created_at).desc(), Subtask.task_id.desc())
            .limit(limit)
            .all()
        )
        task_ids = [int(row.task_id) for row in activity_rows]
        if not task_ids:
            return []
        tasks_by_id = {
            int(task.id): task
            for task in db.query(TaskResource)
            .filter(TaskResource.id.in_(task_ids))
            .all()
        }
        return [
            tasks_by_id[int(row.task_id)]
            for row in activity_rows
            if int(row.task_id) in tasks_by_id
        ]

    def list_owned_tasks_by_states(
        self,
        db: Session,
        *,
        user_id: int,
        states: Sequence[int],
        client_origin: Optional[str] = None,
    ) -> list[TaskResource]:
        if not states:
            return []
        query = db.query(TaskResource).filter(
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(list(states)),
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.all()

    def list_kind_resources(
        self,
        db: Session,
        *,
        kind: str,
        user_id: int,
        namespace: str,
        name: Optional[str] = None,
    ) -> list[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.kind == kind,
            TaskResource.namespace == namespace,
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        if namespace == "default":
            query = query.filter(TaskResource.user_id == user_id)
        if name:
            query = query.filter(TaskResource.name == name)
        return query.all()

    def get_kind_resource(
        self,
        db: Session,
        *,
        kind: str,
        user_id: int,
        namespace: str,
        name: str,
    ) -> Optional[TaskResource]:
        resources = self.list_kind_resources(
            db,
            kind=kind,
            user_id=user_id,
            namespace=namespace,
            name=name,
        )
        return resources[0] if resources else None

    def create_kind_resource(
        self,
        db: Session,
        *,
        user_id: int,
        kind: str,
        name: str,
        namespace: str,
        payload: dict[str, Any],
    ) -> TaskResource:
        resource = TaskResource(
            user_id=user_id,
            kind=kind,
            name=name,
            namespace=namespace,
            json=payload,
        )
        db.add(resource)
        return resource

    def list_owned_tasks_by_ids_and_states(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        user_id: int,
        states: Sequence[int],
        client_origin: Optional[str] = None,
    ) -> list[TaskResource]:
        if not task_ids or not states:
            return []
        query = db.query(TaskResource).filter(
            TaskResource.id.in_(task_ids),
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.is_active.in_(states),
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.all()

    def list_by_ids_ordered(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        owner_user_id: Optional[int] = None,
        order_field: str = "updated_at",
        descending: bool = True,
        skip: int = 0,
        limit: Optional[int] = None,
        exclude_deleted: bool = False,
    ) -> list[TaskResource]:
        if not task_ids:
            return []
        if order_field not in {"id", "created_at", "updated_at"}:
            raise ValueError(f"Unsupported order_field: {order_field}")

        query = db.query(TaskResource).filter(TaskResource.id.in_(task_ids))
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if exclude_deleted:
            query = query.filter(
                text(
                    "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.status.status')), '') != 'DELETE'"
                )
            )
        order_column = getattr(TaskResource, order_field)
        query = query.order_by(
            order_column.desc() if descending else order_column.asc()
        )
        if skip:
            query = query.offset(skip)
        if limit is not None:
            query = query.limit(limit)
        return query.all()

    def list_workspaces_by_refs(
        self, db: Session, *, refs: Sequence[WorkspaceRefLookup]
    ) -> list[TaskResource]:
        if not refs:
            return []
        ref_tuples = [(ref.user_id, ref.namespace, ref.name) for ref in refs]
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.kind == "Workspace",
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
                tuple_(
                    TaskResource.user_id,
                    TaskResource.namespace,
                    TaskResource.name,
                ).in_(ref_tuples),
            )
            .all()
        )

    def list_accessible_task_ids(
        self, db: Session, *, user_id: int, skip: int, limit: int, extra_limit: int
    ) -> tuple[list[int], int]:
        total = _timed_scalar(
            db,
            _ACCESSIBLE_COUNT_SQL,
            {
                "user_id": user_id,
                "entity_id": str(user_id),
                "is_active": TaskResource.STATE_ACTIVE,
            },
            "accessible_total",
        )
        rows = _timed_rows(
            db,
            _ACCESSIBLE_IDS_SQL,
            {
                "user_id": user_id,
                "entity_id": str(user_id),
                "is_active": TaskResource.STATE_ACTIVE,
                "limit": limit + extra_limit,
                "skip": skip,
            },
            "accessible_ids",
        )
        return [row[0] for row in rows], total

    def list_owned_task_ids(
        self,
        db: Session,
        *,
        user_id: int,
        skip: int,
        limit: int,
        extra_limit: int,
        title: Optional[str] = None,
    ) -> tuple[list[int], int]:
        if title is not None:
            return search_owned_task_ids_by_title(
                db,
                user_id=user_id,
                title=title,
                skip=skip,
                limit=limit + extra_limit,
                sources=self._task_query_sources(db, owner_user_ids=[user_id]),
            )
        total = _timed_scalar(
            db,
            _OWNED_COUNT_SQL,
            {
                "user_id": user_id,
                "is_active": TaskResource.STATE_ACTIVE,
            },
            "owned_total",
        )
        rows = _timed_rows(
            db,
            _OWNED_IDS_SQL,
            {
                "user_id": user_id,
                "is_active": TaskResource.STATE_ACTIVE,
                "limit": limit + extra_limit,
                "skip": skip,
            },
            "owned_ids",
        )
        return [row[0] for row in rows], total

    def list_personal_task_ids(
        self,
        db: Session,
        *,
        user_id: int,
        skip: int,
        limit: int,
        extra_limit: int,
        client_origin: Optional[str] = None,
    ) -> tuple[list[int], int]:
        count_sql = (
            _PERSONAL_STANDALONE_COUNT_BY_ORIGIN_SQL
            if client_origin
            else _PERSONAL_STANDALONE_COUNT_SQL
        )
        ids_sql = (
            _PERSONAL_STANDALONE_IDS_BY_ORIGIN_SQL
            if client_origin
            else _PERSONAL_STANDALONE_IDS_SQL
        )
        params: dict[str, object] = {
            "user_id": user_id,
            "is_active": TaskResource.STATE_ACTIVE,
            "limit": limit + extra_limit,
            "skip": skip,
        }
        if client_origin:
            params["client_origin"] = client_origin

        total = _timed_scalar(db, count_sql, params, "personal_total")
        rows = _timed_rows(db, ids_sql, params, "personal_ids")
        return [row[0] for row in rows], total

    def list_group_task_ids_for_accessible_user(
        self, db: Session, *, user_id: int
    ) -> set[int]:
        owned_rows = _timed_rows(
            db,
            _OWNED_GROUP_CHAT_SQL,
            {
                "user_id": user_id,
                "is_active": TaskResource.STATE_ACTIVE,
            },
            "owned_group_chat",
        )
        member_rows = _timed_rows(
            db,
            _MEMBER_TASK_IDS_SQL,
            {
                "entity_id": str(user_id),
                "is_active": TaskResource.STATE_ACTIVE,
            },
            "member_task_ids",
        )
        return {row[0] for row in owned_rows} | {row[0] for row in member_rows}

    def list_group_task_ids_for_owned_tasks(
        self, db: Session, *, user_id: int
    ) -> set[int]:
        rows = _timed_rows(
            db,
            _OWNED_GROUP_CHAT_SQL,
            {
                "user_id": user_id,
                "is_active": TaskResource.STATE_ACTIVE,
            },
            "owned_group_chat_only",
        )
        return {row[0] for row in rows}

    def list_active_tasks_for_user(
        self, db: Session, *, user_id: int
    ) -> list[TaskResource]:
        return (
            db.query(TaskResource)
            .filter(
                TaskResource.kind == "Task",
                TaskResource.is_active == TaskResource.STATE_ACTIVE,
                TaskResource.user_id == user_id,
            )
            .all()
        )

    def count_non_deleted_by_ids(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        owner_user_id: Optional[int] = None,
    ) -> int:
        if not task_ids:
            return 0
        query = db.query(func.count(TaskResource.id)).filter(
            TaskResource.id.in_(task_ids),
            text(
                "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json, '$.status.status')), '') != 'DELETE'"
            ),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        count_value = query.scalar()
        return int(count_value or 0)

    def count_active_project_tasks(
        self,
        db: Session,
        *,
        project_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
        title: Optional[str] = None,
        include_pending_cleanup: bool = False,
    ) -> int:
        sources = self._task_query_sources(
            db, owner_user_ids=[owner_user_id] if owner_user_id is not None else None
        )
        total = 0
        for model, query in sources:
            query = self._filter_active_project_tasks(
                query,
                model=model,
                owner_user_id=owner_user_id,
                client_origin=client_origin,
                title=title,
                include_pending_cleanup=include_pending_cleanup,
            ).filter(model.project_id == project_id)
            total += int(query.with_entities(func.count(model.id)).scalar() or 0)
        return total

    def list_active_project_tasks(
        self,
        db: Session,
        *,
        project_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
        skip: int = 0,
        limit: Optional[int] = None,
        before: Optional[tuple[datetime, int]] = None,
        title: Optional[str] = None,
        sort_by: Literal["updated_at", "created_at"] = "updated_at",
        include_pending_cleanup: bool = False,
    ) -> list[ProjectTaskSummary]:
        if before is not None and sort_by != "created_at":
            raise ValueError("Project task cursors require created_at ordering")
        sources = self._task_query_sources(
            db, owner_user_ids=[owner_user_id] if owner_user_id is not None else None
        )
        tasks = []
        for model, query in sources:
            query = self._filter_active_project_tasks(
                query,
                model=model,
                owner_user_id=owner_user_id,
                client_origin=client_origin,
                title=title,
                include_pending_cleanup=include_pending_cleanup,
            ).filter(model.project_id == project_id)
            tasks.extend(
                list_project_task_summaries(
                    query,
                    model=model,
                    before=before,
                    sort_by=sort_by,
                    skip=skip if len(sources) == 1 else 0,
                    limit=(
                        (skip + limit if len(sources) > 1 else limit)
                        if limit is not None
                        else None
                    ),
                )
            )
        if len(sources) == 1:
            return tasks
        tasks.sort(key=lambda task: (getattr(task, sort_by), task.id), reverse=True)
        return tasks[skip:] if limit is None else tasks[skip : skip + limit]

    def count_active_tasks_by_project(
        self,
        db: Session,
        *,
        project_owners: dict[int, int],
        client_origin: Optional[str] = None,
    ) -> dict[int, int]:
        if not project_owners:
            return {}
        counts: dict[int, int] = {}
        for model, query in self._task_query_sources(
            db, owner_user_ids=list(set(project_owners.values()))
        ):
            query = self._filter_active_project_tasks(
                query,
                model=model,
                client_origin=client_origin,
            ).filter(
                tuple_(model.project_id, model.user_id).in_(
                    list(project_owners.items())
                )
            )
            rows = (
                query.with_entities(model.project_id, func.count(model.id))
                .group_by(model.project_id)
                .all()
            )
            for project_id, count in rows:
                counts[project_id] = counts.get(project_id, 0) + count
        return counts

    def list_deleted_project_task_ids(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: str | None,
        task_ids: Sequence[int],
    ) -> list[int]:
        if not task_ids:
            return []
        deleted_ids = []
        for model, query in self._task_query_sources(db, owner_user_ids=[user_id]):
            rows = query.with_entities(model.id).filter(
                model.id.in_(task_ids),
                model.user_id == user_id,
                model.project_id == project_id,
                model.client_origin == client_origin,
                model.kind == "Task",
                model.is_active == TaskResource.STATE_DELETED,
            )
            deleted_ids.extend(db.scalars(rows.statement))
        return deleted_ids

    def iter_project_task_ids_for_deletion(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: str | None,
        limit: int,
    ) -> Generator[int, None, None]:
        """Read only IDs, using the same disjoint sources as project task listing."""
        bounded = self._bounded_project_task_deletion_ids(
            db,
            project_id=project_id,
            user_id=user_id,
            client_origin=client_origin,
            limit=limit,
        )
        statement = select(bounded.c.id).prefix_with(
            "/*+ MAX_EXECUTION_TIME(10000) */", dialect="mysql"
        )
        result = db.execute(statement.execution_options(yield_per=100))
        try:
            yield from result.scalars()
        finally:
            result.close()

    def project_has_tasks_for_deletion(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: str | None,
        pending_only: bool = False,
    ) -> bool:
        return any(
            (
                query.filter(model.is_active == TaskResource.STATE_PROJECT_DELETING)
                if pending_only
                else query
            )
            .with_entities(model.id)
            .first()
            is not None
            for model, query in self._project_task_deletion_queries(
                db, project_id=project_id, user_id=user_id, client_origin=client_origin
            )
        )

    def count_project_tasks_for_deletion(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: str | None,
        limit: int,
    ) -> int:
        bounded = self._bounded_project_task_deletion_ids(
            db,
            project_id=project_id,
            user_id=user_id,
            client_origin=client_origin,
            limit=limit,
        )
        statement = (
            select(func.count())
            .select_from(bounded)
            .prefix_with("/*+ MAX_EXECUTION_TIME(10000) */", dialect="mysql")
        )
        return db.execute(statement).scalar_one()

    def _bounded_project_task_deletion_ids(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: str | None,
        limit: int,
    ) -> Subquery:
        queries = [
            query.with_entities(model.id).statement
            for model, query in self._project_task_deletion_queries(
                db, project_id=project_id, user_id=user_id, client_origin=client_origin
            )
        ]
        # Both task sources are read at the same point under READ COMMITTED.
        return union_all(*queries).limit(limit).subquery()

    def _project_task_deletion_queries(
        self, db: Session, *, project_id: int, user_id: int, client_origin: str | None
    ) -> Iterator[tuple[type, Query]]:
        for model, query in self._task_query_sources(db, owner_user_ids=[user_id]):
            query = query.filter(
                model.project_id == project_id,
                model.user_id == user_id,
                model.kind == "Task",
                model.is_active.in_(
                    (
                        TaskResource.STATE_ACTIVE,
                        TaskResource.STATE_ARCHIVED,
                        TaskResource.STATE_PROJECT_DELETING,
                    )
                ),
            )
            if client_origin:
                query = query.filter(model.client_origin == client_origin)
            yield model, query

    def _task_query_sources(
        self, db: Session, *, owner_user_ids: Sequence[int] | None = None
    ) -> list[tuple[type, Query]]:
        """Return disjoint physical task sources for bounded list reads."""
        return [(TaskResource, db.query(TaskResource))]

    def _filter_active_project_tasks(
        self,
        query: Query,
        *,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
        title: Optional[str] = None,
        model: type = TaskResource,
        include_pending_cleanup: bool = False,
    ) -> Query:
        visible_state = model.is_active == TaskResource.STATE_ACTIVE
        if include_pending_cleanup:
            visible_state = model.is_active.in_(
                (TaskResource.STATE_ACTIVE, TaskResource.STATE_PROJECT_DELETING)
            )
        query = query.filter(
            model.kind == "Task",
            visible_state,
            func.coalesce(model.json["status"]["status"].as_string(), "") != "DELETE",
        )
        if owner_user_id is not None:
            query = query.filter(model.user_id == owner_user_id)
        if client_origin:
            query = query.filter(model.client_origin == client_origin)
        if title is not None:
            query = filter_tasks_by_title(
                query, model=model, title=title, use_name_fallback=True
            )
        return query

    def get_active_project_task(
        self,
        db: Session,
        *,
        task_id: int,
        project_id: int,
        owner_user_id: Optional[int] = None,
        client_origin: Optional[str] = None,
    ) -> Optional[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.id == task_id,
            TaskResource.project_id == project_id,
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return query.first()

    def list_archived_tasks(
        self,
        db: Session,
        *,
        user_id: int,
        skip: int = 0,
        limit: int = 100,
        client_origin: Optional[str] = None,
    ) -> tuple[list[TaskResource], int]:
        query = db.query(TaskResource).filter(
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.namespace != "system",
            TaskResource.is_active == TaskResource.STATE_ARCHIVED,
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        total = query.count()
        tasks = (
            query.order_by(TaskResource.updated_at.desc())
            .offset(skip)
            .limit(limit)
            .all()
        )
        return tasks, total

    def list_archivable_active_tasks(
        self,
        db: Session,
        *,
        user_id: int,
        scope: Literal["all", "standalone", "project", "project_id"],
        project_id: Optional[int] = None,
        client_origin: Optional[str] = None,
        exclude_group_chats: bool = False,
        limit: Optional[int] = None,
    ) -> list[TaskResource]:
        query = db.query(TaskResource).filter(
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.namespace != "system",
            TaskResource.is_active == TaskResource.STATE_ACTIVE,
        )
        if scope == "standalone":
            query = query.filter(TaskResource.project_id == 0)
        elif scope == "project":
            query = query.filter(TaskResource.project_id > 0)
        elif scope == "project_id":
            query = query.filter(TaskResource.project_id == project_id)
        if exclude_group_chats:
            legacy_group_chat_flag = TaskResource.json[
                ("spec", "is_group_chat")
            ].as_boolean()
            query = query.filter(
                and_(
                    or_(
                        TaskResource.is_group_chat.is_(False),
                        TaskResource.is_group_chat.is_(None),
                    ),
                    or_(
                        legacy_group_chat_flag.is_(False),
                        legacy_group_chat_flag.is_(None),
                    ),
                )
            )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        query = query.order_by(TaskResource.created_at.desc())
        if limit is not None:
            query = query.limit(limit)
        return query.all()

    def list_archived_task_ids(
        self,
        db: Session,
        *,
        user_id: int,
        client_origin: Optional[str] = None,
    ) -> list[int]:
        query = db.query(TaskResource.id).filter(
            TaskResource.user_id == user_id,
            TaskResource.kind == "Task",
            TaskResource.namespace != "system",
            TaskResource.is_active == TaskResource.STATE_ARCHIVED,
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        return [row[0] for row in query.all()]

    def update_json(
        self, db: Session, *, task: TaskResource, payload: dict[str, Any]
    ) -> TaskResource:
        task.json = payload
        task.updated_at = datetime.now()
        self._flag_json_modified(task)
        return task

    def update_fields(
        self, db: Session, *, task: TaskResource, **fields: Any
    ) -> TaskResource:
        for field, value in fields.items():
            setattr(task, field, value)
        task.updated_at = datetime.now()
        return task

    def clear_project_for_owned_tasks(
        self,
        db: Session,
        *,
        project_id: int,
        user_id: int,
        client_origin: Optional[str] = None,
    ) -> int:
        """Detach matching tasks without range-locking unrelated task creation."""
        query = db.query(TaskResource).filter(
            TaskResource.project_id == project_id,
            TaskResource.user_id == user_id,
            TaskResource.is_active != TaskResource.STATE_PROJECT_DELETING,
        )
        if client_origin:
            query = query.filter(TaskResource.client_origin == client_origin)
        task_ids = [
            row.id
            for row in query.with_entities(TaskResource.id)
            .order_by(TaskResource.id)
            .all()
        ]
        # A bulk UPDATE takes next-key locks on the project index in MySQL.
        # Read without locks, then update existing primary keys in a stable order.
        return sum(
            query.filter(TaskResource.id == task_id).update(
                {TaskResource.project_id: 0}, synchronize_session=False
            )
            for task_id in task_ids
        )

    def restore_stale_project_links_from_label(
        self,
        db: Session,
        *,
        user_id: int,
        client_origin: str,
        project_id: int,
    ) -> int:
        stale_tasks = (
            db.query(TaskResource)
            .filter(
                TaskResource.user_id == user_id,
                TaskResource.client_origin == client_origin,
                TaskResource.kind == "Task",
                TaskResource.project_id == 0,
                TaskResource.is_active != TaskResource.STATE_DELETED,
            )
            .all()
        )
        restored_count = 0
        for task in stale_tasks:
            if self._task_project_label(task) != str(project_id):
                continue
            task.project_id = project_id
            restored_count += 1
        return restored_count

    def set_archive_state(
        self, db: Session, *, task: TaskResource, state: int, commit: bool = True
    ) -> bool:
        model = type(task)
        changed = (
            db.query(model)
            .filter(model.id == task.id, model.is_active == task.is_active)
            .update(
                {model.is_active: state, model.updated_at: model.updated_at},
                synchronize_session="fetch",
            )
        )
        if commit:
            db.commit()
        return bool(changed)

    def archive_active_tasks(
        self, db: Session, *, tasks: Sequence[TaskResource]
    ) -> int:
        """Archive only rows still active, using the mapped table of each task."""
        ids_by_model: dict[type[TaskResource], list[int]] = defaultdict(list)
        for task in tasks:
            ids_by_model[type(task)].append(task.id)

        updated = 0
        for model, ids in ids_by_model.items():
            for start in range(0, len(ids), TASK_ARCHIVE_BATCH_SIZE):
                batch = ids[start : start + TASK_ARCHIVE_BATCH_SIZE]
                updated += (
                    db.query(model)
                    .filter(
                        model.id.in_(batch),
                        model.is_active == TaskResource.STATE_ACTIVE,
                    )
                    .update(
                        {
                            model.is_active: TaskResource.STATE_ARCHIVED,
                            model.updated_at: model.updated_at,
                        },
                        synchronize_session=False,
                    )
                )
        if ids_by_model:
            db.commit()
            # The application session normally keeps loaded values after commit.
            for task in tasks:
                db.expire(task, ["is_active"])
        return updated

    def soft_delete_task(
        self, db: Session, *, task: TaskResource, payload: dict[str, Any]
    ) -> TaskResource:
        task.json = payload
        task.updated_at = datetime.now()
        task.is_active = TaskResource.STATE_DELETED
        self._flag_json_modified(task)
        return task

    def delete_resource(self, db: Session, *, resource: TaskResource) -> None:
        db.delete(resource)

    def _flag_json_modified(self, task: TaskResource) -> None:
        flag_modified(task, "json")

    def _is_group_chat_task(self, task: TaskResource) -> bool:
        if task.is_group_chat is True:
            return True
        payload = task.json if isinstance(task.json, dict) else {}
        return payload.get("spec", {}).get("is_group_chat") is True

    @staticmethod
    def _task_project_label(task: TaskResource) -> Optional[str]:
        task_json = task.json or {}
        if not isinstance(task_json, dict):
            return None
        metadata = task_json.get("metadata")
        if not isinstance(metadata, dict):
            return None
        labels = metadata.get("labels")
        if not isinstance(labels, dict):
            return None
        value = labels.get("projectId")
        if value is None:
            return None
        return str(value)
