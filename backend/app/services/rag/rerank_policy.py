# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Admin-approved knowledge rerank policy and effective target resolution."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.subtask import Subtask, SubtaskRole
from app.models.system_config import SystemConfig
from app.models.user import User
from app.schemas.kind import (
    Task,
    TeamKnowledgeRerankPolicy,
    resolve_model_category,
)
from app.schemas.knowledge_rerank import (
    ApprovedRerankModelView,
    AvailableRerankModelView,
    KnowledgeRerankPolicyResponse,
    KnowledgeRerankPolicyUpdate,
    RerankModelRefInput,
    RerankModelRefView,
    TeamRerankOptionsResponse,
)
from app.services.adapters.public_model import (
    is_public_model_allowed_for_user,
    is_public_model_visible,
)
from app.services.adapters.task_kinds.converters import resolve_task_ref_team
from app.services.rag.rerank import (
    RerankAccessDenied,
    RerankEndpoint,
    RerankSkipped,
    RerankTargetNotAllowed,
    build_rerank_endpoint,
)
from app.services.share import team_share_service
from app.stores.tasks import subtask_store, task_access_store, task_store

SYSTEM_CONFIG_KEY = "knowledge_rerank_policy"
MAX_POLICY_CHARS = 4096


class _ApprovedRef(BaseModel):
    model_config = ConfigDict(extra="ignore", from_attributes=True)
    id: int = Field(gt=0)
    name: str
    namespace: str = "default"


class _ApprovedRecord(_ApprovedRef):
    fingerprint: str
    approved_at: str
    approved_by: Optional[int] = None


class _StoredPolicy(BaseModel):
    model_config = ConfigDict(extra="ignore")
    enabled: bool = False
    default_model: Optional[_ApprovedRef] = None
    approved_models: list[_ApprovedRecord] = Field(default_factory=list)


@dataclass(frozen=True)
class EffectiveRerankTarget:
    """The resolved trusted model and its approval snapshot for one caller."""

    endpoint: RerankEndpoint
    model_id: int
    name: str
    namespace: str
    fingerprint: str
    team_id: int | None = None


