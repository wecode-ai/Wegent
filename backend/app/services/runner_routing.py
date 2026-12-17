"""One authorization and capability resolver for collaboration runner routing."""

import json
import logging
from typing import Any

from fastapi import HTTPException
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from app.models.delivery import (
    CloudProject,
    LoopItem,
    ProjectChatAgent,
    loop_datetime_is_unset,
)
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.runner_routing import (
    ExecutionPolicy,
    ModelIdentity,
    ModelPolicy,
    RunnerCatalog,
    RunnerModel,
    RunnerSelection,
)
from app.services.cloud_project_visibility import readable_workspace_ids
from app.services.cloud_projects.access import require_cloud_project_role
from app.services.device.identity import resolve_owned_device_alias
from app.services.device.runtime_route import runtime_device_route_id
from app.services.project_runner_grants import (
    OFFER_SOURCE,
    ProjectOffer,
    ResolvedRouting,
    checked_offer,
    checked_offers,
    offered_policies,
    project_offers,
)
from app.services.runner_routing_diagnostics import log_environment_denial
from app.services.workspaces.storage import workspace_id_for_project

logger = logging.getLogger(__name__)


def routing_error(code: str, message: str) -> HTTPException:
    return HTTPException(422, {"error_code": code, "message": message})


def active_device(db: Session, environment_id: str) -> Kind | None:
    return (
        db.query(Kind)
        .filter_by(
            id=int(environment_id), kind="Device", namespace="default", is_active=True
        )
        .first()
    )


def device_grants(db: Session, entity_type: str, entity_id: str) -> set[int]:
    return {
        int(row.resource_id)
        for row in db.query(ResourceMember)
        .filter_by(
            resource_type="Device",
            entity_type=entity_type,
            entity_id=entity_id,
            status="approved",
        )
        .filter(ResourceMember.role.in_(("Owner", "Maintainer", "Developer")))
    }


def explicit_project_environment_ids(db: Session, project_id: str) -> set[int]:
    """A project grant cannot outlive the parent space's device grant."""
    workspace_id = workspace_id_for_project(db, project_id)
    if workspace_id is None:
        return set()
    return device_grants(db, "workspace", str(workspace_id)) & device_grants(
        db, "project", project_id
    )


def project_environment_ids(db: Session, project_id: str) -> set[int]:
    """Catalog all project devices without granting cross-binding execution."""
    return explicit_project_environment_ids(
        db, project_id
    ) | legacy_project_environment_ids(db, project_id)


def execution_environment_ids(
    db: Session, project_id: str, agent_id: str | None
) -> set[int]:
    explicit = explicit_project_environment_ids(db, project_id)
    if not agent_id:
        return explicit
    return explicit | legacy_project_environment_ids(db, project_id, agent_id=agent_id)


def legacy_project_environment_ids(
    db: Session, project_id: str, *, agent_id: str | None = None
) -> set[int]:
    """V1 owner-installed fixed device references are scoped resource consent."""
    project = db.get(CloudProject, str(project_id))
    if project is None or project.status != "active" or not project.workspace_id:
        return set()
    revoked = set((project.metadata_json or {}).get("legacy_device_revocations", []))
    ids = set()
    agents = db.query(ProjectChatAgent).filter(
        ProjectChatAgent.cloud_project_id == str(project_id),
        ProjectChatAgent.status == "active",
        loop_datetime_is_unset(ProjectChatAgent.deleted_at),
    )
    if agent_id is not None:
        agents = agents.filter(ProjectChatAgent.id == agent_id)
    for agent in agents:
        if (
            (agent.metadata_json or {}).get("authorization_version")
            or not agent.device_id
            or not agent.created_by_user_id
        ):
            continue
        device = resolve_owned_device_alias(
            db, user_id=agent.created_by_user_id, device_id=agent.device_id
        )
        if not device or not device.is_active or device.id in revoked:
            continue
        grants = db.query(ResourceMember).filter(
            ResourceMember.resource_type == "Device",
            ResourceMember.resource_id == device.id,
            or_(
                (ResourceMember.entity_type == "workspace")
                & (ResourceMember.entity_id == str(project.workspace_id)),
                (ResourceMember.entity_type == "project")
                & (ResourceMember.entity_id == str(project.id)),
            ),
        )
        if any(
            grant.status != "approved"
            or grant.role not in ("Owner", "Maintainer", "Developer")
            for grant in grants
        ):
            continue
        ids.add(device.id)
    return ids


