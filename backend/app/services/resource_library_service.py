# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Capability Center service backed by existing CRD resources."""

from __future__ import annotations

import base64
import json
import logging
from copy import deepcopy
from datetime import datetime, timezone
from time import perf_counter
from typing import Any, Iterable

from fastapi import HTTPException
from sqlalchemy import (
    Float,
    Integer,
    LargeBinary,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    or_,
    select,
)
from sqlalchemy.orm import Session, aliased
from sqlalchemy.orm.attributes import flag_modified
from sqlalchemy.sql.selectable import Subquery

from app.models.kind import Kind
from app.models.marketplace_resource import MarketplaceResource
from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.skill_search import PREFIX_LENGTH, bindings, documents, prefixes
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.schemas.namespace import GroupRole
from app.schemas.resource_library import (
    ResourceLibraryAgentBindings,
    ResourceLibraryCreateListingRequest,
    ResourceLibraryDiscoveryList,
    ResourceLibraryInstall,
    ResourceLibraryInstallList,
    ResourceLibraryListing,
    ResourceLibraryListingList,
    ResourceLibraryPublicationUpdateRequest,
    ResourceLibraryReferenceUsage,
    ResourceLibrarySkillActions,
    ResourceLibraryVersion,
)
from app.services.capability_reference_service import (
    REFERENCE_KINDS,
    ensure_capability_reference,
    has_personal_capability_reference,
    sync_group_capability_references,
)
from app.services.git_skill.utils import get_saved_git_location
from app.services.group_member_helper import iter_user_groups_with_roles
from app.services.group_permission import (
    check_group_permission,
    get_effective_roles_in_groups,
)
from app.services.marketplace_tag_service import marketplace_tag_service
from app.services.skill_binding_service import SKILL_BINDING_KIND, skill_binding_service
from app.utils.model_capability import get_model_capability_description

LEGACY_CAPABILITY_INSTALLATION_KIND = "CapabilityInstallation"
RESOURCE_KIND_BY_TYPE = {
    "agent": "Team",
    "skill": "Skill",
    "model": "Model",
    "shell": "Shell",
    "retriever": "Retriever",
    "template": "Template",
}
RESOURCE_TYPE_BY_KIND = {value: key for key, value in RESOURCE_KIND_BY_TYPE.items()}
FEATURED_RECOMMENDATION_SCORE = 80
logger = logging.getLogger(__name__)


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _resource_json_text(db: Session, path: str):
    value = func.json_extract(Kind.json, path)
    if db.get_bind().dialect.name == "mysql":
        value = func.json_unquote(value)
    return func.coalesce(value, "")


def _system_marketplace_recommendation_score_expression(db: Session):
    score = _resource_json_text(db, "$.spec.capability.marketplace.recommendationScore")
    return case(
        (score == "", 0),
        else_=cast(score, Integer),
    )


def _escape_sql_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _group_skill_search_matches(keyword: str, is_mysql: bool):
    # UTF-8 never ends in 0xff. Incrementing the final byte gives the exclusive
    # upper bound for every indexed suffix starting with this prefix.
    prefix = keyword[:PREFIX_LENGTH].encode()
    upper = prefix[:-1] + bytes([prefix[-1] + 1])
    low_key = func.unhex(prefix.hex()) if is_mysql else prefix
    high_key = func.unhex(upper.hex()) if is_mysql else upper
    matches = select(prefixes.c.skill_id).where(
        prefixes.c.prefix >= low_key, prefixes.c.prefix < high_key
    )
    if len(keyword) > PREFIX_LENGTH:
        matches = matches.join(documents, documents.c.skill_id == prefixes.c.skill_id)
        exact = func.unhex(keyword.encode().hex()) if is_mysql else keyword.encode()
        matches = matches.where(
            func.instr(cast(documents.c.search_text, LargeBinary), exact) > 0
        )
    # The semijoin can begin with the team index for a narrow scope and a
    # common prefix, or with the prefix index when the keyword is selective.
    return matches


def _group_skill_binding_source(binding, is_mysql: bool):
    spec = binding.json["spec"]
    ref = spec["skillRef"]
    source_key = func.trim(
        func.coalesce(ref["skillId"].as_string(), ref["skill_id"].as_string())
    )
    source_path = case(
        (ref["skillId"].as_string().is_not(None), "$.spec.skillRef.skillId"),
        else_="$.spec.skillRef.skill_id",
    )
    # Older bindings can contain fractional JSON numbers but not decimal strings.
    if is_mysql:
        source_type = func.json_type(func.json_extract(binding.json, source_path))
        fractional = source_type.in_(("DOUBLE", "DECIMAL"))
        truncated = cast(func.truncate(source_key, 0), Integer)
    else:
        fractional = func.json_type(binding.json, source_path) == "real"
        truncated = cast(cast(source_key, Float), Integer)
    source_id = case((fractional, truncated), else_=cast(source_key, Integer))
    valid = (
        cast(spec["targetType"].as_string(), LargeBinary) == b"group",
        cast(spec["targetId"].as_string(), LargeBinary)
        == cast(binding.namespace, LargeBinary),
        or_(fractional, source_key.regexp_match("^[+]?[0-9]+$")),
    )
    return source_id, valid


def _marketplace_config(source: Kind) -> dict[str, Any]:
    payload = source.json if isinstance(source.json, dict) else {}
    spec = payload.get("spec", {})
    capability = spec.get("capability", {}) if isinstance(spec, dict) else {}
    if not isinstance(capability, dict):
        return {}
    marketplace = capability.get("marketplace", {})
    return marketplace if isinstance(marketplace, dict) else {}


def _marketplace_recommendation_score(source: Kind) -> int:
    configured = _marketplace_config(source).get("recommendationScore")
    if configured is None:
        return 0
    try:
        return max(0, min(100, int(configured)))
    except (TypeError, ValueError):
        return 0


def _marketplace_examples(source: Kind) -> list[dict[str, str]]:
    examples = _marketplace_config(source).get("exampleConversations", [])
    return examples if isinstance(examples, list) else []


def _is_visible_discovery_resource(source: Kind) -> bool:
    if source.kind == "Template":
        return source.json.get("spec", {}).get("category") == "collaboration"
    if source.user_id != 0 or source.kind != "Skill":
        return True
    spec = source.json.get("spec", {}) if isinstance(source.json, dict) else {}
    return not isinstance(spec, dict) or spec.get("visible", True) is not False


def _encode_discovery_cursor(
    recommendation_score: int | None,
    updated_at: datetime,
    kind_id: int,
) -> str:
    payload = {
        "updated_at": updated_at.isoformat(),
        "kind_id": kind_id,
    }
    if recommendation_score is not None:
        payload["recommendation_score"] = recommendation_score
    payload = json.dumps(payload, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=")


def _decode_discovery_cursor(cursor: str) -> tuple[int | None, datetime, int]:
    try:
        padding = "=" * (-len(cursor) % 4)
        payload = json.loads(base64.urlsafe_b64decode(f"{cursor}{padding}").decode())
        updated_at = datetime.fromisoformat(payload["updated_at"])
        kind_id = int(payload["kind_id"])
        recommendation_score = (
            int(payload["recommendation_score"])
            if "recommendation_score" in payload
            else None
        )
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail="Invalid discovery cursor") from exc
    if updated_at.tzinfo is not None:
        updated_at = updated_at.astimezone(timezone.utc).replace(tzinfo=None)
    if (
        recommendation_score is not None and not 0 <= recommendation_score <= 100
    ) or kind_id <= 0:
        raise HTTPException(status_code=400, detail="Invalid discovery cursor")
    return recommendation_score, updated_at, kind_id