def _iso_time(value: Any) -> Optional[str]:
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def model_fingerprint(kind: Kind) -> str:
    """Bind an approval to the exact model identity, endpoint and version."""
    spec = (kind.json or {}).get("spec") or {}
    model_config = spec.get("modelConfig") if isinstance(spec, Mapping) else {}
    env = model_config.get("env") if isinstance(model_config, Mapping) else {}
    env = env if isinstance(env, Mapping) else {}
    snapshot = {
        "id": kind.id,
        "kind": kind.kind,
        "name": kind.name,
        "namespace": kind.namespace,
        "user_id": kind.user_id,
        "updated_at": _iso_time(getattr(kind, "updated_at", None)),
        "model_type": resolve_model_category(spec),
        "protocol": spec.get("protocol"),
        "api_format": spec.get("apiFormat"),
        "base_url": env.get("base_url"),
        "model_id": env.get("model_id"),
        "provider": env.get("model"),
        "rerank_config": spec.get("rerankConfig"),
    }
    encoded = json.dumps(
        snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _display_name(kind: Kind) -> Optional[str]:
    metadata = (kind.json or {}).get("metadata") or {}
    value = metadata.get("displayName") if isinstance(metadata, Mapping) else None
    return value if isinstance(value, str) and value.strip() else None


def _public_model_kinds(db: Session, *, include_inactive: bool = False) -> list[Kind]:
    query = (
        db.query(Kind)
        .populate_existing()
        .filter(Kind.kind == "Model", Kind.user_id == 0)
    )
    if not include_inactive:
        query = query.filter(Kind.is_active.is_(True))
    return query.order_by(Kind.namespace.asc(), Kind.name.asc(), Kind.id.asc()).all()


def _public_rerank_kinds(db: Session) -> list[Kind]:
    return [
        kind
        for kind in _public_model_kinds(db)
        if resolve_model_category((kind.json or {}).get("spec")) == "rerank"
    ]


def _endpoint_validation_reason(kind: Kind, fingerprint: str) -> Optional[str]:
    spec = (kind.json or {}).get("spec")
    if not isinstance(spec, Mapping):
        return "invalid_model"
    if not is_public_model_visible(kind.json):
        return "hidden"
    try:
        build_rerank_endpoint(spec, resource_id=kind.id, fingerprint=fingerprint)
    except RerankTargetNotAllowed:
        return "target_not_allowed"
    except RerankSkipped:
        return "invalid_endpoint"
    return None


def _approval_status(
    kind: Optional[Kind], record: _ApprovedRecord
) -> tuple[bool, Optional[str]]:
    if kind is None:
        return False, "missing"
    if (
        kind.name != record.name
        or kind.namespace != record.namespace
        or kind.user_id != 0
    ):
        return False, "identity_changed"
    if resolve_model_category((kind.json or {}).get("spec")) != "rerank":
        return False, "not_rerank"
    current = model_fingerprint(kind)
    if current != record.fingerprint:
        return False, "changed"
    reason = _endpoint_validation_reason(kind, current)
    return (reason is None), reason


def _policy_fits_capacity(serialized: str) -> bool:
    return len(serialized) <= MAX_POLICY_CHARS


def _version_conflict(expected_version: Optional[int], version: int) -> bool:
    return expected_version is not None and expected_version != version


def _load_policy_row(db: Session) -> Optional[SystemConfig]:
    return (
        db.query(SystemConfig)
        .populate_existing()
        .filter(SystemConfig.config_key == SYSTEM_CONFIG_KEY)
        .first()
    )


def load_stored_policy(
    db: Session,
) -> tuple[int, _StoredPolicy, Optional[SystemConfig]]:
    row = _load_policy_row(db)
    if row is None:
        return 0, _StoredPolicy(), None
    try:
        policy = _StoredPolicy.model_validate(row.config_value or {})
    except ValueError:
        policy = _StoredPolicy()
    return row.version, policy, row


def _ref_view(ref: _ApprovedRef, kind: Optional[Kind]) -> RerankModelRefView:
    return RerankModelRefView(
        id=ref.id,
        name=ref.name,
        namespace=ref.namespace,
        display_name=_display_name(kind) if kind is not None else None,
    )


def _model_ref_view(kind: Kind) -> RerankModelRefView:
    return RerankModelRefView(
        id=kind.id,
        name=kind.name,
        namespace=kind.namespace,
        display_name=_display_name(kind),
    )


def _kind_by_id(db: Session, model_id: int) -> Optional[Kind]:
    return (
        db.query(Kind)
        .populate_existing()
        .filter(
            Kind.id == model_id,
            Kind.kind == "Model",
            Kind.user_id == 0,
            Kind.is_active.is_(True),
        )
        .one_or_none()
    )


def build_admin_response(db: Session) -> KnowledgeRerankPolicyResponse:
    version, policy, _ = load_stored_policy(db)
    all_kinds = _public_model_kinds(db, include_inactive=True)
    all_kinds_by_id = {kind.id: kind for kind in all_kinds}
    public_kinds = [
        kind
        for kind in all_kinds
        if kind.is_active
        and resolve_model_category((kind.json or {}).get("spec")) == "rerank"
    ]
    approvals_by_id = {record.id: record for record in policy.approved_models}
    approved_views: list[ApprovedRerankModelView] = []
    valid_by_id: dict[int, bool] = {}
    for record in policy.approved_models:
        kind = all_kinds_by_id.get(record.id)
        if kind is not None and not kind.is_active:
            kind = None
        valid, reason = _approval_status(kind, record)
        valid_by_id[record.id] = valid
        approved_views.append(
            ApprovedRerankModelView(
                **_ref_view(record, kind).model_dump(),
                valid=valid,
                reason=reason,
                approved_at=record.approved_at,
            )
        )
    available_views: list[AvailableRerankModelView] = []
    for kind in public_kinds:
        record = approvals_by_id.get(kind.id)
        valid = bool(record and valid_by_id.get(kind.id))
        reason = _endpoint_validation_reason(kind, model_fingerprint(kind))
        available_views.append(
            AvailableRerankModelView(
                **_model_ref_view(kind).model_dump(),
                approved=record is not None,
                approval_valid=valid,
                usable=reason is None,
                reason=reason,
            )
        )
    default_view: Optional[RerankModelRefView] = None
    default_valid = False
    if policy.default_model is not None:
        record = approvals_by_id.get(policy.default_model.id)
        if (
            record is not None
            and record.name == policy.default_model.name
            and record.namespace == policy.default_model.namespace
        ):
            default_valid = valid_by_id.get(record.id, False)
        kind = all_kinds_by_id.get(policy.default_model.id)
        if kind is not None and not kind.is_active:
            kind = None
        default_view = _ref_view(policy.default_model, kind)
    return KnowledgeRerankPolicyResponse(
        version=version,
        enabled=policy.enabled,
        default_model=default_view,
        default_model_valid=default_valid,
        approved_models=approved_views,
        available_models=available_views,
    )


def _approved_records_for_update(
    db: Session,
    refs: list[RerankModelRefInput],
    existing: Mapping[int, _ApprovedRecord],
    updated_by: int,
) -> list[_ApprovedRecord]:
    """Validate all approved refs with one batched public-model query."""
    if not refs:
        return []
    ids = [ref.id for ref in refs]
    kinds = (
        db.query(Kind)
        .populate_existing()
        .filter(
            Kind.id.in_(ids),
            Kind.kind == "Model",
            Kind.user_id == 0,
            Kind.is_active.is_(True),
        )
        .all()
    )
    kinds_by_id = {kind.id: kind for kind in kinds}
    records: list[_ApprovedRecord] = []
    for ref in refs:
        kind = kinds_by_id.get(ref.id)
        if kind is None or kind.name != ref.name or kind.namespace != ref.namespace:
            raise HTTPException(
                status_code=422,
                detail=f"Public rerank model {ref.namespace}/{ref.name} not found",
            )
        if resolve_model_category((kind.json or {}).get("spec")) != "rerank":
            raise HTTPException(
                status_code=422, detail="Selected model is not a rerank model"
            )
        fingerprint = model_fingerprint(kind)
        reason = _endpoint_validation_reason(kind, fingerprint)
        if reason is not None:
            raise HTTPException(
                status_code=422,
                detail=f"Selected rerank model is not usable: {reason}",
            )
        previous = existing.get(kind.id)
        if (
            previous is not None
            and previous.name == kind.name
            and previous.namespace == kind.namespace
            and previous.fingerprint == fingerprint
        ):
            approved_at = previous.approved_at
            approved_by = previous.approved_by
        else:
            approved_at = datetime.now(timezone.utc).isoformat()
            approved_by = updated_by
        records.append(
            _ApprovedRecord(
                id=kind.id,
                name=kind.name,
                namespace=kind.namespace,
                fingerprint=fingerprint,
                approved_at=approved_at,
                approved_by=approved_by,
            )
        )
    return records


def save_system_policy(
    db: Session,
    update: KnowledgeRerankPolicyUpdate,
    *,
    updated_by: int,
) -> KnowledgeRerankPolicyResponse:
    version, current, row = load_stored_policy(db)
    if _version_conflict(update.expected_version, version):
        raise HTTPException(
            status_code=409,
            detail="Knowledge rerank policy changed; reload before saving",
        )
    if len({item.id for item in update.approved_models}) != len(update.approved_models):
        raise HTTPException(status_code=422, detail="Duplicate rerank model approval")
    existing = {record.id: record for record in current.approved_models}
    records = _approved_records_for_update(
        db, update.approved_models, existing, updated_by
    )
    records_by_id = {record.id: record for record in records}
    default_ref: Optional[_ApprovedRef] = None
    if update.default_model is not None:
        record = records_by_id.get(update.default_model.id)
        if (
            record is None
            or record.name != update.default_model.name
            or record.namespace != update.default_model.namespace
        ):
            raise HTTPException(
                status_code=422,
                detail="Default rerank model must be explicitly approved",
            )
        default_ref = _ApprovedRef(
            id=record.id, name=record.name, namespace=record.namespace
        )
    if update.enabled and default_ref is None:
        raise HTTPException(
            status_code=422, detail="Enabled rerank policy requires a default model"
        )
    stored = _StoredPolicy(
        enabled=update.enabled,
        default_model=default_ref,
        approved_models=records,
    )
    serialized = json.dumps(
        stored.model_dump(mode="json", exclude_none=False), ensure_ascii=False
    )
    if not _policy_fits_capacity(serialized):
        raise HTTPException(
            status_code=422, detail="Knowledge rerank policy exceeds maximum size"
        )
    if row is None:
        row = SystemConfig(
            config_key=SYSTEM_CONFIG_KEY,
            config_value=json.loads(serialized),
            version=1,
            updated_by=updated_by,
        )
        db.add(row)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail="Knowledge rerank policy changed; reload before saving",
            ) from None
        db.refresh(row)
    else:
        expected = version
        updated = (
            db.query(SystemConfig)
            .filter(
                SystemConfig.id == row.id,
                SystemConfig.version == expected,
            )
            .update(
                {
                    SystemConfig._config_value: serialized,
                    SystemConfig.version: expected + 1,
                    SystemConfig.updated_by: updated_by,
                },
                synchronize_session=False,
            )
        )
        if updated != 1:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail="Knowledge rerank policy changed; reload before saving",
            )
        db.commit()
        db.expire_all()
    return build_admin_response(db)