def revoke_legacy_environment_bindings(
    db: Session, workspace_id: int, device_id: int
) -> None:
    projects = db.query(CloudProject).filter(CloudProject.workspace_id == workspace_id)
    for project in projects:
        if device_id in legacy_project_environment_ids(db, project.id):
            metadata = dict(project.metadata_json or {})
            metadata["legacy_device_revocations"] = sorted(
                set(metadata.get("legacy_device_revocations", [])) | {device_id}
            )
            project.metadata_json = metadata
            project.version += 1


def visible_environment_ids(
    db: Session, user_id: int, project_id: str | None = None
) -> set[int]:
    owned = {
        row.id
        for row in db.query(Kind).filter_by(
            user_id=user_id, namespace="default", kind="Device", is_active=True
        )
    }
    workspace_ids = {row.id for row in db.execute(readable_workspace_ids(user_id))}
    shared: set[int] = set()
    for workspace_id in workspace_ids:
        shared |= device_grants(db, "workspace", str(workspace_id))
    if project_id:
        shared |= project_environment_ids(db, project_id)
    return owned | shared


def catalog(device: Kind) -> RunnerCatalog:
    value = (device.json or {}).get("spec", {}).get("runnerCatalog")
    return RunnerCatalog.model_validate(value or {"models": []})


def matching_model(device: Kind, model: ModelIdentity) -> RunnerModel | None:
    if model.source == "cloud":
        return None
    return next(
        (
            item
            for item in catalog(device).models
            if (
                item.runtime == model.runtime
                and item.provider == model.provider
                and item.model_id == model.model_id
            )
        ),
        None,
    )


def supports_model(device: Kind, model: ModelIdentity) -> bool:
    if model.source != "cloud":
        return matching_model(device, model) is not None
    capabilities = catalog(device)
    # Persisted reports before runtime capability reporting retain their evidence.
    runtimes = set(capabilities.runtimes) | {
        item.runtime for item in capabilities.models
    }
    return model.runtime in runtimes


def save_catalog(db: Session, device: Kind, value: RunnerCatalog) -> None:
    # Preserve configuration changed while a capability report was in flight.
    db.refresh(device, attribute_names=["json"], with_for_update=True)
    payload = dict(device.json or {})
    spec = dict(payload.get("spec") or {})
    spec["runnerCatalog"] = value.model_dump()
    payload["spec"] = spec
    device.json = payload
    db.flush()


def issue_binding(db: Session, issue_id: str) -> str | None:
    from app.services.runner_history import historical_issue_binding

    issue = db.get(LoopItem, issue_id)
    return historical_issue_binding(db, issue) if issue else None


def default_environment(db: Session, user_id: int) -> Kind | None:
    user = db.get(User, user_id)
    preferences = json.loads(user.preferences or "{}") if user else {}
    device_id = preferences.get("default_execution_target")
    if not device_id:
        return None
    return resolve_owned_device_alias(db, user_id=user_id, device_id=device_id)


def resolve_routing(db: Session, **kwargs) -> ResolvedRouting:
    try:
        return _resolve_routing(db, **kwargs)
    except HTTPException as error:
        from app.services.runner_routing_errors import attach_routing_context

        attach_routing_context(db, error, **kwargs)
        from app.services.runner_selection_request import attach_runner_selection

        attach_runner_selection(db, error, **kwargs)
        raise


