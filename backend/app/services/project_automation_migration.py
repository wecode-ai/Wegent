# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Validate workflow promotions against the Rust automation write contract."""

from __future__ import annotations

from fastapi import HTTPException, status

from app.models.delivery import ProjectAutomationRule, ProjectIncomingHook
from app.schemas.issue_workflow import ProjectWorkflowDefinition
from app.services.project_automation_domain import metadata, subscription_rule_path
from app.services.project_change_request_index import (
    requires_exact_head,
    requires_rust_check_rule,
)
from app.services.project_event_sources import github_repository

_COMPLETED = "change_request.checks_completed"
_FAILED = "change_request.checks_failed"
_CONFLICT = "change_request.merge_conflict"


def _invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


def _string_list(value: object) -> bool:
    return isinstance(value, list) and all(
        isinstance(item, str) and item.strip() for item in value
    )


def workflow_event_config(
    event: str | None, config: dict, workflow: ProjectWorkflowDefinition
) -> dict:
    """Apply migration defaults before the general external-event default."""
    if "feedback_handoff_grant" in config:
        raise _invalid("Feedback handoff authorization is managed by the server")
    if config.get("feedback_handoff") is not None:
        raise _invalid("Feedback handoff cannot be bound to a migrated workflow")
    apps = config.get("excluded_check_apps", [])
    if not _string_list(apps):
        raise _invalid(
            "excluded_check_apps must be a list of non-empty GitHub app slugs"
        )
    if apps and event not in (_COMPLETED, _FAILED):
        raise _invalid("excluded_check_apps only applies to GitHub check events")

    result = {**config, "runtime_workflow_definition": workflow.model_dump(mode="json")}
    result.pop("feedback_handoff", None)
    if event and event.startswith("change_request."):
        subscription = config.get("subscription_id")
        if type(subscription) in (int, float):
            result["subscription_id"] = str(subscription)
        elif not isinstance(subscription, str):
            raise _invalid("External event automation requires subscription_id")
    if event == _COMPLETED:
        result["require_head_match"] = True
        result.setdefault("execution_target", "continue_binding")
    return result


def _validate_filters(config: dict, source: str, resource: object) -> None:
    sources = config.get("sources")
    if sources is not None and (
        not isinstance(sources, list) or (sources and source not in sources)
    ):
        raise _invalid("The subscription provider is not included in sources")
    if config.get("excluded_check_apps") and source != "github":
        raise _invalid("excluded_check_apps requires a GitHub subscription")
    repositories = config.get("repositories")
    if repositories is None or repositories == []:
        return
    if not _string_list(repositories):
        raise _invalid("repositories must be a list of non-empty paths")
    path = resource.get("path") if isinstance(resource, dict) else None
    if source == "github":
        path = github_repository(path)
        repositories = map(github_repository, repositories)
    if not path or path not in repositories:
        raise _invalid("The subscription repository is not included in repositories")


def workflow_webhook_route(
    rule: ProjectAutomationRule, subscription: ProjectIncomingHook
) -> str | None:
    """Use the already authorized subscription and the Rust webhook path index."""
    rule_meta = rule.metadata_json
    event = rule_meta["event_type"]
    config = rule_meta["event_config"]
    hook = metadata(subscription)
    source = hook.get("source_type") or subscription.source
    if event.startswith("change_request."):
        _validate_filters(config, source, hook.get("resource"))
    if not isinstance(config.get("require_head_match", False), bool):
        raise _invalid("require_head_match must be a boolean")
    if config.get("require_head_match"):
        if (
            not requires_exact_head(rule_meta)
            or source != "github"
            or hook.get("collection_mode") != "webhook"
            or config["execution_target"] != "continue_binding"
        ):
            raise _invalid(
                "Exact change request checks require a GitHub webhook and continue_binding"
            )
        if rule.status == "enabled" and subscription.status != "active":
            raise _invalid("Event subscription is unavailable")
    if rule.status != "enabled":
        return None
    if not requires_rust_check_rule(rule_meta):
        return subscription_rule_path(event, str(subscription.id))
    family = "conflict" if event == _CONFLICT else "check"
    return f"pr-webhook:{family}:{config['subscription_id']}"
