# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Task ownership predicates for project automations."""

from sqlalchemy import exists
from sqlalchemy.sql.expression import Exists

from app.models.delivery import ProjectAutomationRun
from app.models.task import TaskResource


def managed_task_exists(project_id: str) -> Exists:
    """Match only the Task created by this run, excluding bound continuations."""
    run = ProjectAutomationRun
    labels = TaskResource.json["metadata", "labels"]
    return exists().where(
        TaskResource.id == run.backend_task_id,
        TaskResource.user_id == run.created_by_user_id,
        labels["source"].as_string() == "project_automation",
        labels["projectAutomationRunId"].as_string() == run.id,
        labels["weworkSpaceProjectId"].as_string() == project_id,
    )