def _resolve_routing(
    db: Session,
    *,
    config: dict,
    project_id: str,
    issue_id: str,
    user_id: int,
    selection: dict | None,
    automatic: bool = False,
    agent_id: str | None = None,
    session_environment_id: str | None = None,
    group_recovery: bool = False,
    allow_hidden_models: bool = False,
    offers: dict[str, ProjectOffer] | None = None,
) -> ResolvedRouting:
    if not config.get("model_policy"):
        raise routing_error(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Review the agent execution environment and model configuration",
        )
    policy = ExecutionPolicy.model_validate(config["execution_policy"])
    model_policy = ModelPolicy.model_validate(config["model_policy"])
    selected = RunnerSelection.model_validate(selection or {})
    bound_id = session_environment_id or issue_binding(db, issue_id)
    if agent_id:
        _require_runner_access(db, project_id, user_id)
    offer, policy, model_policy, source, offered_model = offered_policies(
        db,
        project_id,
        agent_id,
        config["runtime"],
        policy,
        model_policy,
        selected,
        offers,
    )
    if policy.mode == "user_select":
        policy, source = _user_policy(db, user_id, selected, bound_id, automatic)
    elif (
        source != OFFER_SOURCE
        and selected.execution_policy
        and selected.execution_policy != policy
    ):
        raise routing_error("RUNNER_POLICY_FIXED", "The agent's runner policy is fixed")
    if not agent_id:
        _require_runner_access(db, project_id, user_id)
    try:
        candidates = _candidates(
            db,
            policy,
            project_id,
            user_id,
            agent_id,
            automatic=automatic,
            offered_device=offer if source == OFFER_SOURCE else None,
        )
    except HTTPException as error:
        if (
            source == "issue_binding"
            and isinstance(error.detail, dict)
            and error.detail.get("error_code") == "RUNNER_ENVIRONMENT_UNAVAILABLE"
        ):
            raise routing_error(
                "ISSUE_RUNNER_CONFLICT",
                "The bound execution environment is no longer available or authorized",
            ) from error
        raise
    recovery_from = None
    if bound_id:
        bound_candidates = [item for item in candidates if str(item.id) == bound_id]
        from app.services.runner_recovery import lock_recovery_source

        if (
            (not bound_candidates or group_recovery)
            and session_environment_id is None
            and selected.recovery_from_environment_id == bound_id
            and not automatic
            and lock_recovery_source(db, issue_id, bound_id)
        ):
            recovery_from = bound_id
        else:
            candidates = bound_candidates
        if not candidates:
            raise routing_error(
                "ISSUE_RUNNER_CONFLICT",
                "The Issue's runner does not satisfy this policy or is no longer authorized",
            )
    model = _resolve_model(
        model_policy,
        selected,
        candidates,
        config["runtime"],
        automatic,
        allow_native_default=policy.mode == "fixed" and source != OFFER_SOURCE,
    )
    if source == OFFER_SOURCE and model.source != "cloud":
        raise routing_error(
            "RUNNER_MODEL_REQUIRED", "Choose an authorized cloud model for this device"
        )
    if model.source == "cloud":
        from app.services.runner_cloud_models import require_cloud_model

        # A fixed agent model and a saved execution selection are persisted
        # choices: they stay callable after an admin hides the model from new
        # selections. New selections are validated before they are persisted.
        require_cloud_model(
            db,
            offer.owner if model == offered_model else user_id,
            model,
            model_binding=offer.model_binding if model == offered_model else None,
            allow_hidden=allow_hidden_models or model_policy.mode == "fixed",
        )
    elif (
        model.source == "native" or model.runtime == "acp"
    ) and policy.mode != "fixed":
        raise routing_error(
            "RUNNER_MODEL_UNAVAILABLE", "Local models require a fixed environment"
        )
    candidates = [item for item in candidates if supports_model(item, model)]
    if not candidates:
        raise routing_error(
            "RUNNER_MODEL_UNAVAILABLE",
            "No authorized environment supports the selected model; choose an environment or repair its model configuration",
        )
    return ResolvedRouting(
        policy,
        model,
        candidates,
        source,
        (
            OFFER_SOURCE
            if model == offered_model
            else (
                "agent_fixed"
                if model_policy.mode == "fixed"
                else "execution_selection" if selected.model else "environment_default"
            )
        ),
        recovery_from,
        offer.device_grant if source == OFFER_SOURCE else None,
        offer.model_grant if model == offered_model else None,
    )


def _user_policy(
    db: Session,
    user_id: int,
    selected: RunnerSelection,
    bound_id: str | None,
    automatic: bool,
) -> tuple[ExecutionPolicy, str]:
    if selected.execution_policy and selected.execution_policy.mode != "user_select":
        return selected.execution_policy, "execution_selection"
    if automatic:
        raise routing_error(
            "AUTOMATION_RUNNER_REQUIRED",
            "Configure the automation's runner policy before enabling it",
        )
    if bound_id:
        return ExecutionPolicy(mode="fixed", environment_id=bound_id), "issue_binding"
    device = default_environment(db, user_id)
    if device:
        return (
            ExecutionPolicy(mode="fixed", environment_id=str(device.id)),
            "personal_default",
        )
    raise routing_error(
        "RUNNER_SELECTION_REQUIRED",
        "Select an execution environment or configure your personal default",
    )


