# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Retained in-process Artifact dispatcher, outside the UDS launch path."""

import asyncio
import logging

from app.services.execution import execution_dispatcher
from app.services.execution.emitters import SSEResultEmitter
from shared.models.execution import ExecutionRequest

logger = logging.getLogger(__name__)
_running_artifact_tasks: set[asyncio.Task] = set()


class LegacyArtifactDispatch:
    def _schedule_execution(self, request: ExecutionRequest) -> None:
        task = asyncio.create_task(
            self._dispatch_and_drain(request),
            name=f"knowledge-artifact-{request.task_id}",
        )
        _running_artifact_tasks.add(task)
        task.add_done_callback(_running_artifact_tasks.discard)

    @staticmethod
    async def _dispatch_and_drain(request: ExecutionRequest) -> None:
        emitter = SSEResultEmitter(
            task_id=request.task_id,
            subtask_id=request.subtask_id,
        )
        dispatch_task = asyncio.create_task(
            execution_dispatcher.dispatch(request, emitter=emitter)
        )
        collect_task = asyncio.create_task(emitter.collect())
        dispatch_result, collect_result = await asyncio.gather(
            dispatch_task,
            collect_task,
            return_exceptions=True,
        )
        if isinstance(dispatch_result, BaseException):
            logger.error(
                "Artifact execution failed: task_id=%s, subtask_id=%s, error=%s",
                request.task_id,
                request.subtask_id,
                dispatch_result,
            )
        if isinstance(collect_result, BaseException):
            logger.error(
                "Artifact result collection failed: task_id=%s, subtask_id=%s, error=%s",
                request.task_id,
                request.subtask_id,
                collect_result,
            )