def _task_team_for_policy(
    db: Session,
    *,
    user: User,
    task_id: int,
    subtask_id: int | None,
    execution_subtask_id: int | None,
) -> Optional[Kind]:
    task = task_store.get_active_task(db, task_id=task_id)
    if task is None or not task_access_store.is_member(
        db, task_id=task_id, user_id=user.id
    ):
        return None
    trigger = _validated_trigger_subtask(
        db,
        task=task,
        user=user,
        subtask_id=subtask_id,
        execution_subtask_id=execution_subtask_id,
    )
    if trigger is None:
        return None
    try:
        task_crd = Task.model_validate(task.json)
    except ValueError:
        return None
    team = resolve_task_ref_team(db, task_crd, task.user_id)
    if team is None or not team.is_active or team.kind != "Team":
        return None
    if trigger.team_id != team.id:
        return None
    if team_share_service.get_resource_for_use(db, team.id, user.id) is None:
        return None
    return team


def _validated_trigger_subtask(
    db: Session,
    *,
    task: Any,
    user: User,
    subtask_id: int | None,
    execution_subtask_id: int | None,
) -> Optional[Subtask]:
    if subtask_id is not None:
        subtask = subtask_store.get_basic_by_id(db, subtask_id=subtask_id)
        if not _valid_user_subtask(subtask, task=task, user=user):
            return None
        if execution_subtask_id is not None:
            execution = subtask_store.get_basic_by_id(
                db, subtask_id=execution_subtask_id
            )
            trigger = _trigger_for_execution(db, task=task, execution=execution)
            if trigger is None or trigger.id != subtask.id:
                return None
        return subtask
    if execution_subtask_id is None:
        return None
    execution = subtask_store.get_basic_by_id(db, subtask_id=execution_subtask_id)
    return _trigger_for_execution(db, task=task, execution=execution)