def _require_runner_access(db: Session, project_id: str, user_id: int) -> None:
    try:
        require_cloud_project_role(db, project_id, user_id, BaseRole.Developer)
    except HTTPException as error:
        raise routing_error(
            "RUNNER_PROJECT_ACCESS_REVOKED",
            "The triggering user no longer has permission to execute in the project",
        ) from error


def _candidates(
    db: Session,
    policy: ExecutionPolicy,
    project_id: str,
    user_id: int,
    agent_id: str | None = None,
    *,
    automatic: bool = False,
    offered_device: ProjectOffer | None = None,
) -> list[Kind]:
    """Filter authorized devices by policy and retain evidence when none match."""
    authorized_ids = (
        {offered_device.device_id}
        if offered_device and offered_device.device_id
        else execution_environment_ids(db, project_id, agent_id)
    )
    devices = _device_candidates(
        db,
        authorized_ids,
        policy,
        user_id,
        allow_personal=not automatic
        and not (offered_device and offered_device.device_id),
        namespace=(offered_device.device_namespace if offered_device else None)
        or "default",
    )
    if not devices:
        log_environment_denial(
            db,
            project_id=project_id,
            user_id=user_id,
            agent_id=agent_id,
            policy=policy,
            authorized_ids=authorized_ids,
        )
        raise routing_error(
            "RUNNER_ENVIRONMENT_UNAVAILABLE",
            "No execution environment is authorized for this selection",
        )
    return devices


def _device_candidates(
    db: Session,
    authorized_ids: set[int],
    policy: ExecutionPolicy,
    user_id: int,
    *,
    allow_personal: bool,
    namespace: str = "default",
) -> list[Kind]:
    authority = Kind.id.in_(authorized_ids)
    if allow_personal and policy.mode == "fixed":
        authority = or_(
            authority,
            and_(Kind.id == int(policy.environment_id), Kind.user_id == user_id),
        )
    query = db.query(Kind).filter(
        authority,
        Kind.kind == "Device",
        Kind.namespace == namespace,
        Kind.is_active.is_(True),
    )
    if policy.mode == "fixed":
        query = query.filter(Kind.id == int(policy.environment_id))
    return [
        device
        for device in query.all()
        if device.id in authorized_ids or _personal_device_owner(device) == user_id
    ]


def _personal_device_owner(device: Kind) -> int | None:
    payload = device.json if isinstance(device.json, dict) else {}
    spec = payload.get("spec")
    if isinstance(spec, dict) and spec.get("workspaceOwnerId"):
        return None
    return device.user_id


def automatic_execution(execution: Any) -> bool:
    return bool(
        getattr(execution, "automation_run_id", None)
        or (execution.runtime_origin_context or {}).get("run_id")
    )


def personal_execution_device(execution: Any, device: Kind) -> bool:
    """Owner consent covers only manual, exact-device use, never a pool."""
    if (
        automatic_execution(execution)
        or execution.assigner_user_id <= 0
        or _personal_device_owner(device) != execution.assigner_user_id
        or device.kind != "Device"
        or device.namespace != "default"
        or not device.is_active
    ):
        return False
    selection = execution.runtime_selection
    route = selection.get("runner_routing")
    if not isinstance(route, dict):
        return False
    routes = [route, *selection.get("group_runner_requirements", {}).values()]
    return all(
        item.get("execution_policy", {}).get("mode") == "fixed"
        and str(item["execution_policy"].get("environment_id")) == str(device.id)
        for item in routes
    )


def execution_device_authorized(db: Session, execution: Any, device: Kind) -> bool:
    snapshot = (execution.runtime_selection or {}).get("runner_routing") or {}
    try:
        offer = checked_offer(
            db, execution.cloud_project_id, execution.agent_id, snapshot
        )
    except HTTPException:
        return False
    if offer.device_id:
        return offer.device_id == device.id
    return personal_execution_device(execution, device) or device.id in (
        execution_environment_ids(db, execution.cloud_project_id, execution.agent_id)
    )


def _default_runtime_model(device: Kind, runtime: str) -> RunnerModel | None:
    defaults = (
        item
        for item in catalog(device).models
        if item.runtime == runtime and item.is_default
    )
    selected = next(defaults, None)
    return selected if next(defaults, None) is None else None


