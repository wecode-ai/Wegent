"""Build visible runner choices for configuration and explicit failure recovery."""

from typing import Any

from fastapi import HTTPException
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.schemas.runner_routing import ExecutionPolicy, ModelPolicy, RunnerSelection
from app.services.project_runner_grants import OFFER_SOURCE, offered_policies
from app.services.runner_routing import (
    catalog,
    execution_environment_ids,
    issue_binding,
    runtime_device_route_id,
)


def attach_runner_selection(db: Session, error: HTTPException, **kwargs: Any) -> None:
    from app.services.runner_recovery import runner_recovery_available

    recovery = (
        isinstance(error.detail, dict)
        and error.detail.get("error_code") == "ISSUE_RUNNER_CONFLICT"
        and not kwargs.get("automatic")
        and not kwargs.get("session_environment_id")
        and runner_recovery_available(db, kwargs["issue_id"])
    )
    if (
        recovery
        or isinstance(error.detail, dict)
        and error.detail.get("error_code")
        in {
            "RUNNER_SELECTION_REQUIRED",
            "RUNNER_MODEL_REQUIRED",
            "AUTOMATION_RUNNER_REQUIRED",
        }
    ):
        config = kwargs["config"]
        offer, effective_policy, effective_model, source, provided_model = (
            offered_policies(
                db,
                kwargs["project_id"],
                kwargs.get("agent_id"),
                config["runtime"],
                ExecutionPolicy.model_validate(config["execution_policy"]),
                ModelPolicy.model_validate(config["model_policy"]),
                RunnerSelection.model_validate(kwargs.get("selection") or {}),
            )
        )
        policy = effective_policy.model_dump(exclude_none=True)
        model_policy = effective_model.model_dump(exclude_none=True)
        offered_device = source == OFFER_SOURCE
        allowed = (
            {offer.device_id}
            if offered_device
            else execution_environment_ids(
                db, kwargs["project_id"], kwargs.get("agent_id")
            )
        )
        # Manual dispatch can also target a specific personal device. Access to a
        # different workspace never authorizes its devices in this project.
        authority = Kind.id.in_(allowed)
        if (
            not offered_device
            and not kwargs.get("automatic")
            and config["execution_policy"]["mode"] != "project_pool"
        ):
            authority = or_(authority, Kind.user_id == kwargs["user_id"])
        devices = (
            db.query(Kind)
            .filter(
                authority,
                Kind.kind == "Device",
                Kind.namespace
                == (offer.device_namespace if offered_device else "default"),
                Kind.is_active.is_(True),
            )
            .all()
        )
        bound = issue_binding(db, kwargs["issue_id"])
        if (
            bound
            and not recovery
            and policy["mode"] == "user_select"
            and not kwargs.get("automatic")
        ):
            policy = {"mode": "fixed", "environment_id": bound}
        environments = []
        from app.services.runner_cloud_models import (
            cloud_model_catalog,
            require_cloud_model,
        )

        if provided_model and effective_model.model == provided_model:
            options = require_cloud_model(
                db, offer.owner, provided_model, allow_hidden=True
            )
            cloud_models = [
                {
                    "name": provided_model.model_id,
                    "type": provided_model.cloud_model.type,
                    "namespace": provided_model.cloud_model.namespace,
                    "resourceUserId": provided_model.cloud_model.resource_user_id,
                    "config": {
                        "protocol": options["weworkCloudModelUpstreamApiFormat"]
                    },
                }
            ]
        else:
            cloud_models = cloud_model_catalog(db, kwargs["user_id"])

        for device in devices:
            spec = (device.json or {}).get("spec") or {}
            workspace = spec.get("workspaceOwnerId")
            if workspace and device.id not in allowed:
                continue
            capabilities = catalog(device)
            environments.append(
                {
                    "id": str(device.id),
                    "device_key": (
                        "" if offered_device else runtime_device_route_id(device)
                    ),
                    "name": spec.get("displayName") or device.name,
                    "owner_type": "workspace" if workspace else "user",
                    "owner_id": str(workspace or device.user_id),
                    "status": "unknown",
                    "project_authorized": device.id in allowed,
                    "models": (
                        []
                        if offered_device
                        else [model.model_dump() for model in capabilities.models]
                    ),
                    "runtimes": (
                        sorted(
                            set(capabilities.runtimes)
                            | {model.runtime for model in capabilities.models}
                        )
                        if offered_device
                        else capabilities.runtimes
                    ),
                }
            )
        error.detail["runner_selection_request"] = {
            "runtime": config["runtime"],
            "execution_policy": policy,
            "model_policy": model_policy,
            "environments": environments,
            "cloud_models": cloud_models,
            "cloud_only": bool(offered_device)
            or config["execution_policy"]["mode"] == "project_pool",
            "automatic": bool(kwargs.get("automatic")),
            **({"recovery_from_environment_id": bound} if recovery else {}),
        }