def _valid_user_subtask(subtask: Optional[Subtask], *, task: Any, user: User) -> bool:
    if (
        subtask is None
        or subtask.task_id != task.id
        or subtask.role != SubtaskRole.USER
        or subtask.user_id != task.user_id
    ):
        return False
    sender = subtask.sender_user_id or subtask.user_id
    return sender == user.id


def _trigger_for_execution(
    db: Session, *, task: Any, execution: Optional[Subtask]
) -> Optional[Subtask]:
    if (
        execution is None
        or execution.task_id != task.id
        or execution.role != SubtaskRole.ASSISTANT
        or execution.user_id != task.user_id
    ):
        return None
    triggers = subtask_store.list_by_task_message_id_and_role(
        db,
        task_id=task.id,
        message_id=execution.parent_id,
        role=SubtaskRole.USER,
    )
    if len(triggers) != 1:
        return None
    trigger = triggers[0]
    if trigger.user_id != task.user_id or trigger.team_id != execution.team_id:
        return None
    return trigger


def _team_rerank_policy(team: Kind) -> Optional[TeamKnowledgeRerankPolicy]:
    raw = ((team.json or {}).get("spec") or {}).get("knowledgeRerank")
    if raw is None:
        return TeamKnowledgeRerankPolicy()
    if not isinstance(raw, Mapping):
        return None
    try:
        return TeamKnowledgeRerankPolicy.model_validate(raw)
    except ValueError:
        return None