def _resolve_model(
    policy: ModelPolicy,
    selection: RunnerSelection,
    candidates: list[Kind],
    runtime: str,
    automatic: bool,
    allow_native_default: bool = True,
) -> ModelIdentity:
    model = policy.model if policy.mode == "fixed" else selection.model
    if policy.mode == "fixed" and selection.model and selection.model != policy.model:
        raise routing_error("RUNNER_MODEL_FIXED", "The agent's model is fixed")
    if model is None and not automatic and candidates and allow_native_default:
        defaults = [_default_runtime_model(device, runtime) for device in candidates]
        identities = {
            (item.runtime, item.provider, item.model_id)
            for item in defaults
            if item is not None
        }
        if all(defaults) and len(identities) == 1:
            model = defaults[0]
    if model is None:
        raise routing_error(
            "RUNNER_MODEL_REQUIRED", "Select a model before starting this execution"
        )
    if model.runtime != runtime:
        raise routing_error(
            "RUNNER_RUNTIME_MISMATCH",
            f"The selected model targets {model.runtime}, but this agent requires "
            f"{runtime}. Choose a compatible model for each runtime.",
        )
    return ModelIdentity.model_validate(
        model.model_dump(
            include={"runtime", "provider", "model_id", "source", "cloud_model"}
        )
    )


def eligible_runner(db: Session, execution: Any, device: Kind) -> bool:
    from app.services.collaboration_revocation import execution_authorized
    from app.services.runner_recovery import (
        original_session,
        permits_runner_recovery,
        session_matches,
    )

    if not execution_authorized(db, execution):
        return False
    if not session_matches(db, execution, device.id):
        return False
    snapshot = execution.runtime_selection["runner_routing"]
    try:
        bound_id = issue_binding(db, execution.loop_item_id)
    except HTTPException:
        return False
    if bound_id and bound_id != str(device.id):
        if not original_session(execution) and not permits_runner_recovery(
            db, execution, bound_id
        ):
            return False
    resolved = execution.runtime_selection.get("resolved_environment_id")
    if resolved and resolved != str(device.id):
        return False
    try:
        _require_runner_access(
            db, execution.cloud_project_id, execution.assigner_user_id
        )
    except HTTPException:
        return False
    routes = [
        (execution.agent_id, snapshot),
        *execution.runtime_selection.get("group_runner_requirements", {}).items(),
    ]
    try:
        offers = checked_offers(db, execution.cloud_project_id, routes)
    except HTTPException:
        return False
    for (agent_id, route), offer in zip(routes, offers, strict=True):
        try:
            members = _candidates(
                db,
                ExecutionPolicy.model_validate(route["execution_policy"]),
                execution.cloud_project_id,
                execution.assigner_user_id,
                agent_id,
                automatic=automatic_execution(execution),
                offered_device=offer,
            )
            model = ModelIdentity.model_validate(route["model"])
            if model.source == "cloud":
                from app.services.runner_cloud_models import require_cloud_model

                # The route is a persisted execution snapshot, not a fresh
                # selection.
                require_cloud_model(
                    db,
                    offer.owner or execution.assigner_user_id,
                    model,
                    model_binding=offer.model_binding,
                    allow_hidden=True,
                )
            if device.id not in {item.id for item in members} or not supports_model(
                device, model
            ):
                return False
        except HTTPException:
            return False
    return True


def claim_routing(db: Session, execution: Any, device: Kind) -> bool:
    """Lock the Issue before checking affinity; commit with the execution CAS."""
    snapshot = execution.runtime_selection.get("runner_routing")
    issue = (
        db.query(LoopItem)
        .filter_by(id=execution.loop_item_id)
        .with_for_update()
        .populate_existing()
        .first()
    )
    if issue is None:
        return False
    from app.services.runner_recovery import session_matches

    if not session_matches(db, execution, device.id):
        return False
    try:
        bound = issue_binding(db, issue.id)
    except HTTPException:
        return False
    if bound and bound != str(device.id):
        from app.services.runner_recovery import (
            original_session,
            permits_runner_recovery,
        )

        if not original_session(execution) and not permits_runner_recovery(
            db, execution, bound, locking=True
        ):
            return False
    if snapshot is not None and not eligible_runner(db, execution, device):
        return False
    from app.services.runner_claim import bind_issue_in_claim

    return bind_issue_in_claim(db, issue, execution, device)


