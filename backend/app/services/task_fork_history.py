# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Fork-aware task history resolution."""

from dataclasses import dataclass
from typing import Any, Optional, Sequence

from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.schemas.kind import Task
from app.stores.tasks import subtask_store, task_store
from app.stores.tasks.history_window import HistoryCursor, HistoryTaskWindow

MAX_FORK_DEPTH = 50


@dataclass(frozen=True)
class ForkHistoryItem:
    """A subtask plus the fork origin metadata needed by response views."""

    subtask: Subtask
    inherited: bool
    origin_task_id: int
    origin_subtask_id: int


@dataclass(frozen=True)
class ForkLineageNode:
    """One task in a fork chain and the inherited cutoff applied to it."""

    task: TaskResource
    inherited_cutoff: Optional[int]


class TaskForkHistoryResolver:
    """Resolve task history across task-level fork chains."""

    def resolve_for_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        before_message_id: Optional[int] = None,
        after_message_id: Optional[int] = None,
        limit: Optional[int] = None,
        current_task: Optional[TaskResource] = None,
        statuses: Optional[Sequence[SubtaskStatus]] = None,
        roles: Optional[Sequence[SubtaskRole]] = None,
        summary_checkpoint_only: bool = False,
        cursor: Optional[HistoryCursor] = None,
    ) -> list[ForkHistoryItem]:
        if limit is not None and limit <= 0:
            limit = None
        if cursor is not None and limit is None:
            raise ValueError("A history cursor requires a bounded window")

        lineage = self.resolve_lineage(
            db,
            task_id=task_id,
            user_id=user_id,
            current_task=current_task,
        )
        items: list[ForkHistoryItem] = []
        current_task_id = lineage[-1].task.id if lineage else task_id
        if limit is not None:
            windows = [
                HistoryTaskWindow(
                    task_id=node.task.id,
                    owner_user_id=node.task.user_id,
                    before_message_id=self._node_before(
                        before_message_id, node.inherited_cutoff
                    ),
                    cursor=cursor,
                )
                for node in lineage
                if node.task.id is not None
            ]
            return [
                ForkHistoryItem(
                    subtask=subtask,
                    inherited=subtask.task_id != current_task_id,
                    origin_task_id=subtask.task_id,
                    origin_subtask_id=subtask.id,
                )
                for subtask in subtask_store.list_history_window(
                    db,
                    tasks=windows,
                    limit=limit,
                    statuses=statuses,
                    roles=roles,
                    after_message_id=after_message_id,
                    summary_checkpoint_only=summary_checkpoint_only,
                )
            ]

        for node in lineage:
            if node.task.id is None:
                continue
            node_before_message_id = self._node_before(
                before_message_id, node.inherited_cutoff
            )
            subtasks = subtask_store.list_by_task_ordered(
                db,
                task_id=node.task.id,
                owner_user_id=node.task.user_id,
                recent_limit=limit,
                statuses=statuses,
                roles=roles,
                before_message_id=node_before_message_id,
                summary_checkpoint_only=summary_checkpoint_only,
            )
            for subtask in subtasks:
                if (
                    node.inherited_cutoff is not None
                    and subtask.message_id > node.inherited_cutoff
                ):
                    continue
                if (
                    before_message_id is not None
                    and subtask.message_id >= before_message_id
                ):
                    continue
                if (
                    after_message_id is not None
                    and subtask.message_id <= after_message_id
                ):
                    continue
                items.append(
                    ForkHistoryItem(
                        subtask=subtask,
                        inherited=node.task.id != current_task_id,
                        origin_task_id=node.task.id,
                        origin_subtask_id=subtask.id,
                    )
                )

        items.sort(
            key=lambda item: (
                item.subtask.message_id,
                item.subtask.created_at,
                item.subtask.id,
            )
        )
        return items

    @staticmethod
    def _node_before(before: Optional[int], cutoff: Optional[int]) -> Optional[int]:
        if cutoff is None:
            return before
        return cutoff + 1 if before is None else min(before, cutoff + 1)

    def resolve_lineage(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        current_task: Optional[TaskResource] = None,
    ) -> list[ForkLineageNode]:
        nodes_reversed: list[ForkLineageNode] = []
        seen: set[int] = set()
        current_task_id = task_id
        inherited_cutoff: Optional[int] = None

        for depth in range(MAX_FORK_DEPTH):
            if current_task_id in seen:
                raise ValueError(
                    f"Task fork history cycle detected at task {current_task_id}"
                )
            seen.add(current_task_id)

            task = self._lineage_task(
                db,
                task_id=current_task_id,
                user_id=user_id,
                current_task=current_task,
                depth=depth,
            )
            if task is None or task.json is None:
                raise ValueError(
                    f"Task {current_task_id} not found while resolving fork history"
                )

            nodes_reversed.append(
                ForkLineageNode(task=task, inherited_cutoff=inherited_cutoff)
            )
            fork = self._fork_spec(task.json)
            if fork is None:
                break

            current_task_id = fork.sourceTaskId
            inherited_cutoff = fork.afterMessageId
        else:
            raise ValueError(f"Task fork history exceeds max depth {MAX_FORK_DEPTH}")

        return list(reversed(nodes_reversed))

    def _lineage_task(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        current_task: Optional[TaskResource],
        depth: int,
    ) -> Optional[TaskResource]:
        if depth == 0 and current_task is not None and current_task.id == task_id:
            return current_task
        owner_user_id = user_id if depth == 0 else None
        return task_store.get_by_id(
            db,
            task_id=task_id,
            owner_user_id=owner_user_id,
        )

    def _fork_spec(self, task_json: Any):
        if not isinstance(task_json, dict):
            return None
        try:
            task_crd = Task.model_validate(task_json)
        except ValidationError:
            return None
        return task_crd.spec.fork

    def get_inherited_max_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        current_task: Optional[TaskResource] = None,
    ) -> int:
        task = (
            current_task
            if current_task is not None and current_task.id == task_id
            else task_store.get_by_id(db, task_id=task_id, owner_user_id=user_id)
        )
        if task is None or task.json is None:
            return 0
        fork = self._fork_spec(task.json)
        return fork.afterMessageId if fork else 0

    def get_next_message_id(
        self,
        db: Session,
        *,
        task_id: int,
        user_id: int,
        current_task: Optional[TaskResource] = None,
    ) -> int:
        local_next = subtask_store.get_next_message_id(
            db,
            task_id=task_id,
            owner_user_id=user_id,
        )
        inherited_next = (
            self.get_inherited_max_message_id(
                db,
                task_id=task_id,
                user_id=user_id,
                current_task=current_task,
            )
            + 1
        )
        return max(local_next, inherited_next)


task_fork_history_resolver = TaskForkHistoryResolver()