class ResourceLibraryService:
    """Publish, discover, and install Team and Skill capabilities."""

    def list_public(
        self,
        db: Session,
        *,
        user_id: int,
        resource_type: str | None,
        keyword: str | None,
        tags: list[str],
        limit: int,
        cursor: str | None = None,
        target_namespace: str = "default",
        system_only: bool = False,
        featured_only: bool = False,
    ) -> ResourceLibraryDiscoveryList:
        kinds = (
            [RESOURCE_KIND_BY_TYPE[resource_type]]
            if resource_type
            else list(RESOURCE_TYPE_BY_KIND)
        )
        system_kinds = kinds
        if target_namespace != "default":
            system_kinds = [kind for kind in kinds if kind != "Team"]

        system_sort_time = Kind.updated_at
        system_recommendation_score = (
            _system_marketplace_recommendation_score_expression(db)
        )
        system_query = db.query(
            Kind,
            Kind.updated_at.label("sort_time"),
            literal(0).label("install_count"),
            system_recommendation_score.label("recommendation_score"),
        ).filter(Kind.user_id == 0, Kind.kind.in_(system_kinds), Kind.is_active == True)
        template_filter = or_(
            Kind.kind != "Template",
            _resource_json_text(db, "$.spec.category") == "collaboration",
        )
        system_query = system_query.filter(template_filter)
        if featured_only:
            system_query = system_query.filter(
                system_recommendation_score >= FEATURED_RECOMMENDATION_SCORE
            )

        published_sort_time = MarketplaceResource.updated_at
        published_recommendation_score = MarketplaceResource.recommendation_score
        published_query = (
            db.query(
                Kind,
                MarketplaceResource.updated_at.label("sort_time"),
                MarketplaceResource.install_count.label("install_count"),
                MarketplaceResource.recommendation_score.label("recommendation_score"),
            )
            .select_from(MarketplaceResource)
            .join(Kind, Kind.id == MarketplaceResource.kind_id)
            .filter(
                Kind.user_id != 0,
                Kind.kind.in_(kinds),
                Kind.is_active == True,
            )
        )
        if resource_type:
            published_query = published_query.filter(
                MarketplaceResource.resource_type == resource_type
            )
        published_query = published_query.filter(template_filter)
        if featured_only:
            published_query = published_query.filter(
                MarketplaceResource.recommendation_score
                >= FEATURED_RECOMMENDATION_SCORE
            )

        normalized_keyword = (keyword or "").strip().lower()
        should_hide_installed_skills = (
            target_namespace == "default" and not tags and not normalized_keyword
        )
        if should_hide_installed_skills:
            installed_skill_ids = skill_binding_service.list_user_default_skill_ids(
                db, user_id
            )
            if installed_skill_ids:
                installed_filter = or_(
                    Kind.kind != "Skill",
                    Kind.id.notin_(installed_skill_ids),
                )
                system_query = system_query.filter(installed_filter)
                published_query = published_query.filter(installed_filter)

        if normalized_keyword:
            keyword_pattern = f"%{_escape_sql_like(normalized_keyword)}%"
            searchable_fields = [
                Kind.name,
                _resource_json_text(db, "$.spec.capability.displayName"),
                _resource_json_text(db, "$.spec.displayName"),
                _resource_json_text(db, "$.metadata.displayName"),
                case(
                    (
                        Kind.kind != "Skill",
                        _resource_json_text(db, "$.spec.capability.description"),
                    ),
                    else_="",
                ),
                _resource_json_text(db, "$.spec.description"),
                _resource_json_text(db, "$.spec.capability.tags"),
                _resource_json_text(db, "$.spec.tags"),
            ]
            keyword_filter = or_(
                *[
                    func.lower(field).like(keyword_pattern, escape="\\")
                    for field in searchable_fields
                ]
            )
            system_query = system_query.filter(keyword_filter)
            published_query = published_query.filter(keyword_filter)

        for tag in {item.strip().lower() for item in tags if item.strip()}:
            encoded_tag = json.dumps(tag, ensure_ascii=False)[1:-1]
            tag_pattern = f'%"{_escape_sql_like(encoded_tag)}"%'
            tag_filter = func.lower(
                _resource_json_text(db, "$.spec.capability.tags")
            ).like(tag_pattern, escape="\\")
            system_query = system_query.filter(tag_filter)
            published_query = published_query.filter(tag_filter)

        scan_position = _decode_discovery_cursor(cursor) if cursor else None
        uses_legacy_cursor = scan_position is not None and scan_position[0] is None
        batch_size = limit + 1

        def fetch_visible_rows(query, recommendation_score, sort_time):
            rows = []
            query_position = scan_position
            ordered_query = (
                query.order_by(sort_time.desc(), Kind.id.desc())
                if uses_legacy_cursor
                else query.order_by(
                    recommendation_score.desc(),
                    sort_time.desc(),
                    Kind.id.desc(),
                )
            )
            while len(rows) <= limit:
                batch_query = ordered_query
                if query_position:
                    cursor_score, cursor_time, cursor_kind_id = query_position
                    if cursor_score is None:
                        batch_query = batch_query.filter(
                            or_(
                                sort_time < cursor_time,
                                and_(
                                    sort_time == cursor_time,
                                    Kind.id < cursor_kind_id,
                                ),
                            )
                        )
                    else:
                        batch_query = batch_query.filter(
                            or_(
                                recommendation_score < cursor_score,
                                and_(
                                    recommendation_score == cursor_score,
                                    or_(
                                        sort_time < cursor_time,
                                        and_(
                                            sort_time == cursor_time,
                                            Kind.id < cursor_kind_id,
                                        ),
                                    ),
                                ),
                            ),
                        )
                batch_rows = batch_query.limit(batch_size).all()
                if not batch_rows:
                    break
                for row in batch_rows:
                    if _is_visible_discovery_resource(row[0]):
                        rows.append(row)
                        if len(rows) > limit:
                            break
                if len(rows) > limit or len(batch_rows) < batch_size:
                    break
                last_kind, last_sort_time, _, last_score = batch_rows[-1]
                query_position = (
                    None if uses_legacy_cursor else last_score,
                    last_sort_time,
                    last_kind.id,
                )
            return rows

        rows = fetch_visible_rows(
            system_query,
            system_recommendation_score,
            system_sort_time,
        )
        if not system_only:
            rows.extend(
                fetch_visible_rows(
                    published_query,
                    published_recommendation_score,
                    published_sort_time,
                )
            )
        rows.sort(
            key=(
                (lambda row: (row[1], row[0].id))
                if uses_legacy_cursor
                else (lambda row: (row[3], row[1], row[0].id))
            ),
            reverse=True,
        )

        has_more = len(rows) > limit
        page_rows = rows[:limit]
        page_items = [row[0] for row in page_rows]
        install_counts = {row[0].id: row[2] for row in page_rows}
        next_cursor = None
        if has_more and page_rows:
            last_kind, last_sort_time, _, last_score = page_rows[-1]
            next_cursor = _encode_discovery_cursor(
                None if uses_legacy_cursor else last_score,
                last_sort_time,
                last_kind.id,
            )
        return ResourceLibraryDiscoveryList(
            items=[
                self.to_listing(
                    db,
                    item,
                    user_id=user_id,
                    install_count=install_counts.get(item.id),
                )
                for item in page_items
            ],
            has_more=has_more,
            next_cursor=next_cursor,
            limit=limit,
        )

    def get_public_listing(
        self, db: Session, *, listing_id: int, user_id: int
    ) -> ResourceLibraryListing:
        source = self._get_source(db, listing_id)
        if not self._is_public(source):
            raise HTTPException(status_code=404, detail="Capability not found")
        return self.to_listing(db, source, user_id=user_id)

    def get_manageable_publication(
        self,
        db: Session,
        *,
        listing_id: int,
        current_user: User,
    ) -> ResourceLibraryListing:
        """Get publication settings for a resource the current user can manage."""
        source = self._get_source(db, listing_id)
        self._require_publish_permission(db, source, current_user)
        return self.to_listing(db, source, user_id=current_user.id)

    def get_manageable_publication_by_source(
        self,
        db: Session,
        *,
        resource_type: str,
        source_name: str,
        source_namespace: str,
        current_user: User,
    ) -> ResourceLibraryListing:
        """Get sharing settings using the source Kind identity."""
        source = self._resolve_source_identity(
            db,
            resource_type=resource_type,
            source_name=source_name,
            source_namespace=source_namespace,
            current_user=current_user,
        )
        self._require_publish_permission(db, source, current_user)
        return self.to_listing(db, source, user_id=current_user.id)

    def publish(
        self,
        db: Session,
        *,
        request: ResourceLibraryCreateListingRequest,
        current_user: User,
    ) -> ResourceLibraryListing:
        source = self._resolve_publish_source(db, request, current_user)
        expected_kind = RESOURCE_KIND_BY_TYPE[request.resource_type]
        if source.kind != expected_kind:
            raise HTTPException(status_code=400, detail="Resource type does not match")
        if source.kind == "Template":
            if self._spec(source).get("category") != "collaboration":
                raise HTTPException(
                    status_code=404, detail="Capability resource not found"
                )
            if request.version != self._spec(source).get("version"):
                raise HTTPException(
                    status_code=409, detail="Template version does not match"
                )
        self._require_publish_permission(db, source, current_user)
        if source.kind == "Team":
            self._validate_agent_dependencies(db, source)

        options = request.manifest_options
        target_groups = self._normalize_group_names(request.target_groups)
        allow_personal_install = (
            request.allow_personal_install
            if request.allow_personal_install is not None
            else bool(options.get("allow_personal_install", True))
        )
        allow_group_install = (
            request.allow_group_install
            if request.allow_group_install is not None
            else bool(options.get("allow_group_install", True))
        )
        if source.kind in REFERENCE_KINDS:
            for group_name in target_groups:
                self._require_target_namespace_permission(
                    db,
                    target_namespace=group_name,
                    user_id=current_user.id,
                )
            try:
                sync_group_capability_references(
                    db,
                    source=source,
                    group_names=target_groups,
                    user_id=current_user.id,
                )
            except ValueError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
        marketplace_tags = request.tags
        if source.kind in {"Team", "Skill"}:
            marketplace_tags = marketplace_tag_service.validate_resource_tags(
                db,
                request.tags,
                require_nonempty=request.status == "published",
            )
        capability = {
            "visibility": ("public" if request.status == "published" else "private"),
            "publishStatus": request.status,
            "displayName": request.display_name.strip(),
            "description": request.description,
            "icon": request.icon,
            "tags": self._normalize_tags(marketplace_tags),
            "version": request.version.strip(),
            "publishedAt": _iso_now(),
            "publishedBy": current_user.id,
            "updatedBy": current_user.id,
            "updatedAt": _iso_now(),
            "allowPersonalInstall": allow_personal_install,
            "allowGroupInstall": allow_group_install,
        }
        if source.kind == "Model" and request.description is None:
            capability["description"] = get_model_capability_description(
                self._spec(source).get("capability")
            )
        if source.kind != "Team":
            capability["targetGroups"] = target_groups
        if request.example_conversations and source.kind != "Team":
            raise HTTPException(
                status_code=400,
                detail="Example conversations are only supported for Agents",
            )
        marketplace = capability.setdefault("marketplace", {})
        if not isinstance(marketplace, dict):
            marketplace = {}
            capability["marketplace"] = marketplace
        if source.kind == "Team":
            marketplace["exampleConversations"] = [
                item.model_dump() for item in request.example_conversations
            ]
        self._set_capability(source, capability)
        self._sync_publication_index(db, source)
        db.commit()
        db.refresh(source)
        return self.to_listing(db, source, user_id=current_user.id)

    def update_publication(
        self,
        db: Session,
        *,
        listing_id: int,
        request: ResourceLibraryPublicationUpdateRequest,
        current_user: User,
    ) -> ResourceLibraryListing:
        source = self._get_source(db, listing_id)
        self._require_publish_permission(db, source, current_user)
        capability = self._capability(source)
        if not capability:
            capability = {
                **self._effective_capability(source),
                "displayName": self._display_name(source),
                "description": self._description(source),
                "icon": self._icon(source),
                "tags": [],
                "publishedAt": source.created_at.replace(
                    tzinfo=timezone.utc
                ).isoformat(),
                "publishedBy": source.user_id,
            }
        capability.pop("listingName", None)

        updates = request.model_dump(exclude_unset=True)
        if (
            source.kind == "Template"
            and "version" in updates
            and updates["version"] != self._spec(source).get("version")
        ):
            raise HTTPException(
                status_code=409, detail="Template version does not match"
            )
        field_map = {
            "display_name": "displayName",
            "description": "description",
            "icon": "icon",
            "version": "version",
            "allow_personal_install": "allowPersonalInstall",
            "allow_group_install": "allowGroupInstall",
        }
        for request_field, capability_field in field_map.items():
            if request_field in updates:
                capability[capability_field] = updates[request_field]
        if "tags" in updates:
            marketplace_tags = updates["tags"] or []
            if source.kind in {"Team", "Skill"}:
                marketplace_tags = marketplace_tag_service.validate_resource_tags(
                    db,
                    marketplace_tags,
                    existing_tags=list(capability.get("tags") or []),
                    require_nonempty=updates.get(
                        "status", capability.get("publishStatus")
                    )
                    == "published",
                )
            capability["tags"] = self._normalize_tags(marketplace_tags)
        elif (
            source.kind in {"Team", "Skill"}
            and updates.get("status") == "published"
            and capability.get("publishStatus") != "published"
        ):
            capability["tags"] = marketplace_tag_service.validate_resource_tags(
                db,
                list(capability.get("tags") or []),
                existing_tags=list(capability.get("tags") or []),
                require_nonempty=True,
            )
        if "target_groups" in updates:
            target_groups = self._normalize_group_names(updates["target_groups"] or [])
            previous_target_groups = self._normalize_group_names(
                capability.get("targetGroups") or []
            )
            if target_groups:
                capability["allowGroupInstall"] = True
            if source.kind == "Team":
                self._sync_agent_group_members(
                    db,
                    source=source,
                    group_names=target_groups,
                    installed_by=current_user.id,
                )
                self._delete_legacy_agent_installations(db, source.id)
                capability.pop("targetGroups", None)
            elif source.kind == "Skill":
                for group_name in target_groups:
                    skill_binding_service.add_group_skill(
                        db,
                        group_namespace=group_name,
                        skill_id=source.id,
                        created_by=current_user.id,
                        commit=False,
                    )
                for group_name in set(previous_target_groups) - set(target_groups):
                    skill_binding_service.remove_group_skill(
                        db,
                        group_namespace=group_name,
                        skill_id=source.id,
                        removed_by=current_user.id,
                        commit=False,
                    )
                capability["targetGroups"] = target_groups
            else:
                for group_name in target_groups:
                    self._require_target_namespace_permission(
                        db,
                        target_namespace=group_name,
                        user_id=current_user.id,
                    )
                try:
                    sync_group_capability_references(
                        db,
                        source=source,
                        group_names=target_groups,
                        user_id=current_user.id,
                    )
                except ValueError as exc:
                    raise HTTPException(status_code=404, detail=str(exc)) from exc
                capability["targetGroups"] = target_groups
        if "status" in updates:
            capability["publishStatus"] = updates["status"]
            capability["visibility"] = (
                "public" if updates["status"] == "published" else "private"
            )
        if "example_conversations" in updates:
            if source.kind != "Team" and updates["example_conversations"]:
                raise HTTPException(
                    status_code=400,
                    detail="Example conversations are only supported for Agents",
                )
            if source.kind == "Team":
                marketplace = capability.setdefault("marketplace", {})
                if not isinstance(marketplace, dict):
                    marketplace = {}
                    capability["marketplace"] = marketplace
                marketplace["exampleConversations"] = updates["example_conversations"]
        capability["updatedBy"] = current_user.id
        capability["updatedAt"] = _iso_now()
        self._set_capability(source, capability)
        self._sync_publication_index(db, source)
        db.commit()
        db.refresh(source)
        return self.to_listing(db, source, user_id=current_user.id)

    def list_published(
        self,
        db: Session,
        *,
        current_user: User,
        resource_type: str | None,
        page: int,
        limit: int,
    ) -> ResourceLibraryListingList:
        started_at = perf_counter()
        phase_started_at = perf_counter()
        publication_query = db.query(MarketplaceResource).filter(
            MarketplaceResource.owner_user_id == current_user.id
        )
        if resource_type:
            publication_query = publication_query.filter(
                MarketplaceResource.resource_type == resource_type
            )
        total = publication_query.order_by(None).count()
        count_ms = (perf_counter() - phase_started_at) * 1000

        phase_started_at = perf_counter()
        publications = (
            publication_query.order_by(
                MarketplaceResource.updated_at.desc(),
                MarketplaceResource.kind_id.desc(),
            )
            .offset((page - 1) * limit)
            .limit(limit)
            .all()
        )
        index_page_ms = (perf_counter() - phase_started_at) * 1000

        phase_started_at = perf_counter()
        kind_ids = [publication.kind_id for publication in publications]
        resources = (
            db.query(Kind)
            .filter(
                Kind.id.in_(kind_ids),
                Kind.is_active == True,
            )
            .all()
            if kind_ids
            else []
        )
        resource_by_id = {resource.id: resource for resource in resources}
        kind_batch_ms = (perf_counter() - phase_started_at) * 1000

        phase_started_at = perf_counter()
        items = [
            self.to_listing(
                db,
                resource_by_id[publication.kind_id],
                user_id=current_user.id,
                install_count=publication.install_count,
            )
            for publication in publications
            if publication.kind_id in resource_by_id
        ]
        serialize_ms = (perf_counter() - phase_started_at) * 1000
        result = ResourceLibraryListingList(
            items=items,
            total=total,
            page=page,
            limit=limit,
        )
        logger.info(
            "[resource_library_timing] my_published user_id=%s resource_type=%s "
            "page=%s limit=%s total=%s index_rows=%s kind_rows=%s items=%s "
            "count_ms=%.2f index_page_ms=%.2f kind_batch_ms=%.2f "
            "serialize_ms=%.2f total_ms=%.2f",
            current_user.id,
            resource_type,
            page,
            limit,
            total,
            len(publications),
            len(resources),
            len(items),
            count_ms,
            index_page_ms,
            kind_batch_ms,
            serialize_ms,
            (perf_counter() - started_at) * 1000,
        )
        return result

    def install(
        self,
        db: Session,
        *,
        listing_id: int,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryInstall:
        source = self._get_source(db, listing_id)
        if not self._is_public(source):
            raise HTTPException(status_code=404, detail="Capability not found")
        source = (
            db.query(Kind)
            .filter(Kind.id == source.id, Kind.is_active == True)
            .with_for_update()
            .one()
        )
        if source.kind == "Team" and source.user_id == 0:
            raise HTTPException(
                status_code=409,
                detail="System agents are globally available and cannot be installed",
            )
        if source.kind in REFERENCE_KINDS and source.user_id == 0:
            raise HTTPException(
                status_code=409,
                detail=(
                    "System capabilities are globally available and cannot be installed"
                ),
            )
        capability = self._effective_capability(source)
        self._require_install_permission(
            db,
            capability=capability,
            target_namespace=target_namespace,
            user_id=current_user.id,
        )
        if source.kind == "Skill":
            return self._install_skill(
                db,
                source=source,
                target_namespace=target_namespace,
                current_user=current_user,
            )
        if source.kind == "Team":
            return self._install_agent(
                db,
                source=source,
                target_namespace=target_namespace,
                current_user=current_user,
            )
        return self._install_kind_reference(
            db,
            source=source,
            target_namespace=target_namespace,
            current_user=current_user,
        )

    def bind_agent(
        self,
        db: Session,
        *,
        agent_id: int,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryInstall:
        """Publish an Agent to a personal or group scope by reference."""
        source = self._get_source(db, agent_id, expected_kind="Team")
        self._require_publish_permission(db, source, current_user)
        if source.user_id == 0:
            raise HTTPException(
                status_code=409,
                detail="System agents are globally available and do not need bindings",
            )
        self._require_target_namespace_permission(
            db,
            target_namespace=target_namespace,
            user_id=current_user.id,
        )
        return self._bind_agent_reference(
            db,
            source=source,
            target_namespace=target_namespace,
            installed_by=current_user.id,
        )

    def get_agent_bindings(
        self,
        db: Session,
        *,
        agent_id: int,
        current_user: User,
    ) -> ResourceLibraryAgentBindings:
        """Return every effective scope that references one canonical Agent."""
        source = self._get_source(db, agent_id, expected_kind="Team")
        self._require_publish_permission(db, source, current_user)
        return self._agent_bindings_response(db, source, current_user.id)

    def sync_agent_bindings(
        self,
        db: Session,
        *,
        agent_id: int,
        group_names: list[str],
        current_user: User,
    ) -> ResourceLibraryAgentBindings:
        """Replace extra group references to one canonical Agent."""
        source = self._get_source(db, agent_id, expected_kind="Team")
        self._require_publish_permission(db, source, current_user)
        if source.user_id == 0:
            raise HTTPException(
                status_code=409,
                detail="System agents are globally available and do not need bindings",
            )
        self._sync_agent_group_members(
            db,
            source=source,
            group_names=self._normalize_group_names(group_names),
            installed_by=current_user.id,
        )
        self._delete_legacy_agent_installations(db, source.id)
        db.commit()
        return self._agent_bindings_response(db, source, current_user.id)

    def list_installs(
        self,
        db: Session,
        *,
        current_user: User,
        resource_type: str | None,
        page: int,
        limit: int,
    ) -> ResourceLibraryInstallList:
        installs = self._personal_install_responses(db, current_user.id, resource_type)
        installs.sort(key=lambda item: (item.updated_at, item.id), reverse=True)
        page_items = installs[(page - 1) * limit : page * limit]
        return ResourceLibraryInstallList(
            items=page_items,
            total=len(installs),
            page=page,
            limit=limit,
        )

    def list_group_installs(
        self,
        db: Session,
        *,
        group_namespace: str,
        current_user: User,
        resource_type: str | None,
        page: int,
        limit: int,
    ) -> ResourceLibraryInstallList:
        if not check_group_permission(
            db, current_user.id, group_namespace, GroupRole.Reporter
        ):
            return ResourceLibraryInstallList(
                items=[],
                total=0,
                page=page,
                limit=limit,
            )

        installs = self._group_install_responses(
            db,
            group_namespace=group_namespace,
            user_id=current_user.id,
            resource_type=resource_type,
        )
        return self._paginate_installs(installs, page=page, limit=limit)

    def list_group_installs_batch(
        self,
        db: Session,
        *,
        group_namespaces: list[str],
        current_user: User,
        resource_type: str | None,
        page: int,
        limit: int,
        keyword: str | None = None,
    ) -> ResourceLibraryInstallList:
        installs: list[ResourceLibraryInstall] = []
        unique_namespaces = list(dict.fromkeys(group_namespaces))
        if resource_type == "skill":
            memberships = self._group_skill_memberships(
                db, current_user.id, unique_namespaces
            )
            discovery_roles = get_effective_roles_in_groups(
                db, current_user.id, unique_namespaces, memberships=memberships
            )
            binding_roles = get_effective_roles_in_groups(
                db,
                current_user.id,
                unique_namespaces,
                memberships=[row for row in memberships if row[2] != "namespace"],
            )
            readable_namespaces = [
                name
                for name, role in discovery_roles.items()
                if has_permission(role, GroupRole.Reporter)
            ]
            return self._list_group_skill_installs_batch(
                db,
                readable_namespaces,
                [
                    name
                    for name in readable_namespaces
                    if name in binding_roles
                    and has_permission(binding_roles[name], GroupRole.Reporter)
                ],
                current_user,
                page,
                limit,
                keyword,
            )
        effective_roles = get_effective_roles_in_groups(
            db, current_user.id, unique_namespaces
        )
        for group_namespace in unique_namespaces:
            role = effective_roles.get(group_namespace)
            if role is None or not has_permission(role, GroupRole.Reporter):
                continue
            installs.extend(
                self._group_install_responses(
                    db,
                    group_namespace=group_namespace,
                    user_id=current_user.id,
                    resource_type=resource_type,
                )
            )
        return self._paginate_installs(installs, page=page, limit=limit)

    @staticmethod
    def _group_skill_memberships(
        db: Session,
        user_id: int,
        namespaces: list[str],
    ) -> list[tuple[str, str, str | None, str | None]]:
        if not namespaces:
            return []
        ancestors = sorted(
            {
                "/".join(name.split("/")[:depth])
                for name in namespaces
                for depth in range(1, name.count("/") + 2)
            }
        )
        return iter_user_groups_with_roles(
            db, user_id, deduplicate=False, group_names=ancestors
        )

    def _list_group_skill_installs_batch(
        self,
        db: Session,
        namespaces: list[str],
        binding_namespaces: list[str],
        current_user: User,
        page: int,
        limit: int,
        keyword: str | None,
    ) -> ResourceLibraryInstallList:
        if not namespaces:
            return ResourceLibraryInstallList(items=[], total=0, page=page, limit=limit)
        candidates = self._group_skill_install_candidates(
            db, namespaces, binding_namespaces, keyword
        )
        query = db.query(candidates)
        has_keyword = bool(keyword and keyword.strip())
        # Count the matched result set in the page query.
        page_query = query
        count_query = db.query(func.count()).select_from(candidates)
        if has_keyword:
            page_query = query.add_columns(func.count().over().label("search_total"))
        total = 0 if has_keyword else count_query.scalar()
        rows = (
            page_query.order_by(
                candidates.c.updated_at.desc(), candidates.c.install_id.desc()
            )
            .offset((page - 1) * limit)
            .limit(limit)
            .all()
        )
        if has_keyword:
            if rows:
                total = rows[0].search_total
            elif page > 1:
                total = count_query.scalar()
        ids = {row.install_id for row in rows} | {row.skill_id for row in rows}
        by_id = (
            {kind.id: kind for kind in db.query(Kind).filter(Kind.id.in_(ids)).all()}
            if ids
            else {}
        )
        sources = {
            row.skill_id: by_id[row.skill_id] for row in rows if row.skill_id in by_id
        }
        source_namespaces = sorted(
            {skill.namespace for skill in sources.values()} - {"default"}
        )
        source_memberships = self._group_skill_memberships(
            db, current_user.id, source_namespaces
        )
        source_roles = get_effective_roles_in_groups(
            db,
            current_user.id,
            source_namespaces,
            memberships=[row for row in source_memberships if row[2] != "namespace"],
        )
        default_scope = self._group_default_skill_scope(
            sources.values(), current_user.id, source_roles
        )
        actions = self._group_skill_actions(
            sources.values(), current_user, default_scope, source_roles
        )
        listings = self._group_skill_install_listings(
            db, sources, current_user.id, default_scope
        )
        items = []
        for row in rows:
            if row.skill_id not in listings or row.install_id not in by_id:
                continue
            skill = sources[row.skill_id]
            listing = listings[skill.id]
            item = (
                self._group_owned_skill_response(skill, listing)
                if row.install_id == row.skill_id
                else self._skill_binding_response(
                    db, by_id[row.install_id], skill, current_user.id, listing=listing
                )
            )
            item.skill_actions = actions[skill.id]
            author = self._spec(skill).get("author")
            if isinstance(author, str):
                item.skill_author = author
            items.append(item)
        return ResourceLibraryInstallList(
            items=items, total=total, page=page, limit=limit
        )

    def _group_skill_install_candidates(
        self,
        db: Session,
        namespaces: list[str],
        binding_namespaces: list[str],
        keyword: str | None = None,
    ) -> Subquery:
        visibility_path = "$.spec.visible"
        is_mysql = db.get_bind().dialect.name == "mysql"
        if is_mysql:
            visibility = func.json_extract(Kind.json, visibility_path)
            hidden = (func.json_type(visibility) == "BOOLEAN") & (
                func.json_unquote(visibility) == "false"
            )
            visible = hidden.is_not(True)
        else:
            visible = func.json_type(Kind.json, visibility_path).is_distinct_from(
                "false"
            )

        normalized_keyword = (keyword or "").strip().lower()
        owned = db.query(
            Kind.id.label("install_id"),
            Kind.id.label("skill_id"),
            Kind.updated_at.label("updated_at"),
        ).filter(
            Kind.kind == "Skill",
            Kind.is_active.is_(True),
            Kind.namespace.in_(namespaces),
            visible,
        )
        if normalized_keyword:
            matches = _group_skill_search_matches(normalized_keyword, is_mysql)
            return self._searched_group_skill_candidates(
                db,
                owned.filter(Kind.id.in_(matches)),
                matches,
                binding_namespaces,
                visible,
                is_mysql,
            )
        if not binding_namespaces:
            return owned.subquery()
        binding = aliased(Kind)
        source_id, valid = _group_skill_binding_source(binding, is_mysql)
        bound = (
            db.query(binding.id, Kind.id, binding.updated_at)
            .select_from(binding)
            .join(Kind, Kind.id == source_id)
            .filter(
                binding.kind == SKILL_BINDING_KIND,
                binding.is_active.is_(True),
                binding.namespace.in_(binding_namespaces),
                *valid,
                Kind.kind == "Skill",
                Kind.is_active.is_(True),
                visible,
                Kind.namespace != binding.namespace,
            )
        )
        return owned.union_all(bound).subquery()

    def _searched_group_skill_candidates(
        self,
        db: Session,
        owned,
        matches,
        binding_namespaces: list[str],
        visible,
        is_mysql: bool,
    ) -> Subquery:
        if not binding_namespaces:
            return owned.subquery()
        binding = aliased(Kind)
        source_id, valid = _group_skill_binding_source(binding, is_mysql)
        bound = (
            db.query(binding.id, Kind.id, binding.updated_at)
            .select_from(binding)
            .join(bindings, bindings.c.binding_id == binding.id)
            .join(Kind, Kind.id == bindings.c.skill_id)
            .filter(
                binding.kind == SKILL_BINDING_KIND,
                binding.is_active.is_(True),
                binding.namespace.in_(binding_namespaces),
                source_id == Kind.id,
                *valid,
                Kind.kind == "Skill",
                Kind.is_active.is_(True),
                Kind.id.in_(matches),
                Kind.namespace != binding.namespace,
                visible,
            )
        )
        return owned.union_all(bound).subquery()

    def _group_default_skill_scope(
        self, skills: Iterable[Kind], user_id: int, roles: dict[str, GroupRole]
    ) -> set[int]:
        direct = set()
        team_sources = {}
        for skill in skills:
            if skill_binding_service.has_direct_skill_access(skill, user_id):
                direct.add(skill.id)
            elif skill.namespace != "default":
                team_sources[skill.id] = skill.namespace
        return direct | {
            skill_id
            for skill_id, namespace in team_sources.items()
            if namespace in roles
            and has_permission(roles[namespace], GroupRole.Reporter)
        }

    def _group_skill_actions(
        self,
        skills: Iterable[Kind],
        current_user: User,
        default_scope: set[int],
        roles: dict[str, GroupRole],
    ) -> dict[int, ResourceLibrarySkillActions]:
        is_admin = current_user.role == "admin"
        actions_by_id = {}
        for skill in skills:
            owner = skill.user_id == current_user.id
            role = roles.get(skill.namespace)
            group_maintainer = role is not None and has_permission(
                role, GroupRole.Maintainer
            )
            manageable = skill.user_id != 0 and (is_admin or owner or group_maintainer)
            source = self._spec(skill).get("source")
            actions_by_id[skill.id] = ResourceLibrarySkillActions(
                can_edit=manageable,
                can_edit_share_scope=manageable
                and (
                    is_admin
                    or group_maintainer
                    or (owner and skill.namespace == "default")
                ),
                can_update_from_git=manageable
                and get_saved_git_location(source) is not None,
                can_download=skill.user_id != 0,
                can_enable_default=skill.id in default_scope,
            )
        return actions_by_id

    def _group_skill_install_listings(
        self,
        db: Session,
        sources: dict[int, Kind],
        user_id: int,
        default_scope: set[int],
    ) -> dict[int, ResourceLibraryListing]:
        if not sources:
            return {}
        publisher_ids = {
            self._capability_publisher_id(self._effective_capability(skill))
            or skill.user_id
            for skill in sources.values()
        }
        publishers = dict(
            db.query(User.id, User.user_name).filter(User.id.in_(publisher_ids)).all()
        )
        counts = dict(
            db.query(MarketplaceResource.kind_id, MarketplaceResource.install_count)
            .filter(MarketplaceResource.kind_id.in_(sources))
            .all()
        )
        default_ids = skill_binding_service.list_user_default_skill_ids_in_scope(
            db, user_id, default_scope
        )
        return {
            skill.id: self.to_listing(
                db,
                skill,
                user_id=user_id,
                install_count=counts.get(skill.id, 0),
                publisher_names=publishers,
                is_installed=skill.id in default_ids,
            )
            for skill in sources.values()
        }

    def _group_install_responses(
        self,
        db: Session,
        *,
        group_namespace: str,
        user_id: int,
        resource_type: str | None,
    ) -> list[ResourceLibraryInstall]:
        installs: list[ResourceLibraryInstall] = []
        if resource_type in {None, "agent"}:
            group_owned_agents = self._group_owned_agent_responses(
                db,
                group_namespace=group_namespace,
                user_id=user_id,
            )
            group_owned_ids = {item.listing_id for item in group_owned_agents}
            group_bindings = self._group_agent_install_responses(
                db,
                group_namespace=group_namespace,
                user_id=user_id,
            )
            installs.extend(group_owned_agents)
            installs.extend(
                item
                for item in group_bindings
                if item.listing_id not in group_owned_ids
            )
        if resource_type in {None, "skill"}:
            group_owned_skills = self._group_owned_skill_responses(
                db,
                group_namespace=group_namespace,
                user_id=user_id,
            )
            group_owned_names = {
                item.listing.name for item in group_owned_skills if item.listing
            }
            group_bindings = self._skill_binding_responses(
                db,
                skill_binding_service.list_group_bindings(db, group_namespace, user_id),
                user_id,
            )
            installs.extend(group_owned_skills)
            installs.extend(
                item
                for item in group_bindings
                if not item.listing or item.listing.name not in group_owned_names
            )
        return installs

    def _paginate_installs(
        self,
        installs: list[ResourceLibraryInstall],
        *,
        page: int,
        limit: int,
    ) -> ResourceLibraryInstallList:
        installs.sort(key=lambda item: (item.updated_at, item.id), reverse=True)
        page_items = installs[(page - 1) * limit : page * limit]
        return ResourceLibraryInstallList(
            items=page_items,
            total=len(installs),
            page=page,
            limit=limit,
        )

    def to_listing(
        self,
        db: Session,
        source: Kind,
        *,
        user_id: int,
        install_count: int | None = None,
        publisher_names: dict[int, str] | None = None,
        is_installed: bool | None = None,
    ) -> ResourceLibraryListing:
        capability = self._effective_capability(source)
        resource_type = RESOURCE_TYPE_BY_KIND[source.kind]
        version = (
            self._source_version(source)
            if source.kind in {"Skill", "Template"}
            else str(capability.get("version") or self._source_version(source))
        )
        status = capability.get("publishStatus", "published")
        publisher_user_id = self._capability_publisher_id(capability)
        resolved_publisher_user_id = (
            source.user_id if publisher_user_id is None else publisher_user_id
        )
        publisher_name = None
        if publisher_names is not None:
            publisher_name = publisher_names.get(resolved_publisher_user_id)
        elif resolved_publisher_user_id > 0:
            publisher = db.get(User, resolved_publisher_user_id)
            publisher_name = publisher.user_name if publisher is not None else None
        if source.user_id == 0:
            display_name = self._display_name(source) or capability.get("displayName")
            icon = self._icon(source) or capability.get("icon")
        else:
            display_name = capability.get("displayName") or self._display_name(source)
            icon = capability.get("icon") or self._icon(source)
        if source.kind == "Skill":
            description = self._description(source)
        elif source.user_id == 0:
            description = self._description(source) or capability.get("description")
        else:
            description = capability.get("description") or self._description(source)
        return ResourceLibraryListing(
            id=source.id,
            resource_type=resource_type,
            name=source.name,
            display_name=str(display_name),
            description=description,
            icon=icon,
            tags=list(capability.get("tags") or []),
            feature_tags=self._tags(source) if source.kind == "Skill" else [],
            publisher_user_id=resolved_publisher_user_id,
            publisher_user_name=publisher_name,
            publisher_namespace=source.namespace,
            status="published" if status == "published" else "archived",
            current_version_id=source.id,
            current_version=ResourceLibraryVersion(
                id=source.id,
                listing_id=source.id,
                version=version,
                created_at=source.created_at,
                updated_at=source.updated_at,
            ),
            install_count=(
                install_count
                if install_count is not None
                else self._listing_install_count(db, source)
            ),
            is_installed=(
                self._is_personally_installed(db, source, user_id)
                if is_installed is None
                else is_installed
            ),
            example_conversations=(
                _marketplace_examples(source) if source.kind == "Team" else []
            ),
            bind_modes=self._bind_modes(source),
            allow_personal_install=bool(capability.get("allowPersonalInstall", True)),
            allow_group_install=bool(capability.get("allowGroupInstall", True)),
            target_groups=(
                self._agent_group_names(db, source)
                if source.kind == "Team"
                else self._normalize_group_names(capability.get("targetGroups") or [])
            ),
            created_at=source.created_at,
            updated_at=source.updated_at,
        )

    def _install_skill(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryInstall:
        if target_namespace == "default":
            was_installed = (
                source.id
                in skill_binding_service.list_user_default_skill_ids(
                    db, current_user.id
                )
            )
            binding = skill_binding_service.add_user_default_skill(
                db,
                user_id=current_user.id,
                skill_id=source.id,
                created_by=current_user.id,
                commit=False,
            )
        else:
            was_installed = skill_binding_service.is_skill_available_to_group(
                db,
                group_namespace=target_namespace,
                skill_id=source.id,
                user_id=current_user.id,
            )
            binding = skill_binding_service.add_group_skill(
                db,
                group_namespace=target_namespace,
                skill_id=source.id,
                created_by=current_user.id,
                commit=False,
            )
        if not was_installed:
            self._increment_publication_install_count(db, source.id)
        db.commit()
        db.refresh(binding)
        return self._skill_binding_response(db, binding, source, current_user.id)

    def _install_agent(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryInstall:
        self._validate_agent_dependencies(db, source)
        return self._bind_agent_reference(
            db,
            source=source,
            target_namespace=target_namespace,
            installed_by=current_user.id,
        )

    def _install_kind_reference(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryInstall:
        try:
            member, was_installed = ensure_capability_reference(
                db,
                source=source,
                target_namespace=target_namespace,
                user_id=current_user.id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        if not was_installed:
            self._increment_publication_install_count(db, source.id)
        db.commit()
        db.refresh(member)
        resource_type = RESOURCE_TYPE_BY_KIND[source.kind]
        return ResourceLibraryInstall(
            id=member.id,
            listing_id=source.id,
            version_id=source.id,
            user_id=current_user.id,
            resource_type=resource_type,
            listing=self.to_listing(db, source, user_id=current_user.id),
            installed_kind_id=source.id,
            installed_reference={
                "namespace": target_namespace,
                "name": source.name,
                "kind": source.kind,
                "resource_type": resource_type,
            },
            installed_at=member.created_at,
            updated_at=member.updated_at,
        )

    def uninstall_kind_reference(
        self,
        db: Session,
        *,
        listing_id: int,
        target_namespace: str,
        current_user: User,
    ) -> None:
        entity_type = "user"
        entity_id = str(current_user.id)
        if target_namespace != "default":
            self._require_target_namespace_permission(
                db,
                target_namespace=target_namespace,
                user_id=current_user.id,
            )
            namespace = (
                db.query(Namespace)
                .filter(
                    Namespace.name == target_namespace,
                    Namespace.is_active.is_(True),
                )
                .first()
            )
            if namespace is None:
                raise HTTPException(status_code=404, detail="Target group not found")
            entity_type = "namespace"
            entity_id = str(namespace.id)

        member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_id == listing_id,
                ResourceMember.resource_type.in_(
                    REFERENCE_KINDS | {ResourceType.TEAM.value}
                ),
                ResourceMember.entity_type == entity_type,
                ResourceMember.entity_id == entity_id,
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .first()
        )
        if member is None:
            raise HTTPException(
                status_code=404, detail="Capability reference not found"
            )

        source = db.get(Kind, listing_id)
        if source is None or source.kind != member.resource_type:
            raise HTTPException(status_code=404, detail="Capability source not found")
        referenced_knowledge_bases = (
            self._find_knowledge_bases_using_retriever_reference(
                db,
                source=source,
                target_namespace=target_namespace,
                user_id=current_user.id,
            )
        )
        if referenced_knowledge_bases:
            knowledge_base_names = ", ".join(
                knowledge_base["name"] for knowledge_base in referenced_knowledge_bases
            )
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CAPABILITY_REFERENCE_IN_USE",
                    "message": (
                        f"Cannot unbind Retriever '{source.name}' because it is "
                        f"used by Knowledge Bases: {knowledge_base_names}. Change or "
                        "delete those Knowledge Bases first."
                    ),
                    "referenced_knowledge_bases": referenced_knowledge_bases,
                },
            )
        referenced_bots = self._find_bots_using_capability_reference(
            db,
            source=source,
            target_namespace=target_namespace,
            user_id=current_user.id,
        )
        if referenced_bots:
            bot_names = ", ".join(bot["name"] for bot in referenced_bots)
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CAPABILITY_REFERENCE_IN_USE",
                    "message": (
                        f"Cannot unbind {source.kind} '{source.name}' because it is "
                        f"used by Bots: {bot_names}. Change or delete those Bots first."
                    ),
                    "referenced_bots": referenced_bots,
                },
            )

        db.delete(member)
        db.commit()

    def get_kind_reference_usage(
        self,
        db: Session,
        *,
        listing_id: int,
        target_namespace: str,
        current_user: User,
    ) -> ResourceLibraryReferenceUsage:
        entity_type = "user"
        entity_id = str(current_user.id)
        if target_namespace != "default":
            self._require_target_namespace_permission(
                db,
                target_namespace=target_namespace,
                user_id=current_user.id,
            )
            namespace = (
                db.query(Namespace)
                .filter(
                    Namespace.name == target_namespace,
                    Namespace.is_active.is_(True),
                )
                .first()
            )
            if namespace is None:
                raise HTTPException(status_code=404, detail="Target group not found")
            entity_type = "namespace"
            entity_id = str(namespace.id)

        member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_id == listing_id,
                ResourceMember.resource_type.in_(REFERENCE_KINDS),
                ResourceMember.entity_type == entity_type,
                ResourceMember.entity_id == entity_id,
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .first()
        )
        if member is None:
            raise HTTPException(
                status_code=404, detail="Capability reference not found"
            )

        source = db.get(Kind, listing_id)
        if source is None or source.kind != member.resource_type:
            raise HTTPException(status_code=404, detail="Capability source not found")

        return ResourceLibraryReferenceUsage(
            referenced_bots=self._find_bots_using_capability_reference(
                db,
                source=source,
                target_namespace=target_namespace,
                user_id=current_user.id,
            ),
            referenced_knowledge_bases=(
                self._find_knowledge_bases_using_retriever_reference(
                    db,
                    source=source,
                    target_namespace=target_namespace,
                    user_id=current_user.id,
                )
            ),
        )

    def _find_bots_using_capability_reference(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        user_id: int,
    ) -> list[dict[str, Any]]:
        reference_field = {
            "Shell": "shellRef",
            "Model": "modelRef",
        }.get(source.kind)
        if reference_field is None:
            return []

        query = db.query(Kind).filter(
            Kind.kind == "Bot",
            Kind.is_active == True,
            _resource_json_text(db, f"$.spec.{reference_field}.name") == source.name,
            _resource_json_text(db, f"$.spec.{reference_field}.namespace")
            == target_namespace,
        )
        if target_namespace == "default":
            query = query.filter(Kind.user_id == user_id)

        return [
            {
                "id": bot.id,
                "name": bot.name,
                "namespace": bot.namespace,
            }
            for bot in query.order_by(Kind.id).all()
        ]

    def _find_knowledge_bases_using_retriever_reference(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        user_id: int,
    ) -> list[dict[str, Any]]:
        if source.kind != "Retriever":
            return []

        query = db.query(Kind).filter(
            Kind.kind == "KnowledgeBase",
            Kind.is_active == True,
            _resource_json_text(db, "$.spec.retrievalConfig.retriever_name")
            == source.name,
            _resource_json_text(db, "$.spec.retrievalConfig.retriever_namespace")
            == target_namespace,
        )
        if target_namespace == "default":
            query = query.filter(Kind.user_id == user_id)

        return [
            {
                "id": knowledge_base.id,
                "name": (
                    (knowledge_base.json.get("spec") or {}).get("name")
                    or knowledge_base.name
                ),
                "namespace": knowledge_base.namespace,
            }
            for knowledge_base in query.order_by(Kind.id).all()
        ]

    def _bind_agent_reference(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        installed_by: int,
        commit: bool = True,
    ) -> ResourceLibraryInstall:
        member, was_installed = self._ensure_agent_access_binding(
            db,
            source=source,
            target_namespace=target_namespace,
            installed_by=installed_by,
        )
        if not was_installed:
            self._increment_publication_install_count(db, source.id)
        self._delete_legacy_agent_installations(db, source.id)
        if commit:
            db.commit()
            db.refresh(member)
        return self._agent_member_response(
            db,
            member=member,
            source=source,
            target_namespace=target_namespace,
            user_id=installed_by,
        )

    def _ensure_agent_access_binding(
        self,
        db: Session,
        *,
        source: Kind,
        target_namespace: str,
        installed_by: int,
    ) -> tuple[ResourceMember, bool]:
        entity_type = "user"
        entity_id = str(installed_by)
        entity_display_name = ""
        if target_namespace != "default":
            namespace = (
                db.query(Namespace)
                .filter(
                    Namespace.name == target_namespace,
                    Namespace.is_active.is_(True),
                )
                .first()
            )
            if not namespace:
                raise HTTPException(status_code=404, detail="Target group not found")
            entity_type = "namespace"
            entity_id = str(namespace.id)
            entity_display_name = namespace.display_name or namespace.name

        member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.TEAM.value,
                ResourceMember.resource_id == source.id,
                ResourceMember.entity_type == entity_type,
                ResourceMember.entity_id == entity_id,
            )
            .first()
        )
        if member:
            was_installed = member.status == MemberStatus.APPROVED.value
            member.status = MemberStatus.APPROVED.value
            if not has_permission(member.role, BaseRole.Reporter):
                member.role = BaseRole.Reporter.value
            member.reviewed_by_user_id = installed_by
            member.reviewed_at = datetime.utcnow()
            member.updated_at = datetime.utcnow()
            return member, was_installed

        member = ResourceMember.create(
            resource_type=ResourceType.TEAM.value,
            resource_id=source.id,
            entity_type=entity_type,
            entity_id=entity_id,
            entity_display_name=entity_display_name,
            role=BaseRole.Reporter.value,
            status=MemberStatus.APPROVED.value,
            invited_by_user_id=installed_by,
            reviewed_by_user_id=installed_by,
            reviewed_at=datetime.utcnow(),
        )
        db.add(member)
        db.flush()
        return member, False

    def _agent_member_response(
        self,
        db: Session,
        *,
        member: ResourceMember,
        source: Kind,
        target_namespace: str,
        user_id: int,
    ) -> ResourceLibraryInstall:
        return ResourceLibraryInstall(
            id=member.id,
            listing_id=source.id,
            version_id=source.id,
            user_id=member.user_id,
            resource_type="agent",
            listing=self.to_listing(db, source, user_id=user_id),
            installed_kind_id=source.id,
            installed_reference={
                "namespace": target_namespace,
                "name": source.name,
                "kind": source.kind,
                "team_id": source.id,
                "resource_type": "agent",
            },
            installed_at=member.created_at,
            updated_at=member.updated_at,
        )

    def _sync_agent_group_members(
        self,
        db: Session,
        *,
        source: Kind,
        group_names: list[str],
        installed_by: int,
    ) -> None:
        intrinsic_group = source.namespace if source.namespace != "default" else None
        desired_names = {
            name for name in group_names if name and name != intrinsic_group
        }
        namespaces = (
            db.query(Namespace)
            .filter(
                Namespace.name.in_(desired_names),
                Namespace.is_active.is_(True),
            )
            .all()
            if desired_names
            else []
        )
        namespace_by_name = {namespace.name: namespace for namespace in namespaces}
        missing_names = desired_names - namespace_by_name.keys()
        if missing_names:
            raise HTTPException(status_code=404, detail="Target group not found")
        for group_name in desired_names:
            self._require_target_namespace_permission(
                db,
                target_namespace=group_name,
                user_id=installed_by,
            )

        current_members = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.TEAM.value,
                ResourceMember.resource_id == source.id,
                ResourceMember.entity_type == "namespace",
            )
            .all()
        )
        desired_ids = {
            str(namespace_by_name[group_name].id) for group_name in desired_names
        }
        for member in current_members:
            if member.entity_id not in desired_ids:
                db.delete(member)
        for group_name in desired_names:
            self._ensure_agent_access_binding(
                db,
                source=source,
                target_namespace=group_name,
                installed_by=installed_by,
            )
        db.flush()

    def _agent_bindings_response(
        self, db: Session, source: Kind, user_id: int
    ) -> ResourceLibraryAgentBindings:
        personal = source.namespace == "default" and source.user_id == user_id
        if not personal:
            personal = (
                db.query(ResourceMember.id)
                .filter(
                    ResourceMember.resource_type == ResourceType.TEAM.value,
                    ResourceMember.resource_id == source.id,
                    ResourceMember.entity_type == "user",
                    ResourceMember.entity_id == str(user_id),
                    ResourceMember.status == MemberStatus.APPROVED.value,
                )
                .first()
                is not None
            )
        return ResourceLibraryAgentBindings(
            agent_id=source.id,
            personal=personal,
            group_names=self._agent_group_names(db, source),
        )

    def _agent_group_names(self, db: Session, source: Kind) -> list[str]:
        group_names = [source.namespace] if source.namespace != "default" else []
        member_group_ids = [
            member.entity_id
            for member in db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.TEAM.value,
                ResourceMember.resource_id == source.id,
                ResourceMember.entity_type == "namespace",
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .all()
        ]
        if member_group_ids:
            namespace_ids: list[int] = []
            for value in member_group_ids:
                try:
                    namespace_ids.append(int(value))
                except (TypeError, ValueError):
                    continue
            namespaces = (
                db.query(Namespace)
                .filter(
                    Namespace.id.in_(namespace_ids),
                    Namespace.is_active.is_(True),
                )
                .order_by(Namespace.id)
                .all()
            )
            group_names.extend(namespace.name for namespace in namespaces)
        return self._normalize_group_names(group_names)

    def _delete_legacy_agent_installations(self, db: Session, source_id: int) -> None:
        legacy_rows = (
            db.query(Kind)
            .filter(
                Kind.kind == LEGACY_CAPABILITY_INSTALLATION_KIND,
                Kind.is_active == True,
            )
            .all()
        )
        for row in legacy_rows:
            if self._nested_int(self._spec(row), "sourceRef", "kindId") == source_id:
                db.delete(row)

    def _skill_binding_response(
        self,
        db: Session,
        binding: Kind,
        source: Kind,
        user_id: int,
        *,
        listing: ResourceLibraryListing | None = None,
    ) -> ResourceLibraryInstall:
        return ResourceLibraryInstall(
            id=binding.id,
            listing_id=source.id,
            version_id=source.id,
            user_id=binding.user_id,
            resource_type="skill",
            listing=listing or self.to_listing(db, source, user_id=user_id),
            installed_kind_id=binding.id,
            installed_reference={
                "namespace": binding.namespace,
                "name": source.name,
                "kind": "SkillBinding",
                "skill_id": source.id,
                "resource_type": "skill",
            },
            installed_at=binding.created_at,
            updated_at=binding.updated_at,
        )

    def _group_owned_skill_responses(
        self,
        db: Session,
        *,
        group_namespace: str,
        user_id: int,
    ) -> list[ResourceLibraryInstall]:
        skills = (
            db.query(Kind)
            .filter(
                Kind.kind == "Skill",
                Kind.namespace == group_namespace,
                Kind.is_active == True,
            )
            .all()
        )
        return [
            self._group_owned_skill_response(
                skill, self.to_listing(db, skill, user_id=user_id)
            )
            for skill in skills
        ]

    @staticmethod
    def _group_owned_skill_response(
        skill: Kind, listing: ResourceLibraryListing
    ) -> ResourceLibraryInstall:
        return ResourceLibraryInstall(
            id=skill.id,
            listing_id=skill.id,
            version_id=skill.id,
            user_id=skill.user_id,
            resource_type="skill",
            listing=listing,
            installed_kind_id=skill.id,
            installed_reference={
                "namespace": skill.namespace,
                "name": skill.name,
                "kind": "Skill",
                "skill_id": skill.id,
                "resource_type": "skill",
                "ownership": "group",
            },
            installed_at=skill.created_at,
            updated_at=skill.updated_at,
        )

    def _skill_binding_responses(
        self,
        db: Session,
        bindings: Iterable[Kind],
        user_id: int,
    ) -> list[ResourceLibraryInstall]:
        binding_list = list(bindings)
        source_ids = {
            self._nested_int(self._spec(binding), "skillRef", "skillId")
            for binding in binding_list
        }
        source_ids.discard(0)
        sources = (
            db.query(Kind)
            .filter(
                Kind.id.in_(source_ids),
                Kind.kind == "Skill",
                Kind.is_active == True,
            )
            .all()
            if source_ids
            else []
        )
        source_by_id = {source.id: source for source in sources}
        return [
            self._skill_binding_response(db, binding, source_by_id[source_id], user_id)
            for binding in binding_list
            if (
                source_id := self._nested_int(
                    self._spec(binding), "skillRef", "skillId"
                )
            )
            in source_by_id
        ]

    def _personal_install_responses(
        self, db: Session, user_id: int, resource_type: str | None
    ) -> list[ResourceLibraryInstall]:
        result: list[ResourceLibraryInstall] = []
        if resource_type in {None, "agent"}:
            members = (
                db.query(ResourceMember)
                .filter(
                    ResourceMember.resource_type == ResourceType.TEAM.value,
                    ResourceMember.entity_type == "user",
                    ResourceMember.entity_id == str(user_id),
                    ResourceMember.status == MemberStatus.APPROVED.value,
                )
                .all()
            )
            source_by_id = {
                source.id: source
                for source in db.query(Kind)
                .filter(
                    Kind.id.in_([member.resource_id for member in members]),
                    Kind.kind == "Team",
                    Kind.is_active == True,
                )
                .all()
            }
            result.extend(
                self._agent_member_response(
                    db,
                    member=member,
                    source=source_by_id[member.resource_id],
                    target_namespace="default",
                    user_id=user_id,
                )
                for member in members
                if member.resource_id in source_by_id
            )
        if resource_type in {None, "skill"}:
            result.extend(
                self._skill_binding_responses(
                    db,
                    skill_binding_service.list_user_default_bindings(db, user_id),
                    user_id,
                )
            )
        return result

    def _group_agent_install_responses(
        self,
        db: Session,
        *,
        group_namespace: str,
        user_id: int,
    ) -> list[ResourceLibraryInstall]:
        namespace = (
            db.query(Namespace)
            .filter(
                Namespace.name == group_namespace,
                Namespace.is_active.is_(True),
            )
            .first()
        )
        if not namespace:
            return []

        members = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.TEAM.value,
                ResourceMember.entity_type == "namespace",
                ResourceMember.entity_id == str(namespace.id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .all()
        )
        referenced_ids = {member.resource_id for member in members}
        sources = (
            db.query(Kind)
            .filter(
                Kind.kind == "Team",
                Kind.is_active == True,
                Kind.id.in_(referenced_ids),
            )
            .all()
            if referenced_ids
            else []
        )
        source_by_id = {source.id: source for source in sources}
        member_by_source_id = {
            member.resource_id: member
            for member in members
            if member.resource_id in source_by_id
        }
        result: list[ResourceLibraryInstall] = []
        for source_id, member in member_by_source_id.items():
            source = source_by_id[source_id]
            result.append(
                self._agent_member_response(
                    db,
                    member=member,
                    source=source,
                    target_namespace=group_namespace,
                    user_id=user_id,
                )
            )
        return result

    def _group_owned_agent_responses(
        self,
        db: Session,
        *,
        group_namespace: str,
        user_id: int,
    ) -> list[ResourceLibraryInstall]:
        agents = (
            db.query(Kind)
            .filter(
                Kind.kind == "Team",
                Kind.namespace == group_namespace,
                Kind.is_active.is_(True),
            )
            .all()
        )
        return [
            ResourceLibraryInstall(
                id=agent.id,
                listing_id=agent.id,
                version_id=agent.id,
                user_id=agent.user_id,
                resource_type="agent",
                listing=self.to_listing(db, agent, user_id=user_id),
                installed_kind_id=agent.id,
                installed_reference={
                    "namespace": group_namespace,
                    "name": agent.name,
                    "kind": "Team",
                    "team_id": agent.id,
                    "resource_type": "agent",
                    "ownership": "group",
                },
                installed_at=agent.created_at,
                updated_at=agent.updated_at,
            )
            for agent in agents
        ]

    def _query_resources(self, db: Session, resource_type: str | None) -> list[Kind]:
        kinds = (
            [RESOURCE_KIND_BY_TYPE[resource_type]]
            if resource_type
            else list(RESOURCE_TYPE_BY_KIND)
        )
        return (
            db.query(Kind)
            .filter(
                Kind.kind.in_(kinds),
                Kind.is_active == True,
                or_(
                    Kind.kind != "Template",
                    _resource_json_text(db, "$.spec.category") == "collaboration",
                ),
            )
            .all()
        )

    def _validate_agent_dependencies(self, db: Session, source: Kind) -> None:
        members = self._spec(source).get("members", [])
        for member in members if isinstance(members, list) else []:
            bot_ref = member.get("botRef", {}) if isinstance(member, dict) else {}
            bot = self._find_referenced_kind(
                db,
                kind="Bot",
                name=bot_ref.get("name"),
                namespace=bot_ref.get("namespace", source.namespace),
                owner_id=source.user_id,
            )
            if not bot:
                raise HTTPException(status_code=400, detail="Agent Bot not found")
            bot_spec = self._spec(bot)
            for ref_field, dependency_kind in (
                ("shellRef", "Shell"),
                ("modelRef", "Model"),
            ):
                reference = bot_spec.get(ref_field)
                if not isinstance(reference, dict) or not reference.get("name"):
                    continue
                dependency = self._find_referenced_kind(
                    db,
                    kind=dependency_kind,
                    name=reference.get("name"),
                    namespace=reference.get("namespace", bot.namespace),
                    owner_id=source.user_id,
                )
                if not dependency:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Agent {dependency_kind} not found",
                    )

    def _find_referenced_kind(
        self,
        db: Session,
        *,
        kind: str,
        name: Any,
        namespace: Any,
        owner_id: int,
    ) -> Kind | None:
        if not name:
            return None
        return (
            db.query(Kind)
            .filter(
                Kind.kind == kind,
                Kind.name == str(name),
                Kind.namespace == str(namespace or "default"),
                Kind.user_id.in_([owner_id, 0]),
                Kind.is_active == True,
            )
            .order_by(Kind.user_id.desc())
            .first()
        )

    def _require_install_permission(
        self,
        db: Session,
        *,
        capability: dict[str, Any],
        target_namespace: str,
        user_id: int,
    ) -> None:
        if target_namespace == "default":
            if not capability.get("allowPersonalInstall", True):
                raise HTTPException(status_code=403, detail="Personal install disabled")
            return
        if not capability.get("allowGroupInstall", True):
            raise HTTPException(status_code=403, detail="Group install disabled")
        self._require_target_namespace_permission(
            db,
            target_namespace=target_namespace,
            user_id=user_id,
        )

    def _require_target_namespace_permission(
        self,
        db: Session,
        *,
        target_namespace: str,
        user_id: int,
    ) -> None:
        if target_namespace == "default":
            return
        if not check_group_permission(
            db, user_id, target_namespace, GroupRole.Developer
        ):
            raise HTTPException(
                status_code=403,
                detail="Developer role is required to install into a group",
            )

    def _require_publish_permission(
        self, db: Session, source: Kind, current_user: User
    ) -> None:
        if not self._can_publish(db, source, current_user):
            raise HTTPException(status_code=403, detail="Publish permission denied")

    def _can_publish(self, db: Session, source: Kind, current_user: User) -> bool:
        if current_user.role == "admin":
            return True
        if source.user_id == current_user.id and source.namespace == "default":
            return True
        if source.namespace != "default":
            required_role = (
                GroupRole.Developer if source.kind == "Team" else GroupRole.Maintainer
            )
            return check_group_permission(
                db, current_user.id, source.namespace, required_role
            )
        return False

    def _is_public(self, source: Kind) -> bool:
        capability = self._capability(source)
        if source.user_id == 0:
            return (
                capability.get("visibility", "public") == "public"
                and capability.get("publishStatus", "published") == "published"
            )
        return (
            capability.get("visibility") == "public"
            and capability.get("publishStatus") == "published"
        )

    def _effective_capability(self, source: Kind) -> dict[str, Any]:
        capability = self._capability(source)
        if capability:
            return capability
        if source.user_id == 0:
            return {
                "visibility": "public",
                "publishStatus": "published",
                "version": self._source_version(source),
                "allowPersonalInstall": True,
                "allowGroupInstall": True,
            }
        return {
            "visibility": "group" if source.namespace != "default" else "private",
            "publishStatus": "draft",
            "version": self._source_version(source),
        }

    def _is_personally_installed(self, db: Session, source: Kind, user_id: int) -> bool:
        if source.kind == "Skill":
            return source.id in skill_binding_service.list_user_default_skill_ids(
                db, user_id
            )
        if (
            source.kind == "Template"
            and source.namespace == "default"
            and source.user_id == user_id
        ):
            return True
        if source.kind in REFERENCE_KINDS and source.user_id == 0:
            return True
        if source.kind in REFERENCE_KINDS:
            return has_personal_capability_reference(
                db,
                source=source,
                user_id=user_id,
            )
        if source.user_id == 0:
            return True
        if source.namespace == "default" and source.user_id == user_id:
            return True
        return (
            db.query(ResourceMember.id)
            .filter(
                ResourceMember.resource_type == ResourceType.TEAM.value,
                ResourceMember.resource_id == source.id,
                ResourceMember.entity_type == "user",
                ResourceMember.entity_id == str(user_id),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .first()
            is not None
        )

    def _listing_install_count(self, db: Session, source: Kind) -> int:
        publication = db.get(MarketplaceResource, source.id)
        return publication.install_count if publication else 0

    def _increment_publication_install_count(self, db: Session, source_id: int) -> None:
        (
            db.query(MarketplaceResource)
            .filter(MarketplaceResource.kind_id == source_id)
            .update(
                {
                    MarketplaceResource.install_count: (
                        MarketplaceResource.install_count + 1
                    )
                },
                synchronize_session="fetch",
            )
        )

    def _sync_publication_index(self, db: Session, source: Kind) -> None:
        publication = db.get(MarketplaceResource, source.id)
        should_index = source.user_id != 0 and self._is_public(source)
        if not should_index:
            if publication:
                db.delete(publication)
            return

        now = datetime.utcnow()
        if publication:
            publication.owner_user_id = source.user_id
            publication.resource_type = RESOURCE_TYPE_BY_KIND[source.kind]
            publication.updated_at = now
            return
        db.add(
            MarketplaceResource(
                kind_id=source.id,
                owner_user_id=source.user_id,
                resource_type=RESOURCE_TYPE_BY_KIND[source.kind],
                recommendation_score=0,
                install_count=0,
                published_at=now,
                updated_at=now,
            )
        )

    def _set_capability(self, source: Kind, capability: dict[str, Any]) -> None:
        if source.kind == "Skill":
            capability.pop("description", None)
            capability.pop("version", None)
        payload = deepcopy(source.json) if isinstance(source.json, dict) else {}
        spec = payload.setdefault("spec", {})
        spec["capability"] = capability
        source.json = payload
        flag_modified(source, "json")

    def _capability(self, source: Kind) -> dict[str, Any]:
        capability = self._spec(source).get("capability", {})
        return deepcopy(capability) if isinstance(capability, dict) else {}

    def _capability_publisher_id(self, capability: dict[str, Any]) -> int | None:
        published_by = capability.get("publishedBy")
        if isinstance(published_by, bool) or published_by is None:
            return None
        try:
            return int(published_by)
        except (TypeError, ValueError):
            return None

    def _normalize_group_names(self, values: Iterable[Any]) -> list[str]:
        """Normalize group namespaces while preserving the requested order."""
        result: list[str] = []
        seen: set[str] = set()
        for value in values:
            group_name = str(value).strip()
            if not group_name or group_name == "default" or group_name in seen:
                continue
            seen.add(group_name)
            result.append(group_name)
        return result

    def _spec(self, resource: Kind) -> dict[str, Any]:
        payload = resource.json if isinstance(resource.json, dict) else {}
        spec = payload.get("spec", {})
        return deepcopy(spec) if isinstance(spec, dict) else {}

    def _get_source(
        self, db: Session, source_id: int, expected_kind: str | None = None
    ) -> Kind:
        query = db.query(Kind).filter(Kind.id == source_id, Kind.is_active == True)
        if expected_kind:
            query = query.filter(Kind.kind == expected_kind)
        else:
            query = query.filter(Kind.kind.in_(list(RESOURCE_TYPE_BY_KIND)))
        source = query.first()
        if not source:
            raise HTTPException(status_code=404, detail="Capability resource not found")
        if (
            source.kind == "Template"
            and self._spec(source).get("category") != "collaboration"
        ):
            raise HTTPException(status_code=404, detail="Capability resource not found")
        return source

    def _resolve_publish_source(
        self,
        db: Session,
        request: ResourceLibraryCreateListingRequest,
        current_user: User,
    ) -> Kind:
        if request.source_id:
            return self._get_source(db, request.source_id)
        if not request.source_name:
            raise HTTPException(status_code=400, detail="Source resource is required")
        return self._resolve_source_identity(
            db,
            resource_type=request.resource_type,
            source_name=request.source_name,
            source_namespace=request.source_namespace,
            current_user=current_user,
        )

    def _resolve_source_identity(
        self,
        db: Session,
        *,
        resource_type: str,
        source_name: str,
        source_namespace: str,
        current_user: User,
    ) -> Kind:
        query = db.query(Kind).filter(
            Kind.kind == RESOURCE_KIND_BY_TYPE[resource_type],
            Kind.name == source_name,
            Kind.namespace == source_namespace,
            Kind.is_active == True,
        )
        if source_namespace == "default" and (
            current_user.role != "admin" or resource_type == "template"
        ):
            query = query.filter(Kind.user_id == current_user.id)
        source = query.order_by(Kind.id.desc()).first()
        if not source:
            raise HTTPException(status_code=404, detail="Capability resource not found")
        return source

    def _display_name(self, source: Kind) -> str:
        payload = source.json if isinstance(source.json, dict) else {}
        metadata = payload.get("metadata", {})
        spec = payload.get("spec", {})
        if source.kind in {"Skill", "Template"}:
            return str(
                spec.get("displayName") or metadata.get("displayName") or source.name
            )
        return str(metadata.get("displayName") or source.name)

    def _description(self, source: Kind) -> str | None:
        return self._spec(source).get("description")

    def _icon(self, source: Kind) -> str | None:
        return self._spec(source).get("icon")

    def _tags(self, source: Kind) -> list[str]:
        tags = self._spec(source).get("tags", [])
        return [str(tag) for tag in tags] if isinstance(tags, list) else []

    def _bind_modes(self, source: Kind) -> list[str]:
        if source.kind != "Team":
            return []
        bind_modes = self._spec(source).get("bind_mode", [])
        return (
            [str(mode) for mode in bind_modes] if isinstance(bind_modes, list) else []
        )

    def _source_version(self, source: Kind) -> str:
        return str(self._spec(source).get("version") or "1.0.0")

    def _normalize_tags(self, tags: list[str]) -> list[str]:
        result: list[str] = []
        seen: set[str] = set()
        for raw_tag in tags:
            tag = raw_tag.strip()
            normalized = tag.lower()
            if not tag or normalized in seen:
                continue
            seen.add(normalized)
            result.append(tag[:50])
        return result[:20]

    def _nested_int(self, payload: dict[str, Any], parent: str, key: str) -> int:
        nested = payload.get(parent, {})
        value = nested.get(key) if isinstance(nested, dict) else None
        try:
            return int(value)
        except (TypeError, ValueError):
            return 0


resource_library_service = ResourceLibraryService()