def bind_claimed_runner(db: Session, execution: Any, device: Kind) -> None:
    snapshot = execution.runtime_selection.get("runner_routing")
    if snapshot is None:
        return
    issue = db.get(LoopItem, execution.loop_item_id)
    from app.services.runner_recovery import original_session

    if not original_session(execution) and issue_binding(db, issue.id) != str(
        device.id
    ):
        raise routing_error(
            "ISSUE_RUNNER_CONFLICT", "Issue affinity changed before the claim completed"
        )
    from app.services.runner_cloud_models import execution_model_values

    offer = checked_offer(db, execution.cloud_project_id, execution.agent_id, snapshot)
    model_id, model_type, model_options, account = execution_model_values(
        db,
        offer.owner or execution.assigner_user_id,
        device,
        ModelIdentity.model_validate(snapshot["model"]),
        model_binding=offer.model_binding,
    )
    intent = dict(execution.execution_intent)
    selection = dict(execution.runtime_selection)
    selection.update(
        {
            "model": model_id,
            "model_type": model_type,
            "model_options": model_options,
            "resolved_environment_id": str(device.id),
            "account_label": account,
        }
    )
    intent["runtime_selection"] = selection
    # Resolve credentials at execution; persisted rules contain only identities.
    request = dict(intent.get("runtime_request") or {})
    if request:
        request.update(
            {
                "deviceId": runtime_device_route_id(device),
                "modelId": model_id,
                "modelType": model_type,
                "modelOptions": model_options,
                "modelSelection": {
                    "modelName": model_id,
                    "modelType": model_type,
                    "options": model_options,
                },
            }
        )
        request.pop("modelConfig", None)
        intent["runtime_request"] = request
    execution.execution_payload = json.dumps(intent)
    execution.executor_owner_user_id = device.user_id
    db.flush()


def validate_agent_policies(
    db: Session,
    *,
    user_id: int,
    policy: ExecutionPolicy | None,
    model_policy: ModelPolicy | None,
    runtime: str | None = None,
    project_id: str | None = None,
) -> None:
    """Creation and dispatch use the same grants and stable model matching."""
    if policy is None and model_policy is None:
        return
    if policy is None or model_policy is None:
        raise routing_error(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Configure both environment and model policies",
        )
    if runtime is not None and runtime not in {"codex", "claude_code", "acp"}:
        raise routing_error(
            "RUNNER_RUNTIME_MISMATCH", "Runner policies require a native executor"
        )
    authorized_ids = (
        explicit_project_environment_ids(db, project_id)
        if project_id
        else visible_environment_ids(db, user_id)
    )
    candidates = _device_candidates(
        db, authorized_ids, policy, user_id, allow_personal=True
    )
    if policy.mode == "fixed" and not candidates:
        if project_id:
            log_environment_denial(
                db,
                project_id=project_id,
                user_id=user_id,
                agent_id=None,
                policy=policy,
                authorized_ids=authorized_ids,
                phase="configuration_validation",
            )
        raise routing_error(
            "RUNNER_ENVIRONMENT_UNAVAILABLE",
            "The selected environment is not authorized",
        )
    if model_policy.mode == "fixed":
        if runtime is not None and model_policy.model.runtime != runtime:
            raise routing_error(
                "RUNNER_RUNTIME_MISMATCH",
                "The selected model does not support the executor",
            )
        if model_policy.model.source == "cloud":
            from app.services.runner_cloud_models import require_cloud_model

            # The agent's fixed model policy is a persisted choice.
            require_cloud_model(db, user_id, model_policy.model, allow_hidden=True)
            if policy.mode != "fixed":
                return
        if (
            model_policy.model.source == "native" or model_policy.model.runtime == "acp"
        ) and policy.mode != "fixed":
            raise routing_error(
                "RUNNER_MODEL_UNAVAILABLE", "Local models require a fixed environment"
            )
        if not any(supports_model(device, model_policy.model) for device in candidates):
            raise routing_error(
                "RUNNER_MODEL_UNAVAILABLE",
                "No authorized environment supports the selected model; select another model",
            )


def group_member_selection(config: dict, selection: dict | None) -> dict:
    """Only apply shared dispatch choices to policies that allow user selection."""
    return {
        key: value
        for key, value in (selection or {}).items()
        if (
            key == "recovery_from_environment_id"
            or (
                key == "execution_policy"
                and config["execution_policy"]["mode"] == "user_select"
            )
            or (
                key == "model"
                and (config.get("model_policy") or {}).get("mode") == "user_select"
            )
        )
    }