def _resolve_approved_target(
    db: Session,
    record: _ApprovedRecord,
    user: User,
    team_id: int | None,
) -> Optional[EffectiveRerankTarget]:
    kind = _kind_by_id(db, record.id)
    if kind is None or kind.name != record.name or kind.namespace != record.namespace:
        return None
    if resolve_model_category((kind.json or {}).get("spec")) != "rerank":
        return None
    if not is_public_model_visible(kind.json):
        return None
    if not is_public_model_allowed_for_user(kind.json, user.user_name):
        return None
    fingerprint = model_fingerprint(kind)
    if fingerprint != record.fingerprint:
        return None
    spec = (kind.json or {}).get("spec")
    if not isinstance(spec, Mapping):
        return None
    try:
        endpoint = build_rerank_endpoint(
            spec, resource_id=kind.id, fingerprint=fingerprint
        )
    except RerankSkipped:
        return None
    return EffectiveRerankTarget(
        endpoint=endpoint,
        model_id=kind.id,
        name=kind.name,
        namespace=kind.namespace,
        fingerprint=fingerprint,
        team_id=team_id,
    )


def effective_rerank_target(
    db: Session,
    *,
    user_id: int,
    task_id: int | None = None,
    subtask_id: int | None = None,
    execution_subtask_id: int | None = None,
) -> Optional[EffectiveRerankTarget]:
    """Resolve the effective approved model for one verified caller context."""
    _, policy, _ = load_stored_policy(db)
    if not policy.enabled or policy.default_model is None:
        return None
    user = db.get(User, user_id, populate_existing=True)
    if user is None or not user.is_active:
        raise RerankAccessDenied("Access denied to current user")
    team: Optional[Kind] = None
    if task_id is not None:
        team = _task_team_for_policy(
            db,
            user=user,
            task_id=task_id,
            subtask_id=subtask_id,
            execution_subtask_id=execution_subtask_id,
        )
        if team is None:
            raise RerankAccessDenied("Access denied to task or agent")
    elif subtask_id is not None or execution_subtask_id is not None:
        raise RerankAccessDenied("Access denied to task or agent")
    selected_ref = policy.default_model
    if team is not None:
        team_policy = _team_rerank_policy(team)
        if team_policy is None or team_policy.mode == "disabled":
            return None
        if team_policy.mode == "override":
            if team_policy.modelRef is None:
                return None
            record = next(
                (
                    item
                    for item in policy.approved_models
                    if item.name == team_policy.modelRef.name
                    and item.namespace == team_policy.modelRef.namespace
                ),
                None,
            )
            if record is None:
                return None
            selected_ref = _ApprovedRef(
                id=record.id, name=record.name, namespace=record.namespace
            )
        elif team_policy.mode != "inherit":
            return None
    record = next(
        (
            item
            for item in policy.approved_models
            if item.id == selected_ref.id
            and item.name == selected_ref.name
            and item.namespace == selected_ref.namespace
        ),
        None,
    )
    if record is None:
        return None
    return _resolve_approved_target(
        db, record, user, team.id if team is not None else None
    )


def system_rerank_enabled(db: Session) -> bool:
    """Cheap fail-closed gate used before attempting candidate retrieval."""
    row = _load_policy_row(db)
    if row is None:
        return False
    value = row.config_value or {}
    if not isinstance(value, Mapping) or value.get("enabled") is not True:
        return False
    default_model = value.get("default_model")
    return isinstance(default_model, Mapping)


def get_team_rerank_options(db: Session, user: User) -> TeamRerankOptionsResponse:
    """Return approved trusted model references for the agent editor."""
    _, policy, _ = load_stored_policy(db)
    public_kinds = _public_rerank_kinds(db)
    by_id = {kind.id: kind for kind in public_kinds}
    models: list[RerankModelRefView] = []
    valid_ids: set[int] = set()
    for record in policy.approved_models:
        kind = by_id.get(record.id)
        valid, _reason = _approval_status(kind, record)
        if (
            valid
            and kind is not None
            and is_public_model_visible(kind.json)
            and is_public_model_allowed_for_user(kind.json, user.user_name)
        ):
            valid_ids.add(record.id)
            models.append(_model_ref_view(kind))
    default_view: Optional[RerankModelRefView] = None
    default_valid = False
    if policy.default_model is not None:
        record = next(
            (
                item
                for item in policy.approved_models
                if item.id == policy.default_model.id
                and item.name == policy.default_model.name
                and item.namespace == policy.default_model.namespace
            ),
            None,
        )
        kind = by_id.get(policy.default_model.id)
        if kind is not None:
            default_view = _model_ref_view(kind)
        elif record is not None:
            default_view = _ref_view(record, None)
        default_valid = bool(record and record.id in valid_ids)
    return TeamRerankOptionsResponse(
        system_enabled=policy.enabled,
        default_model=default_view,
        default_model_valid=default_valid,
        models=models,
    )
