# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Select MCP Issue automations and capture native events in the Issue transaction."""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.delivery import (
    CloudProject,
    ProjectAutomationRule,
    ProjectIncomingEvent,
)
from app.models.user import User
from app.schemas.delivery import LoopItemCreate, LoopItemResponse
from app.services.loop_items.provider_router import loop_item_provider_router
from app.services.project_automation_domain import ProjectAutomationEvent
from app.services.project_automations import project_automation_processor
from app.services.project_incoming_hooks import project_incoming_hook_service
from app.services.project_internal_events import feedback_revision, rule_subscription_id

from .protocol import failure


def _has_creation_target(project: CloudProject, values: LoopItemCreate) -> bool:
    # Explicit assignments already dispatch inside the Issue transaction.
    # An implicit creator assignment and runner/model preferences do not.
    if (
        values.assignment_pending
        or values.personal_task
        or values.assignee_user_id is not None
        or values.assignee_agent_id
        or values.assignee_group_id
        or values.assignee_team_id is not None
    ):
        return True
    if values.workflow is not None:
        return (
            values.workflow.stage_mode == "dag"
            or values.workflow.advancement_policy == "ai"
        )
    if values.parent_id is not None:
        return False
    workflow = (project.metadata_json or {}).get("workflow_definition")
    return isinstance(workflow, dict) and (
        workflow.get("stage_mode") == "dag"
        or workflow.get("advancement_policy") == "ai"
        # ProjectWorkflowDefinition infers DAG mode for legacy definitions.
        or ("stage_mode" not in workflow and bool(workflow.get("nodes")))
    )


def _feedback_revision(
    rule: ProjectAutomationRule, values: LoopItemCreate, raw_tags: object
) -> str | None:
    """Capture only the original grant. Rust rechecks authority on delivery."""
    revision = feedback_revision(rule)
    if not revision or not isinstance(raw_tags, list):
        return None
    if {"automation", "feedback-candidate"}.intersection(values.tags):
        return None
    # LoopItemCreate trims and deduplicates tags. Preserve evidence that the
    # supplied classification was ambiguous before normalization.
    seen: set[str] = set()
    for raw in raw_tags:
        if not isinstance(raw, str):
            return None
        tag = raw.strip()
        if tag.startswith("feedback:"):
            if tag in seen:
                return None
            seen.add(tag)
    return revision


def _creation_event(
    project: CloudProject, user_id: int, values: LoopItemCreate
) -> ProjectAutomationEvent:
    provider = project.task_provider
    return ProjectAutomationEvent(
        event_type="task.created",
        project_id=str(project.id),
        subject_id="",
        # Match Rust's creation event before the provider writes the Issue.
        source="wework" if provider == "local" else provider,
        actor_user_id=user_id,
        payload={"tags": values.tags, "priority": values.priority},
    )


def _selected_rule(
    values: LoopItemCreate, rules: list[ProjectAutomationRule]
) -> ProjectAutomationRule | None:
    if values.automation_rule_id and (
        not rules or rules[0].id != values.automation_rule_id
    ):
        raise failure(
            "automation_selection_stale",
            "The selected automation no longer matches this Issue. Preview without automation_rule_id.",
            409,
        )
    if len(rules) > 1:
        raise HTTPException(
            409,
            {
                "code": "automation_selection_required",
                "message": "Multiple automations match. Choose one item.automation_rule_id.",
                "candidates": [{"id": rule.id, "name": rule.title} for rule in rules],
            },
        )
    return rules[0] if rules else None


def select_creation_rule(
    db: Session,
    project: CloudProject,
    user_id: int,
    values: LoopItemCreate,
    *,
    preview: bool,
) -> ProjectAutomationRule | None:
    rules: list[ProjectAutomationRule] = []
    if not _has_creation_target(project, values):
        rules = project_automation_processor.matching_rules(
            db,
            _creation_event(project, user_id, values),
            automation_id=values.automation_rule_id,
            creation="preview" if preview else "insert",
        )
    return _selected_rule(values, rules)


class CreationPreview:
    """Request-local candidates for one authorized project. Never used for writes."""

    def __init__(self, project: CloudProject) -> None:
        self._project = project
        self._by_id: dict[str, set[int]] = defaultdict(set)
        self._by_priority: dict[str, dict[str | None, set[int]]] = {}
        self._rules: dict[int, list[ProjectAutomationRule]] | None = None

    def register(self, index: int, values: LoopItemCreate) -> bool:
        """Index the bounded input batch, skipping entries with a creation target."""
        if _has_creation_target(self._project, values):
            _selected_rule(values, [])
            return False
        if values.automation_rule_id:
            self._by_id[values.automation_rule_id].add(index)
        else:
            tags = self._by_priority.setdefault(values.priority, defaultdict(set))
            # None also includes rules without a tag constraint.
            for tag in (None, *values.tags):
                tags[tag].add(index)
        return True

    def _load(
        self, db: Session, event: ProjectAutomationEvent
    ) -> dict[int, list[ProjectAutomationRule]]:
        candidates = project_automation_processor.event_candidates(
            db,
            event,
            automation_ids=None if self._by_priority else set(self._by_id),
            creation="preview",
        )
        rules: dict[int, list[ProjectAutomationRule]] = defaultdict(list)
        for rule in candidates:
            indexes = self._by_id.get(rule.id, set()).copy()
            config = rule.metadata_json.get("event_config") or {}
            priorities = config.get("priorities")
            tags = config.get("tags")
            for priority, entries in self._by_priority.items():
                if (
                    isinstance(priorities, list)
                    and priorities
                    and priority not in priorities
                ):
                    continue
                for tag in tags if isinstance(tags, list) and tags else [None]:
                    indexes.update(entries.get(tag, ()))
            # Preserve query order and include a rule only once for multi-tag hits.
            for index in indexes:
                rules[index].append(rule)
        return rules

    def validate(
        self, db: Session, user_id: int, index: int, values: LoopItemCreate
    ) -> None:
        event = _creation_event(self._project, user_id, values)
        if self._rules is None:
            self._rules = self._load(db, event)
        matched = project_automation_processor.filter_candidates(
            self._project, event, self._rules[index]
        )
        _selected_rule(values, matched)


def create_native_issue(
    db: Session, project: CloudProject, user: User, item: dict[str, Any]
) -> tuple[dict[str, Any], ProjectIncomingEvent | None]:
    values = LoopItemCreate.model_validate(item)
    rule: ProjectAutomationRule | None = None

    def select(locked_project: CloudProject) -> None:
        nonlocal rule
        rule = select_creation_rule(db, locked_project, user.id, values, preview=False)

    created = loop_item_provider_router.create(
        db, project, user, values, commit=False, before_insert=select
    )
    payload = LoopItemResponse.model_validate(created.values).model_dump(mode="json")
    if rule is None:
        return payload, None
    return payload, project_incoming_hook_service.queue_internal(
        db,
        ProjectAutomationEvent(
            event_type="task.created",
            project_id=str(project.id),
            subject_id=payload["id"],
            source=project.task_provider,
            subscription_id=rule_subscription_id(rule),
            actor_user_id=user.id,
            payload=payload,
        ),
        automation_id=rule.id,
        feedback_handoff_revision=_feedback_revision(
            rule, values, item.get("tags", [])
        ),
    )