def resolve_group_routing(
    db: Session,
    *,
    group: dict,
    project_id: str,
    issue_id: str,
    user_id: int,
    selection: dict | None,
    automatic: bool = False,
    session_environment_id: str | None = None,
    allow_hidden_models: bool = False,
) -> dict:
    """A collaboration group shares one Issue runner but keeps member models."""
    from app.models.delivery import ProjectChatAgent
    from app.services.project_chat.service import bot_config, compiled_bot_config

    agents = (
        db.query(ProjectChatAgent)
        .filter_by(cloud_project_id=project_id, status="active")
        .all()
    )
    by_id = {}
    for agent in agents:
        by_id.setdefault(str(agent.id), agent)
        if team_id := bot_config(agent).get("wegent_team_id"):
            by_id.setdefault(str(team_id), agent)
    refs = [
        str(ref["id"])
        for ref in [group.get("leader"), *(group.get("members") or [])]
        if isinstance(ref, dict) and ref.get("kind") == "agent"
    ]
    offers = project_offers(
        db, project_id, {by_id[key].id for key in refs if key in by_id}
    )
    routes = {}
    member_candidates = {}
    intersection = None
    for member_id in refs:
        agent = by_id.get(member_id)
        if agent is None:
            raise routing_error(
                "RUNNER_CONFIGURATION_REQUIRED", "A group member is unavailable"
            )
        config = compiled_bot_config(db, agent, execution_user_id=user_id)
        if not config.get("execution_policy"):
            continue
        choices = group_member_selection(config, selection)
        try:
            route = resolve_routing(
                db,
                config=config,
                agent_id=agent.id,
                project_id=project_id,
                issue_id=issue_id,
                user_id=user_id,
                selection=choices,
                automatic=automatic,
                session_environment_id=session_environment_id,
                group_recovery=True,
                offers=offers,
                allow_hidden_models=allow_hidden_models,
            )
        except HTTPException as error:
            if isinstance(error.detail, dict):
                error.detail.setdefault("routing_context", {}).update(
                    group_id=group.get("id"),
                    group_name=group.get("name"),
                    agent_id=agent.id,
                    agent_name=agent.name,
                )
            logger.warning(
                "Group member routing denied: %s",
                json.dumps(
                    {
                        "event": "group_member_routing_denied",
                        "project_id": project_id,
                        "issue_id": issue_id,
                        "group_id": group.get("id"),
                        "member_reference_id": member_id,
                        "agent_id": agent.id,
                        "agent_name": agent.name,
                        "user_id": user_id,
                        "execution_policy": config.get("execution_policy"),
                        "error_code": (
                            error.detail.get("error_code")
                            if isinstance(error.detail, dict)
                            else None
                        ),
                    },
                    sort_keys=True,
                ),
            )
            raise
        routes[agent.id] = route.snapshot()
        candidates = {device.id for device in route.candidates}
        member_candidates[agent.id] = sorted(candidates)
        intersection = candidates if intersection is None else intersection & candidates
    if routes and not intersection:
        logger.warning(
            "Group runner intersection empty: %s",
            json.dumps(
                {
                    "event": "group_runner_intersection_empty",
                    "project_id": project_id,
                    "issue_id": issue_id,
                    "group_id": group.get("id"),
                    "user_id": user_id,
                    "member_candidate_environment_ids": member_candidates,
                },
                sort_keys=True,
            ),
        )
        error = routing_error(
            "ISSUE_RUNNER_CONFLICT",
            "No authorized runner satisfies all group members' environment and model policies",
        )
        error.detail["routing_context"] = {
            "reason": "group_no_common_environment",
            "issue_id": issue_id,
            "group_id": group.get("id"),
            "group_name": group.get("name"),
            "members": [
                {
                    "agent_id": agent_id,
                    "agent_name": next(
                        row.name for row in agents if row.id == agent_id
                    ),
                    "environment_ids": [str(value) for value in environment_ids],
                }
                for agent_id, environment_ids in member_candidates.items()
            ],
        }
        raise error
    recovery_from = next(
        (
            route["recovery_from_environment_id"]
            for route in routes.values()
            if route.get("recovery_from_environment_id")
        ),
        None,
    )
    if recovery_from and int(recovery_from) in (intersection or set()):
        for route in routes.values():
            route.pop("recovery_from_environment_id", None)
    return routes
