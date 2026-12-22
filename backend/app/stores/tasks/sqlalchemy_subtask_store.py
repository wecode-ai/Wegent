# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime
from typing import Any, Literal, Optional, Sequence

from sqlalchemy import String, case, cast, func, inspect, or_, select
from sqlalchemy.orm import Session, defer, undefer
from sqlalchemy.orm.attributes import flag_modified, set_committed_value

from app.models.subtask import SenderType, Subtask, SubtaskRole, SubtaskStatus
from app.models.subtask_context import SubtaskContext
from app.models.task import TaskResource
from app.models.user import User
from app.services.task_run_metric_hooks import queue_bulk_subtask_status_metrics
from app.stores.tasks.executor_sessions import (
    load_recent_executor_sessions,
    session_evidence_predicate,
)
from app.stores.tasks.history_checkpoint import summary_checkpoint_predicate
from app.stores.tasks.history_window import (
    HistoryTaskWindow,
    filter_history_window,
    load_history_window,
)
from app.stores.tasks.interfaces import (
    ExecutorReference,
    FailedSubtaskDetail,
    StalledRunningSubtask,
    TaskAccessStore,
)
from app.stores.tasks.runtime_reads import SubtaskRuntimeReads
from shared.models.db.enums import ContextType


class SqlAlchemySubtaskStore(SubtaskRuntimeReads):
    """SQLAlchemy implementation for subtask message access."""

    def _runtime_read_query(
        self, db: Session, task_id: int, owner_user_id: Optional[int]
    ) -> tuple[Any, Any]:
        """Resolve ancillary reads with the same owner scope as history."""
        return Subtask, self._filter_owner_user_id(
            db.query(Subtask).filter(Subtask.task_id == task_id),
            owner_user_id=owner_user_id,
        )

    def _filter_owner_user_id(
        self,
        query,
        *,
        owner_user_id: Optional[int],
    ):
        if owner_user_id is None:
            return query
        return query.filter(
            Subtask.task_id.in_(self._owner_task_id_select(owner_user_id=owner_user_id))
        )

    @staticmethod
    def _queue_bulk_status_metrics(
        db: Session,
        query,
        *,
        status: SubtaskStatus,
    ) -> None:
        metric_query = query.filter(Subtask.role == SubtaskRole.ASSISTANT)
        if status != SubtaskStatus.FAILED:
            metric_query = metric_query.filter(Subtask.status == SubtaskStatus.FAILED)
        queue_bulk_subtask_status_metrics(
            db,
            metric_query.all(),
            status=status,
        )

    def _owner_task_id_select(self, *, owner_user_id: int):
        return select(TaskResource.id).where(TaskResource.user_id == owner_user_id)

    def create_user_subtask(
        self,
        db: Session,
        *,
        user_id: int,
        task_id: int,
        team_id: int,
        title: str,
        bot_ids: list[int],
        prompt: str,
        message_id: int,
        parent_id: int,
        sender_user_id: int = 0,
        result: Optional[dict[str, Any]] = None,
        progress: int = 100,
    ) -> Subtask:
        subtask = Subtask(
            user_id=user_id,
            task_id=task_id,
            team_id=team_id,
            title=title,
            bot_ids=bot_ids,
            role=SubtaskRole.USER,
            executor_namespace="",
            executor_name="",
            prompt=prompt,
            status=SubtaskStatus.COMPLETED,
            progress=progress,
            message_id=message_id,
            parent_id=parent_id,
            error_message="",
            completed_at=datetime.now(),
            result=result,
            sender_type=SenderType.USER,
            sender_user_id=sender_user_id,
        )
        db.add(subtask)
        return subtask

    def create_assistant_subtask(
        self,
        db: Session,
        *,
        user_id: int,
        task_id: int,
        team_id: int,
        title: str,
        bot_ids: list[int],
        message_id: int,
        parent_id: int,
    ) -> Subtask:
        executor_namespace = ""
        executor_name = ""
        executor_deleted_at = False
        reference = self._take_task_executor_reference(db, task_id=task_id)
        if reference.name:
            executor_namespace = reference.namespace
            executor_name = reference.name
            executor_deleted_at = reference.deleted_at
        else:
            previous = (
                db.query(
                    Subtask.executor_namespace,
                    Subtask.executor_name,
                    Subtask.executor_deleted_at,
                )
                .filter(
                    Subtask.task_id == task_id,
                    Subtask.role == SubtaskRole.ASSISTANT,
                    Subtask.executor_name != "",
                    Subtask.executor_name.isnot(None),
                )
                .order_by(Subtask.id.desc())
                .first()
            )
            if previous:
                executor_namespace = previous.executor_namespace or ""
                executor_name = previous.executor_name or ""
                executor_deleted_at = bool(previous.executor_deleted_at)

        subtask = Subtask(
            user_id=user_id,
            task_id=task_id,
            team_id=team_id,
            title=title,
            bot_ids=bot_ids,
            role=SubtaskRole.ASSISTANT,
            executor_namespace=executor_namespace,
            executor_name=executor_name,
            executor_deleted_at=executor_deleted_at,
            prompt="",
            status=SubtaskStatus.PENDING,
            progress=0,
            message_id=message_id,
            parent_id=parent_id,
            error_message="",
            result=None,
            completed_at=datetime.now(),
            sender_type=SenderType.TEAM,
            sender_user_id=0,
        )
        db.add(subtask)
        return subtask

    def _take_task_executor_reference(
        self,
        db: Session,
        *,
        task_id: int,
    ) -> ExecutorReference:
        """Consume the task-level executor reference used to reuse a sandbox."""
        task = (
            db.query(TaskResource)
            .filter(TaskResource.id == task_id)
            .with_for_update()
            .first()
        )
        if task is None or not isinstance(task.json, dict):
            return ExecutorReference("", "", False)
        return self._consume_task_executor_reference(task)

    @staticmethod
    def _consume_task_executor_reference(task: TaskResource) -> ExecutorReference:
        """Move a task-level executor handoff into a new assistant subtask."""
        json_data = dict(task.json)
        raw_metadata = json_data.get("metadata")
        if not isinstance(raw_metadata, dict):
            return ExecutorReference("", "", False)
        metadata = dict(raw_metadata)
        raw_labels = metadata.get("labels")
        if not isinstance(raw_labels, dict):
            return ExecutorReference("", "", False)
        labels = dict(raw_labels)
        executor_name = labels.pop("lastExecutorName", "") or ""
        executor_namespace = labels.pop("lastExecutorNamespace", "") or ""
        executor_deleted_at = labels.pop("lastExecutorDeletedAt", False)
        if executor_name:
            metadata["labels"] = labels
            json_data["metadata"] = metadata
            task.json = json_data
        return ExecutorReference(
            namespace=executor_namespace,
            name=executor_name,
            deleted_at=executor_deleted_at == "true",
        )

    def get_latest_assistant_executor_from(
        self,
        db: Session,
        *,
        task_id: int,
        from_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[ExecutorReference]:
        """Return the newest assistant executor inside a deletion range."""
        query = db.query(
            Subtask.executor_namespace,
            Subtask.executor_name,
            Subtask.executor_deleted_at,
        ).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
            Subtask.message_id >= from_message_id,
            Subtask.executor_name != "",
            Subtask.executor_name.isnot(None),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        row = query.order_by(Subtask.id.desc()).first()
        if row is None:
            return None
        return ExecutorReference(
            namespace=row.executor_namespace or "",
            name=row.executor_name or "",
            deleted_at=bool(row.executor_deleted_at),
        )

    def create_user_and_assistant_subtasks(
        self,
        db: Session,
        *,
        user_id: int,
        task_id: int,
        team_id: int,
        title: str,
        assistant_title: str,
        bot_ids: list[int],
        prompt: str,
        user_message_id: int,
        user_parent_id: int,
        assistant_message_id: int,
        assistant_parent_id: int,
        sender_user_id: int = 0,
        result: Optional[dict[str, Any]] = None,
        progress: int = 100,
    ) -> tuple[Subtask, Subtask]:
        user_subtask = self.create_user_subtask(
            db,
            user_id=user_id,
            task_id=task_id,
            team_id=team_id,
            title=title,
            bot_ids=bot_ids,
            prompt=prompt,
            message_id=user_message_id,
            parent_id=user_parent_id,
            sender_user_id=sender_user_id,
            result=result,
            progress=progress,
        )
        assistant_subtask = self.create_assistant_subtask(
            db,
            user_id=user_id,
            task_id=task_id,
            team_id=team_id,
            title=assistant_title,
            bot_ids=bot_ids,
            message_id=assistant_message_id,
            parent_id=assistant_parent_id,
        )
        return user_subtask, assistant_subtask

    def create_subtask(
        self,
        db: Session,
        *,
        user_id: int,
        task_id: int,
        team_id: int,
        title: str,
        bot_ids: list[int],
        role: SubtaskRole,
        prompt: Optional[str],
        executor_namespace: Optional[str],
        executor_name: Optional[str],
        message_id: int,
        parent_id: Optional[int],
        status: SubtaskStatus,
        progress: int,
        result: Optional[dict[str, Any]],
        error_message: Optional[str],
    ) -> Subtask:
        subtask = Subtask(
            user_id=user_id,
            task_id=task_id,
            team_id=team_id,
            title=title,
            bot_ids=bot_ids,
            role=role,
            prompt=prompt,
            executor_namespace=executor_namespace,
            executor_name=executor_name,
            message_id=message_id,
            parent_id=parent_id,
            status=status,
            progress=progress,
            result=result,
            error_message=error_message,
            completed_at=datetime.now(),
        )
        db.add(subtask)
        return subtask

    def get_by_id(
        self, db: Session, *, subtask_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.id == subtask_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        subtask = query.first()
        if subtask is not None:
            self._attach_contexts(db, [subtask])
        return subtask

    def get_basic_by_id(
        self, db: Session, *, subtask_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.id == subtask_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_basic_by_id_for_update(
        self, db: Session, *, subtask_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.id == subtask_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.with_for_update().one_or_none()

    def get_by_id_and_role(
        self,
        db: Session,
        *,
        subtask_id: int,
        role: SubtaskRole,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.id == subtask_id, Subtask.role == role)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def list_by_ids_and_role(
        self,
        db: Session,
        *,
        subtask_ids: Sequence[int],
        role: SubtaskRole,
    ) -> list[Subtask]:
        if not subtask_ids:
            return []
        return (
            db.query(Subtask)
            .filter(
                Subtask.id.in_(subtask_ids),
                Subtask.role == role,
            )
            .all()
        )

    def list_failed_details_by_ids(
        self,
        db: Session,
        *,
        subtask_ids: Sequence[int],
        limit: int,
    ) -> list[FailedSubtaskDetail]:
        if not subtask_ids or limit <= 0:
            return []
        rows = (
            db.query(Subtask, TaskResource, User.user_name)
            .join(TaskResource, TaskResource.id == Subtask.task_id)
            .outerjoin(User, User.id == Subtask.user_id)
            .filter(
                Subtask.id.in_(subtask_ids),
                Subtask.status == SubtaskStatus.FAILED,
                TaskResource.kind == "Task",
            )
            .all()
        )
        order = {subtask_id: index for index, subtask_id in enumerate(subtask_ids)}
        rows.sort(key=lambda row: order.get(row[0].id, len(order)))
        return [
            FailedSubtaskDetail(
                subtask=subtask,
                task=task,
                user_name=user_name,
            )
            for subtask, task, user_name in rows[:limit]
        ]

    def get_accessible_by_id(
        self,
        db: Session,
        *,
        subtask_id: int,
        user_id: int,
        access_store: TaskAccessStore,
    ) -> Optional[Subtask]:
        subtask = (
            db.query(Subtask)
            .filter(Subtask.id == subtask_id, Subtask.user_id == user_id)
            .first()
        )
        if subtask is not None:
            self._attach_contexts(db, [subtask])
            return subtask

        subtask = self.get_by_id(db, subtask_id=subtask_id)
        if subtask is None:
            return None
        if access_store.is_member(db, task_id=subtask.task_id, user_id=user_id):
            return subtask
        return None

    def list_by_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        access_store: TaskAccessStore,
        skip: int = 0,
        limit: int = 100,
        from_latest: bool = False,
        before_message_id: Optional[int] = None,
    ) -> list[Subtask]:
        base_query = db.query(Subtask.id).filter(Subtask.task_id == task_id)
        if not access_store.is_member(db, task_id=task_id, user_id=user_id):
            base_query = base_query.filter(Subtask.user_id == user_id)
        if before_message_id is not None:
            base_query = base_query.filter(Subtask.message_id < before_message_id)

        if from_latest:
            rows = (
                base_query.order_by(
                    Subtask.message_id.desc(),
                    Subtask.created_at.desc(),
                )
                .offset(skip)
                .limit(limit)
                .all()
            )
            subtask_ids = [row[0] for row in rows][::-1]
        else:
            rows = (
                base_query.order_by(
                    Subtask.message_id.asc(),
                    Subtask.created_at.asc(),
                )
                .offset(skip)
                .limit(limit)
                .all()
            )
            subtask_ids = [row[0] for row in rows]

        subtasks = self._load_ordered(db, subtask_ids)
        self._attach_sender_user_names(db, subtasks)
        return subtasks

    def count_by_task_for_user(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        access_store: TaskAccessStore,
    ) -> int:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        if not access_store.is_member(db, task_id=task_id, user_id=user_id):
            query = query.filter(Subtask.user_id == user_id)
        return query.count()

    def list_by_user(
        self, db: Session, *, user_id: int, skip: int = 0, limit: int = 100
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(Subtask.user_id == user_id)
            .order_by(Subtask.id.desc())
            .offset(skip)
            .limit(limit)
            .all()
        )

    def list_latest_by_task(
        self, db: Session, *, task_id: int, user_id: int, limit: int = 100
    ) -> list[Subtask]:
        rows = (
            db.query(Subtask.id)
            .filter(Subtask.task_id == task_id, Subtask.user_id == user_id)
            .order_by(Subtask.message_id.desc(), Subtask.created_at.desc())
            .limit(limit)
            .all()
        )
        return self._load_ordered(db, [row[0] for row in rows][::-1])

    def list_new_messages_since(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        last_subtask_id: Optional[int] = None,
        since: Optional[datetime] = None,
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if last_subtask_id:
            query = query.filter(Subtask.id > last_subtask_id)
        if since:
            query = query.filter(Subtask.created_at > since)

        subtasks = query.order_by(
            Subtask.message_id.asc(), Subtask.created_at.asc()
        ).all()
        self._attach_contexts(db, subtasks)
        self._attach_sender_user_names(db, subtasks)
        return subtasks

    def get_latest_for_user(
        self, db: Session, *, task_id: int, user_id: int
    ) -> Optional[Subtask]:
        return (
            db.query(Subtask)
            .filter(Subtask.task_id == task_id, Subtask.user_id == user_id)
            .order_by(Subtask.message_id.desc(), Subtask.created_at.desc())
            .first()
        )

    def get_first_by_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.id.asc()).first()

    def get_next_message_id(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> int:
        query = db.query(func.max(Subtask.message_id)).filter(
            Subtask.task_id == task_id
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        max_message_id = query.scalar()
        return int(max_message_id or 0) + 1

    def get_running_assistant_for_user(
        self, db: Session, *, task_id: int, user_id: int
    ) -> Optional[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.task_id == task_id,
                Subtask.user_id == user_id,
                Subtask.role == SubtaskRole.ASSISTANT,
                Subtask.status == SubtaskStatus.RUNNING,
            )
            .first()
        )

    def get_latest_assistant_for_user_by_statuses(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        statuses: Sequence[SubtaskStatus],
    ) -> Optional[Subtask]:
        if not statuses:
            return None
        return (
            db.query(Subtask)
            .filter(
                Subtask.task_id == task_id,
                Subtask.user_id == user_id,
                Subtask.role == SubtaskRole.ASSISTANT,
                Subtask.status.in_(statuses),
            )
            .order_by(Subtask.id.desc())
            .first()
        )

    def get_latest_assistant_by_statuses(
        self,
        db: Session,
        *,
        task_id: int,
        statuses: Sequence[SubtaskStatus],
        owner_user_id: Optional[int] = None,
        for_update: bool = False,
    ) -> Optional[Subtask]:
        if not statuses:
            return None
        query = db.query(Subtask.id).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
            Subtask.status.in_(statuses),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        query = query.order_by(Subtask.message_id.desc(), Subtask.id.desc())
        if for_update:
            row = query.with_for_update().first()
            if row is None:
                return None
            subtasks = self._load_ordered(
                db, [row[0]], include_contexts=False, for_update=True
            )
            return subtasks[0] if subtasks else None

        # LIMIT prevents MySQL from merging the narrow sort into the payload
        # query. The join reads both from the same statement snapshot.
        latest_id = query.limit(1).subquery()
        return (
            db.query(Subtask)
            .join(latest_id, Subtask.id == latest_id.c.id)
            .one_or_none()
        )

    def get_latest_running_assistant_by_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
            Subtask.status == SubtaskStatus.RUNNING,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.id.desc()).first()

    def list_by_task_unfiltered(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_ids_by_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: Optional[int] = None,
        owner_user_id: Optional[int] = None,
    ) -> list[int]:
        query = db.query(Subtask.id).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if user_id is not None:
            query = query.filter(Subtask.user_id == user_id)
        rows = query.all()
        return [int(row[0]) for row in rows]

    def list_by_task_desc(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> list[Subtask]:
        query = db.query(Subtask, Subtask.message_id).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        # This list is unbounded. Sort snapshot keys in Python so MySQL does
        # not filesort the payload, even when ORM objects are already cached.
        rows = query.all()
        rows.sort(key=lambda row: (row.message_id, row.Subtask.id), reverse=True)
        return [subtask for subtask, _ in rows]

    def list_completed_before_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        before_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id < before_message_id,
            Subtask.status == SubtaskStatus.COMPLETED,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.message_id.asc()).all()

    def get_retry_assistant(
        self,
        db: Session,
        *,
        task_id: int,
        subtask_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.id == subtask_id,
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_user_by_task_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        subtask = self.get_by_task_message_id_and_role(
            db,
            task_id=task_id,
            message_id=message_id,
            role=SubtaskRole.USER,
            owner_user_id=owner_user_id,
        )
        if subtask is not None:
            self._attach_contexts(db, [subtask])
        return subtask

    def get_user_by_task_source_message(
        self,
        db: Session,
        *,
        task_id: int,
        channel_type: str,
        channel_id: int,
        message_id: str,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        """Find a user turn by its external message identity within a task."""
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.USER,
            Subtask.result["source"]["channel_type"].as_string() == channel_type,
            Subtask.result["source"]["channel_id"].as_integer() == channel_id,
            Subtask.result["source"]["message_id"].as_string() == message_id,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def get_first_user_before_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        before_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.USER,
            Subtask.message_id < before_message_id,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.message_id.asc(), Subtask.id.asc()).first()

    def get_by_task_message_id_and_role(
        self,
        db: Session,
        *,
        task_id: int,
        message_id: int,
        role: SubtaskRole,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id == message_id,
            Subtask.role == role,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def list_by_task_message_id_and_role(
        self,
        db: Session,
        *,
        task_id: int,
        message_id: int,
        role: SubtaskRole,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id == message_id,
            Subtask.role == role,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def get_by_task_parent_id_and_role(
        self,
        db: Session,
        *,
        task_id: int,
        parent_id: int,
        role: SubtaskRole,
        owner_user_id: Optional[int] = None,
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.parent_id == parent_id,
            Subtask.role == role,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first()

    def list_assistant_by_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: Optional[int] = None,
        include_contexts: bool = True,
    ) -> list[Subtask]:
        query = db.query(Subtask.id).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        rows = query.order_by(Subtask.message_id.asc()).all()
        return self._load_ordered(
            db, [row[0] for row in rows], include_contexts=include_contexts
        )

    def list_recent_executor_sessions_by_task(
        self,
        db: Session,
        *,
        task_id: int,
        owner_user_id: int,
        bot_ids: Optional[Sequence[int]] = None,
    ) -> list[dict[str, Any]]:
        query = self._filter_owner_user_id(
            db.query(Subtask.id).filter(
                Subtask.task_id == task_id,
                Subtask.role == SubtaskRole.ASSISTANT,
            ),
            owner_user_id=owner_user_id,
        )
        return load_recent_executor_sessions(db, Subtask, query, bot_ids)

    def has_executor_session_by_task(
        self, db: Session, *, task_id: int, owner_user_id: int
    ) -> bool:
        query = self._filter_owner_user_id(
            db.query(Subtask.id).filter(
                Subtask.task_id == task_id,
                Subtask.role == SubtaskRole.ASSISTANT,
                session_evidence_predicate(db, Subtask),
            ),
            owner_user_id=owner_user_id,
        )
        return query.first() is not None

    def list_after_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        after_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id > after_message_id,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        subtasks = query.order_by(Subtask.message_id.asc()).all()
        self._attach_sender_user_names(db, subtasks)
        return subtasks

    def get_latest_by_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(
            Subtask.message_id.desc(), Subtask.created_at.desc()
        ).first()

    def list_by_task_ordered(
        self,
        db: Session,
        *,
        task_id: int,
        message_ids: Optional[Sequence[int]] = None,
        exclude_subtask_ids: Optional[Sequence[int]] = None,
        exclude_deleted: bool = False,
        order_by: Literal["id", "message_id", "created_at"] = "message_id",
        owner_user_id: Optional[int] = None,
        recent_limit: Optional[int] = None,
        statuses: Optional[Sequence[SubtaskStatus]] = None,
        roles: Optional[Sequence[SubtaskRole]] = None,
        before_message_id: Optional[int] = None,
        summary_checkpoint_only: bool = False,
    ) -> list[Subtask]:
        query = db.query(Subtask.id).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if summary_checkpoint_only:
            query = query.filter(summary_checkpoint_predicate(db, Subtask))
        if before_message_id is not None:
            query = query.filter(Subtask.message_id < before_message_id)
        if message_ids is not None:
            if not message_ids:
                return []
            query = query.filter(Subtask.message_id.in_(message_ids))
        if exclude_subtask_ids:
            query = query.filter(Subtask.id.notin_(exclude_subtask_ids))
        if exclude_deleted:
            query = query.filter(Subtask.status != SubtaskStatus.DELETE)
        if statuses is not None:
            if not statuses:
                return []
            query = query.filter(Subtask.status.in_(statuses))
        if roles is not None:
            if not roles:
                return []
            query = query.filter(Subtask.role.in_(roles))
        order_columns = self._history_order_columns(Subtask, order_by)
        if recent_limit is not None:
            if recent_limit <= 0:
                return []
            rows = (
                query.order_by(*(column.desc() for column in order_columns))
                .limit(recent_limit)
                .all()
            )
            subtask_ids = [row[0] for row in rows][::-1]
        else:
            rows = query.order_by(*(column.asc() for column in order_columns)).all()
            subtask_ids = [row[0] for row in rows]
        subtasks = self._load_ordered(db, subtask_ids)
        self._attach_sender_user_names(db, subtasks)
        return subtasks

    def list_history_window(
        self,
        db: Session,
        *,
        tasks: Sequence[HistoryTaskWindow],
        limit: int,
        statuses: Optional[Sequence[SubtaskStatus]] = None,
        roles: Optional[Sequence[SubtaskRole]] = None,
        after_message_id: Optional[int] = None,
        summary_checkpoint_only: bool = False,
    ) -> list[Subtask]:
        if limit <= 0:
            return []
        queries = []
        for task in tasks:
            query = self._filter_owner_user_id(
                db.query(Subtask.id).filter(Subtask.task_id == task.task_id),
                owner_user_id=task.owner_user_id,
            )
            queries.append((Subtask, filter_history_window(query, Subtask, task)))
        subtasks = load_history_window(
            db,
            queries=queries,
            limit=limit,
            load_payloads=lambda session, model, ids: self._load_ordered(session, ids),
            statuses=statuses,
            roles=roles,
            after_message_id=after_message_id,
            summary_checkpoint_only=summary_checkpoint_only,
        )
        self._attach_sender_user_names(db, subtasks)
        return subtasks

    @staticmethod
    def _history_order_columns(
        model: Any, order_by: Literal["id", "message_id", "created_at"]
    ) -> tuple[Any, ...]:
        """Use the same deterministic ordering for full and bounded history."""
        if order_by == "id":
            return (model.id,)
        if order_by == "created_at":
            return (model.created_at, model.id)
        return (model.message_id, model.created_at, model.id)

    def list_recent_by_task_ids(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        limit: int,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        if not task_ids:
            return []
        query = db.query(Subtask).filter(Subtask.task_id.in_(task_ids))
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.updated_at.desc()).limit(limit).all()

    def search_task_ids_by_content(
        self,
        db: Session,
        *,
        task_ids: Sequence[int],
        keyword: str,
        owner_user_id: Optional[int] = None,
    ) -> set[int]:
        if not task_ids:
            return set()
        like_pattern = f"%{keyword}%"
        query = (
            db.query(Subtask.task_id)
            .filter(Subtask.task_id.in_(task_ids))
            .filter(
                or_(
                    Subtask.prompt.ilike(like_pattern),
                    Subtask.error_message.ilike(like_pattern),
                    cast(Subtask.result, String).ilike(like_pattern),
                )
            )
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        rows = query.distinct().all()
        return {int(row[0]) for row in rows}

    def list_by_task_for_user_ordered(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(Subtask.task_id == task_id, Subtask.user_id == user_id)
            .order_by(Subtask.message_id.asc())
            .all()
        )

    def list_by_task_status(
        self,
        db: Session,
        *,
        task_id: int,
        status: SubtaskStatus,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.status == status,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_by_task_statuses(
        self,
        db: Session,
        *,
        task_id: int,
        statuses: Sequence[SubtaskStatus],
        owner_user_id: Optional[int] = None,
        limit: Optional[int] = None,
    ) -> list[Subtask]:
        if not statuses:
            return []
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.status.in_(statuses),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if limit is not None:
            query = query.limit(max(0, limit))
        return query.all()

    def list_not_executor_deleted_by_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.executor_deleted_at == False,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_history_by_task_statuses(
        self,
        db: Session,
        *,
        task_id: int,
        statuses: Sequence[SubtaskStatus],
        before_message_id: Optional[int] = None,
        limit: Optional[int] = None,
        owner_user_id: Optional[int] = None,
    ) -> list[Subtask]:
        if not statuses:
            return []
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.status.in_(statuses),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        if before_message_id:
            query = query.filter(Subtask.message_id < before_message_id)
        if limit:
            subtasks = query.order_by(Subtask.message_id.desc()).limit(limit).all()
            return list(reversed(subtasks))
        return query.order_by(Subtask.message_id.asc()).all()

    def get_latest_device_executor_for_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.executor_name.like("device-%"),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.id.desc()).first()

    def get_latest_active_executor_for_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> Optional[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.executor_name.isnot(None),
            Subtask.executor_name != "",
            Subtask.executor_deleted_at == False,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.order_by(Subtask.id.desc()).first()

    def list_running_device_subtasks(self, db: Session) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.status == SubtaskStatus.RUNNING,
                Subtask.executor_name.like("device-%"),
            )
            .all()
        )

    def list_running_by_executor_name(
        self, db: Session, *, executor_name: str
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.executor_name == executor_name,
                Subtask.status == SubtaskStatus.RUNNING,
            )
            .all()
        )

    def has_active_by_executor_names(
        self, db: Session, *, user_id: int, executor_names: list[str]
    ) -> bool:
        return (
            db.query(Subtask.id)
            .filter(
                Subtask.user_id == user_id,
                Subtask.executor_name.in_(executor_names),
                Subtask.status.in_([SubtaskStatus.PENDING, SubtaskStatus.RUNNING]),
            )
            .first()
            is not None
        )

    def list_by_executor_ref(
        self, db: Session, *, executor_namespace: str, executor_name: str
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.executor_namespace == executor_namespace,
                Subtask.executor_name == executor_name,
            )
            .all()
        )

    def list_running(self, db: Session) -> list[Subtask]:
        return db.query(Subtask).filter(Subtask.status == SubtaskStatus.RUNNING).all()

    def list_running_since(
        self, db: Session, *, created_after: datetime
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.status == SubtaskStatus.RUNNING,
                Subtask.created_at >= created_after,
            )
            .all()
        )

    def list_stalled_running_assistant_subtasks(
        self,
        db: Session,
        *,
        cutoff: datetime,
        max_age_cutoff: datetime,
        limit: int,
        after_updated_at: datetime | None = None,
        after_subtask_id: int | None = None,
    ) -> list[StalledRunningSubtask]:
        """Find recent RUNNING assistant subtasks silent since ``cutoff``.

        ``created_at`` is indexed, so the bounded recent window keeps this a
        range scan instead of filtering every RUNNING row.
        """
        query = (
            db.query(
                Subtask.task_id,
                Subtask.id,
                TaskResource.user_id,
                Subtask.executor_name,
                Subtask.executor_namespace,
                Subtask.updated_at,
            )
            .join(TaskResource, TaskResource.id == Subtask.task_id)
            .filter(
                Subtask.role == SubtaskRole.ASSISTANT,
                Subtask.status == SubtaskStatus.RUNNING,
                Subtask.updated_at <= cutoff,
                Subtask.created_at >= max_age_cutoff,
                TaskResource.is_active != TaskResource.STATE_DELETED,
            )
        )
        if after_updated_at is not None and after_subtask_id is not None:
            query = query.filter(
                or_(
                    Subtask.updated_at > after_updated_at,
                    (Subtask.updated_at == after_updated_at)
                    & (Subtask.id > after_subtask_id),
                )
            )
        rows = (
            query.order_by(Subtask.updated_at.asc(), Subtask.id.asc())
            .limit(limit)
            .all()
        )
        return [
            StalledRunningSubtask(
                task_id=row[0],
                subtask_id=row[1],
                owner_user_id=row[2],
                executor_name=(row[3] or "").strip(),
                executor_namespace=(row[4] or "").strip(),
                updated_at=row[5],
            )
            for row in rows
        ]

    def list_session_task_ids(self, db: Session, *, skip: int, limit: int) -> list[int]:
        rows = (
            db.query(Subtask.task_id)
            .filter(Subtask.status != SubtaskStatus.DELETE)
            .group_by(Subtask.task_id)
            .order_by(func.max(Subtask.id).desc())
            .offset(skip)
            .limit(limit)
            .all()
        )
        return [row[0] for row in rows]

    def get_cleanup_cursor_recent_start_reference(
        self, db: Session, *, recent_threshold: datetime
    ) -> Optional[Subtask]:
        return (
            db.query(Subtask)
            .filter(Subtask.created_at >= recent_threshold)
            .order_by(Subtask.created_at.asc(), Subtask.id.asc())
            .first()
        )

    def get_cleanup_cursor_latest_reference(self, db: Session) -> Optional[Subtask]:
        return db.query(Subtask).order_by(Subtask.id.desc()).first()

    def list_runtime_cleanup_subtasks(self, db: Session) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.executor_name.isnot(None),
                Subtask.executor_name != "",
                Subtask.executor_deleted_at == False,
            )
            .order_by(Subtask.updated_at.asc(), Subtask.id.asc())
            .all()
        )

    def scan_cleanup_candidate_subtasks(
        self, db: Session, *, last_id: int, cutoff: datetime, limit: int
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.id > last_id,
                Subtask.created_at <= cutoff,
            )
            .order_by(Subtask.id.asc())
            .limit(limit)
            .all()
        )

    def scan_cleanup_lookback_subtasks(
        self,
        db: Session,
        *,
        lookback_start: datetime,
        cutoff: datetime,
        limit: int,
    ) -> list[Subtask]:
        return (
            db.query(Subtask)
            .filter(
                Subtask.status.in_(
                    [
                        SubtaskStatus.PENDING,
                        SubtaskStatus.COMPLETED,
                        SubtaskStatus.FAILED,
                        SubtaskStatus.CANCELLED,
                    ]
                ),
                Subtask.created_at > lookback_start,
                Subtask.created_at <= cutoff,
                Subtask.executor_name.isnot(None),
                Subtask.executor_name != "",
                Subtask.executor_deleted_at == False,
            )
            .order_by(Subtask.created_at.asc(), Subtask.id.asc())
            .limit(limit)
            .all()
        )

    def list_cleanup_subtasks_for_task(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> list[Subtask]:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.executor_name.isnot(None),
            Subtask.executor_name != "",
            Subtask.executor_deleted_at == False,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.all()

    def list_cleanup_subtasks_for_executors(
        self, db: Session, *, executors: list[tuple[str, str]]
    ) -> list[Subtask]:
        """Load undeleted subtasks for (namespace, name) executor keys.

        Namespaces are normalized with an empty-string fallback so rows with a
        NULL executor_namespace still match their executor group.
        """
        if not executors:
            return []
        normalized_namespace = func.coalesce(Subtask.executor_namespace, "")
        executor_filter = or_(
            *[
                (normalized_namespace == namespace) & (Subtask.executor_name == name)
                for namespace, name in executors
            ]
        )
        return (
            db.query(Subtask)
            .filter(
                Subtask.executor_name.isnot(None),
                Subtask.executor_name != "",
                Subtask.executor_deleted_at == False,
                executor_filter,
            )
            .all()
        )

    def update_status(
        self,
        db: Session,
        *,
        subtask: Subtask,
        status: SubtaskStatus,
        completed_at: Optional[datetime] = None,
    ) -> Subtask:
        subtask.status = status
        subtask.updated_at = datetime.now()
        if completed_at is not None:
            subtask.completed_at = completed_at
        return subtask

    def update_result(self, db: Session, *, subtask: Subtask, result: Any) -> Subtask:
        subtask.result = result
        subtask.updated_at = datetime.now()
        flag_modified(subtask, "result")
        return subtask

    def update_error(
        self, db: Session, *, subtask: Subtask, error_message: str
    ) -> Subtask:
        subtask.error_message = error_message
        subtask.updated_at = datetime.now()
        return subtask

    def update_executor_info(
        self,
        db: Session,
        *,
        subtask: Subtask,
        executor_namespace: str,
        executor_name: str,
    ) -> Subtask:
        subtask.executor_namespace = executor_namespace
        subtask.executor_name = executor_name
        subtask.updated_at = datetime.now()
        return subtask

    def update_progress(
        self, db: Session, *, subtask: Subtask, progress: int
    ) -> Subtask:
        subtask.progress = progress
        subtask.updated_at = datetime.now()
        return subtask

    def update_fields(self, db: Session, *, subtask: Subtask, **fields: Any) -> Subtask:
        for field, value in fields.items():
            setattr(subtask, field, value)
        subtask.updated_at = datetime.now()
        if "result" in fields:
            flag_modified(subtask, "result")
        return subtask

    def update_fields_if_status(
        self,
        db: Session,
        *,
        subtask: Subtask,
        from_status: SubtaskStatus | tuple[SubtaskStatus, ...],
        **fields: Any,
    ) -> bool:
        """Update fields only while the subtask still has ``from_status``.

        Returns True when exactly one row was updated. Callers use this to
        avoid overwriting a concurrent completion or cancellation with a stale
        terminal event.
        """
        values: dict[Any, Any] = {
            getattr(Subtask, field): value for field, value in fields.items()
        }
        values[Subtask.updated_at] = datetime.now()
        statuses = from_status if isinstance(from_status, tuple) else (from_status,)
        updated = (
            db.query(Subtask)
            .filter(Subtask.id == subtask.id, Subtask.status.in_(statuses))
            .update(values, synchronize_session=False)
        )
        return updated == 1

    def transition_status(
        self,
        db: Session,
        *,
        subtask_id: int,
        task_id: int,
        owner_user_id: int,
        role: SubtaskRole,
        from_status: SubtaskStatus,
        to_status: SubtaskStatus,
        progress: Optional[int] = None,
        completed_at: Optional[datetime] = None,
    ) -> bool:
        """Atomically transition one exact subtask from its expected status."""

        fields: dict[Any, Any] = {
            Subtask.status: to_status,
            Subtask.updated_at: datetime.now(),
        }
        if progress is not None:
            fields[Subtask.progress] = progress
        if completed_at is not None:
            fields[Subtask.completed_at] = completed_at
        updated = (
            db.query(Subtask)
            .filter(
                Subtask.id == subtask_id,
                Subtask.task_id == task_id,
                Subtask.user_id == owner_user_id,
                Subtask.role == role,
                Subtask.status == from_status,
            )
            .update(fields, synchronize_session=False)
        )
        return updated == 1

    def has_running_assistant(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> bool:
        query = db.query(Subtask.id).filter(
            Subtask.task_id == task_id,
            Subtask.role == SubtaskRole.ASSISTANT,
            Subtask.status.in_([SubtaskStatus.PENDING, SubtaskStatus.RUNNING]),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        return query.first() is not None

    def mark_executor_deleted(
        self, db: Session, *, executor_namespace: str, executor_name: str
    ) -> int:
        return (
            db.query(Subtask)
            .filter(
                Subtask.executor_namespace == executor_namespace,
                Subtask.executor_name == executor_name,
            )
            .update(
                {
                    Subtask.executor_deleted_at: True,
                    Subtask.updated_at: datetime.now(),
                },
                synchronize_session=False,
            )
        )

    def mark_executor_deleted_by_ids(
        self, db: Session, *, subtask_ids: Sequence[int]
    ) -> int:
        if not subtask_ids:
            return 0
        return (
            db.query(Subtask)
            .filter(
                Subtask.id.in_(subtask_ids),
                Subtask.executor_deleted_at == False,
            )
            .update(
                {
                    Subtask.executor_deleted_at: True,
                    Subtask.updated_at: datetime.now(),
                },
                synchronize_session=False,
            )
        )

    def mark_task_subtasks_deleted(
        self, db: Session, *, task_id: int, owner_user_id: Optional[int] = None
    ) -> int:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        self._queue_bulk_status_metrics(db, query, status=SubtaskStatus.DELETE)
        return query.update(
            {
                Subtask.executor_deleted_at: True,
                Subtask.status: SubtaskStatus.DELETE,
                Subtask.updated_at: datetime.now(),
            },
            synchronize_session="fetch",
        )

    def mark_task_messages_status(
        self,
        db: Session,
        *,
        task_id: int,
        status: SubtaskStatus,
        owner_user_id: Optional[int] = None,
    ) -> int:
        query = db.query(Subtask).filter(Subtask.task_id == task_id)
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        self._queue_bulk_status_metrics(db, query, status=status)
        return query.update(
            {
                Subtask.status: status,
                Subtask.updated_at: datetime.now(),
            },
            synchronize_session=False,
        )

    def mark_task_subtasks_by_statuses(
        self,
        db: Session,
        *,
        task_id: int,
        from_statuses: Sequence[SubtaskStatus],
        to_status: SubtaskStatus,
        progress: Optional[int] = None,
        completed_at: Optional[datetime] = None,
        owner_user_id: Optional[int] = None,
    ) -> int:
        if not from_statuses:
            return 0
        values: dict[Any, Any] = {
            Subtask.status: to_status,
            Subtask.updated_at: datetime.now(),
        }
        if progress is not None:
            values[Subtask.progress] = progress
        if completed_at is not None:
            values[Subtask.completed_at] = completed_at
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.status.in_(from_statuses),
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        self._queue_bulk_status_metrics(db, query, status=to_status)
        return query.update(values, synchronize_session="fetch")

    def delete(self, db: Session, *, subtask: Subtask) -> None:
        self._cleanup_contexts(db, subtask_ids=[subtask.id])
        db.delete(subtask)

    def delete_from_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        from_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> int:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id >= from_message_id,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        subtasks = query.all()
        return self._delete_subtasks(db, subtasks)

    def delete_after_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        after_message_id: int,
        owner_user_id: Optional[int] = None,
    ) -> int:
        query = db.query(Subtask).filter(
            Subtask.task_id == task_id,
            Subtask.message_id > after_message_id,
        )
        query = self._filter_owner_user_id(query, owner_user_id=owner_user_id)
        subtasks = query.all()
        return self._delete_subtasks(db, subtasks)

    def _load_ordered(
        self,
        db: Session,
        subtask_ids: list[int],
        *,
        include_contexts: bool = True,
        for_update: bool = False,
    ) -> list[Subtask]:
        if not subtask_ids:
            return []
        query = db.query(Subtask).options(
            undefer(Subtask.prompt),
            undefer(Subtask.result),
            undefer(Subtask.error_message),
        )
        if for_update:
            query = query.populate_existing().with_for_update()
        subtasks = query.filter(Subtask.id.in_(subtask_ids)).all()
        if include_contexts:
            self._attach_contexts(db, subtasks)
        id_to_subtask = {subtask.id: subtask for subtask in subtasks}
        return [
            id_to_subtask[subtask_id]
            for subtask_id in subtask_ids
            if subtask_id in id_to_subtask
        ]

    def _attach_contexts(self, db: Session, subtasks: list[Subtask]) -> None:
        if not subtasks:
            return

        # Ordinary attachments are also consumed by DOCX export. Fetch their
        # bytes in the same batch and leave snapshot bodies unloaded.
        attachment_data = case(
            (
                SubtaskContext.context_type
                == ContextType.REMOTE_WORKSPACE_ARTIFACT.value,
                None,
            ),
            else_=SubtaskContext.binary_data,
        ).label("attachment_data")
        rows = (
            db.query(SubtaskContext, attachment_data)
            .options(defer(SubtaskContext.binary_data))
            .filter(SubtaskContext.subtask_id.in_([subtask.id for subtask in subtasks]))
        )
        contexts_by_subtask_id: dict[int, list[SubtaskContext]] = {}
        for context, data in rows:
            # Keep any value already loaded or modified in this session.
            if data is not None and "binary_data" in inspect(context).unloaded:
                set_committed_value(context, "binary_data", data)
            contexts_by_subtask_id.setdefault(context.subtask_id, []).append(context)

        for subtask in subtasks:
            # Preserve context order without asking MySQL to sort binary rows.
            contexts = sorted(
                contexts_by_subtask_id.get(subtask.id, []),
                key=lambda context: context.id,
            )
            if isinstance(subtask, Subtask):
                set_committed_value(subtask, "contexts", contexts)
            else:
                subtask.contexts = contexts

    def _delete_subtasks(self, db: Session, subtasks: list[Subtask]) -> int:
        if not subtasks:
            return 0
        subtask_ids = [subtask.id for subtask in subtasks]
        self._cleanup_contexts(db, subtask_ids=subtask_ids)
        for subtask in subtasks:
            db.delete(subtask)
        return len(subtasks)

    def _attach_sender_user_names(self, db: Session, subtasks: list[Subtask]) -> None:
        sender_ids = {
            subtask.sender_user_id
            for subtask in subtasks
            if subtask.sender_user_id and subtask.sender_user_id > 0
        }
        if not sender_ids:
            return

        users = db.query(User).filter(User.id.in_(sender_ids)).all()
        user_name_map = {user.id: user.user_name for user in users}
        for subtask in subtasks:
            if subtask.sender_user_id in user_name_map:
                subtask.sender_user_name = user_name_map[subtask.sender_user_id]

    def _cleanup_contexts(self, db: Session, *, subtask_ids: list[int]) -> None:
        db.query(SubtaskContext).filter(
            SubtaskContext.subtask_id.in_(subtask_ids),
            SubtaskContext.context_type == ContextType.ATTACHMENT.value,
        ).update({"subtask_id": 0}, synchronize_session=False)

        db.query(SubtaskContext).filter(
            SubtaskContext.subtask_id.in_(subtask_ids),
            SubtaskContext.context_type != ContextType.ATTACHMENT.value,
        ).delete(synchronize_session="fetch")
