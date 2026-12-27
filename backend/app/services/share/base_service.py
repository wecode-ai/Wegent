# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import secrets
from abc import ABC, abstractmethod
from datetime import datetime, timedelta
from typing import Dict, NamedTuple, Optional

from fastapi import HTTPException
from sqlalchemy import tuple_
from sqlalchemy.orm import Session

from app.models.namespace import Namespace
from app.models.resource_member import (
    APPROVED_MEMBER_STATUS_VALUES,
    KNOWLEDGE_BASE_RESOURCE_TYPE_VALUES,
    MemberStatus,
    ResourceMember,
    ResourceRole,
)
from app.models.share_link import ResourceType, ShareLink
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.schemas.share import (
    BatchResourceMemberResponse,
    FailedMemberResponse,
    MemberListResponse,
    PendingRequestListResponse,
    PendingRequestResponse,
    ResourceMemberResponse,
)
from app.services.external_entity_resolver import get_entity_resolver
from app.services.share.token_access import (
    hash_share_token,
    require_share_link_access,
    share_token_lookup,
)
from shared.telemetry.decorators import trace_sync

MemberInput = tuple[int, BaseRole, str | None, str | None, str | None]


_DisplayNames = dict[tuple[str, str], str | None]


def _load_display_names(
    db: Session, requested: dict[str, set[str]], names: _DisplayNames
) -> None:
    """Remember missing names as well as hits for this operation only."""
    for kind, ids in requested.items():
        missing = [eid for eid in ids if (kind, eid) not in names]
        if not missing:
            continue
        resolver = get_entity_resolver(kind)
        found = resolver.batch_get_display_names(db, missing) if resolver else {}
        for eid in missing:
            names[kind, eid] = found.get(eid)


class _MemberGrant(NamedTuple):
    entity_type: str
    entity_id: str
    role: BaseRole
    display_name: str | None = None

    @property
    def key(self) -> tuple[str, str]:
        return self.entity_type, self.entity_id

    def failure(self, error: str) -> FailedMemberResponse:
        if self.entity_type == "user":
            return FailedMemberResponse(user_id=int(self.entity_id), error=error)
        return FailedMemberResponse(
            user_id=0,
            entity_type=self.entity_type,
            entity_id=self.entity_id,
            error=error,
        )


class UnifiedShareService(ABC):
    """Share membership operations using the resource's own access policy."""

    def __init__(self, resource_type: ResourceType):
        """Initialize the share service for a specific resource type."""
        self.resource_type = resource_type

    @property
    def _resource_type_variants(self) -> list[str]:
        """Return resource_type values to query, handling legacy formats."""
        if self.resource_type == ResourceType.KNOWLEDGE_BASE:
            return list(KNOWLEDGE_BASE_RESOURCE_TYPE_VALUES)
        return [self.resource_type.value]

    @property
    def _approved_status_variants(self) -> list[str]:
        """Return approved status values to query, handling legacy case formats."""
        return list(APPROVED_MEMBER_STATUS_VALUES)

    @abstractmethod
    def _get_resource(
        self, db: Session, resource_id: int, user_id: int
    ) -> Optional[object]:
        """
        Fetch and validate the resource exists and user has access.

        Args:
            db: Database session
            resource_id: Resource ID
            user_id: Current user ID (for ownership check)

        Returns:
            Resource object if found and accessible, None otherwise
        """
        pass

    @abstractmethod
    def _get_resource_owner_id(self, resource: object) -> int:
        """Get owner user ID for the resource."""
        pass

    @abstractmethod
    def check_permission(
        self, db: Session, resource_id: int, user_id: int, required_role: BaseRole
    ) -> bool:
        """Evaluate the effective role with the resource's access policy."""

    def _require_manager(
        self, db: Session, resource_id: int, user_id: int, detail: str
    ) -> int:
        resource = self._get_resource(db, resource_id, user_id)
        if not resource:
            raise HTTPException(status_code=404, detail="Resource not found")
        owner_id = self._get_resource_owner_id(resource)
        if owner_id != user_id and not self.check_permission(
            db, resource_id, user_id, BaseRole.Maintainer
        ):
            raise HTTPException(status_code=403, detail=detail)
        return owner_id

    def _member_link(self, db: Session, resource_id: int, user_id: int) -> ShareLink:
        """Use one active tracking link for both individual and batch grants."""
        link = (
            db.query(ShareLink)
            .filter(
                ShareLink.resource_type.in_(self._resource_type_variants),
                ShareLink.resource_id == resource_id,
                ShareLink.is_active.is_(True),
            )
            .first()
        )
        if link is None:
            token = secrets.token_urlsafe(32)
            link = ShareLink(
                resource_type=self.resource_type.value,
                resource_id=resource_id,
                share_token=token,
                token_hash=hash_share_token(token),
                require_approval=True,
                default_role=ResourceRole.Reporter.value,
                expires_at=datetime.utcnow() + timedelta(days=365 * 100),
                created_by_user_id=user_id,
                is_active=True,
            )
            db.add(link)
            db.flush()
        return link

    def _grant_member(
        self,
        db: Session,
        existing: ResourceMember | None,
        *,
        resource_id: int,
        current_user_id: int,
        link_id: int,
        grant: _MemberGrant,
    ) -> ResourceMember:
        """Create or approve a binding, preserving its original invitation link."""
        now = datetime.utcnow()
        if existing is None:
            member = ResourceMember.create(
                resource_type=self.resource_type.value,
                resource_id=resource_id,
                entity_type=grant.entity_type,
                entity_id=grant.entity_id,
                share_link_id=link_id,
                entity_display_name=grant.display_name,
            )
            db.add(member)
        else:
            member = existing
            if not member.share_link_id:
                member.share_link_id = link_id
            if grant.display_name is not None:
                member.entity_display_name = grant.display_name
            member.updated_at = now
        member.set_role(grant.role.value)
        member.status = MemberStatus.APPROVED.value
        member.invited_by_user_id = current_user_id
        member.reviewed_by_user_id = current_user_id
        member.reviewed_at = now
        return member

    def _find_share_link(self, db: Session, share_token: str) -> Optional[ShareLink]:
        """Find an active share link by its token hash."""
        share_link = (
            db.query(ShareLink)
            .filter(
                share_token_lookup(share_token),
                ShareLink.is_active.is_(True),
            )
            .first()
        )
        return share_link

    def _require_link_access(
        self, db: Session, link: ShareLink, viewer_id: Optional[int]
    ) -> None:
        require_share_link_access(
            db,
            link,
            viewer_id,
            lambda uid: self._get_resource(db, link.resource_id, uid),
        )

    def get_members(
        self, db: Session, resource_id: int, user_id: int
    ) -> MemberListResponse:
        """Get all members of a resource."""
        # Validate resource access
        resource = self._get_resource(db, resource_id, user_id)
        if not resource:
            raise HTTPException(status_code=404, detail="Resource not found")

        # Note: Database may store resource_type in different formats (e.g., "KNOWLEDGE_BASE" vs "KnowledgeBase")
        # We need to query both formats to handle legacy data
        resource_type_variants = self._resource_type_variants
        approved_status_variants = self._approved_status_variants

        all_members = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(resource_type_variants),
                ResourceMember.resource_id == resource_id,
                ResourceMember.status.in_(approved_status_variants),
            )
            .all()
        )

        # Deduplicate members by user_id (for user-type) or (entity_type, entity_id)
        # This handles legacy data where the same user may have multiple records.
        # Approved records take precedence over pending ones.
        member_by_key: dict = {}
        for member in all_members:
            if member.entity_type and member.entity_type != "user" and member.entity_id:
                key = (member.entity_type, member.entity_id)
            else:
                key = member.user_id

            existing = member_by_key.get(key)
            if not existing or member.status == MemberStatus.APPROVED.value:
                member_by_key[key] = member

        responses = self._member_responses(db, list(member_by_key.values()))
        return MemberListResponse(members=responses, total=len(responses))

    def _member_responses(
        self,
        db: Session,
        members: list[ResourceMember],
        names: _DisplayNames | None = None,
    ) -> list[ResourceMemberResponse]:
        if not members:
            return []
        namespace_ids = set()
        # Collect external entity IDs by type for batch resolution
        external_entity_ids: dict[str, set[str]] = {}
        for m in members:
            if m.entity_display_name:
                continue
            if m.entity_type and m.entity_type != "user" and m.entity_id:
                if m.entity_type == "namespace":
                    try:
                        namespace_ids.add(int(m.entity_id))
                    except (ValueError, TypeError):
                        pass
                else:
                    external_entity_ids.setdefault(m.entity_type, set()).add(
                        m.entity_id
                    )

        namespace_map = {}
        if namespace_ids:
            namespaces = (
                db.query(Namespace.id, Namespace.display_name, Namespace.name)
                .filter(Namespace.id.in_(namespace_ids))
                .all()
            )
            namespace_map = {ns.id: (ns.display_name or ns.name) for ns in namespaces}

        if names is None:
            names = {}
        _load_display_names(db, external_entity_ids, names)

        # Populate user names
        user_ids = set()
        for m in members:
            user_ids.add(m.user_id)
            if m.invited_by_user_id:
                user_ids.add(m.invited_by_user_id)
            if m.reviewed_by_user_id:
                user_ids.add(m.reviewed_by_user_id)

        users = db.query(User).filter(User.id.in_(user_ids)).all()
        user_map = {u.id: u for u in users}

        return [
            self._member_to_response(
                m,
                user_map,
                db=db,
                namespace_map=namespace_map,
                external_display_names=names,
            )
            for m in members
        ]

    def add_member(
        self,
        db: Session,
        resource_id: int,
        current_user_id: int,
        target_user_id: int,
        role: BaseRole,
        entity_type: Optional[str] = None,
        entity_id: Optional[str] = None,
        entity_display_name: Optional[str] = None,
    ) -> ResourceMemberResponse:
        """Directly add a member to a resource."""
        self._require_manager(
            db, resource_id, current_user_id, "No permission to add members"
        )

        # Cannot add self
        if target_user_id == current_user_id and not entity_type:
            raise HTTPException(status_code=400, detail="Cannot add yourself")

        # Determine effective entity type
        eff_entity_type = entity_type if entity_type else "user"
        eff_entity_id = entity_id if entity_id else str(target_user_id)

        grant = _MemberGrant(eff_entity_type, eff_entity_id, role, entity_display_name)
        grants, failed, names = self._resolve_grants(db, [grant])
        if failed:
            raise HTTPException(status_code=400, detail=failed[0].error)

        # Check target user exists (only for user-type members)
        if eff_entity_type == "user":
            target_user = (
                db.query(User)
                .filter(User.id == target_user_id, User.is_active.is_(True))
                .first()
            )
            if not target_user:
                raise HTTPException(status_code=404, detail="Target user not found")
        existing = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(self._resource_type_variants),
                ResourceMember.resource_id == resource_id,
                ResourceMember.entity_type == eff_entity_type,
                ResourceMember.entity_id == eff_entity_id,
            )
            .first()
        )

        if existing and existing.status.lower() == MemberStatus.APPROVED.value:
            raise HTTPException(status_code=400, detail="User already has access")

        link_id = existing.share_link_id if existing else None
        member = self._grant_member(
            db,
            existing,
            resource_id=resource_id,
            current_user_id=current_user_id,
            link_id=link_id or self._member_link(db, resource_id, current_user_id).id,
            grant=grants[0],
        )
        db.commit()
        db.refresh(member)
        return self._member_responses(db, [member], names)[0]

    @staticmethod
    def _resolve_grants(
        db: Session,
        grants: list[_MemberGrant],
    ) -> tuple[list[_MemberGrant], list[FailedMemberResponse], _DisplayNames]:
        """Validate each entity type and resolve missing snapshots in batches."""
        accepted = []
        failed = []
        missing: dict[str, set[str]] = {}
        for grant in grants:
            kind = grant.entity_type
            if kind == "user":
                accepted.append(grant._replace(display_name=None))
                continue
            resolver = get_entity_resolver(kind)
            if not resolver and kind != "namespace":
                failed.append(grant.failure(f"Unknown entity type: {kind}"))
                continue
            if resolver and not resolver.requires_display_name_snapshot:
                grant = grant._replace(display_name=None)
            elif resolver and not grant.display_name:
                missing.setdefault(kind, set()).add(grant.entity_id)
            accepted.append(grant)

        names: _DisplayNames = {}
        _load_display_names(db, missing, names)
        resolved = [
            (
                grant._replace(display_name=names[grant.key])
                if not grant.display_name and grant.key in names
                else grant
            )
            for grant in accepted
        ]
        return resolved, failed, names

    def _existing_members(
        self, db: Session, resource_id: int, grants: list[_MemberGrant]
    ) -> dict[tuple[str, str], ResourceMember]:
        keys = {grant.key for grant in grants}
        if not keys:
            return {}
        members = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(self._resource_type_variants),
                ResourceMember.resource_id == resource_id,
                tuple_(ResourceMember.entity_type, ResourceMember.entity_id).in_(keys),
            )
            .all()
        )
        return {(member.entity_type, member.entity_id): member for member in members}

    @staticmethod
    def _batch_grants(
        db: Session,
        members: list[MemberInput],
    ) -> tuple[list[_MemberGrant], set[int]]:
        # Responses list users first and preserve request order within each group.
        users, entities = [], []
        user_ids = set()
        for user_id, role, kind, entity_id, name in members:
            if kind and kind != "user":
                entities.append(
                    _MemberGrant(kind, entity_id or str(user_id), role, name)
                )
            else:
                users.append(_MemberGrant("user", str(user_id), role))
                user_ids.add(user_id)
        if not user_ids:
            return entities, set()
        active = (
            db.query(User.id)
            .filter(User.id.in_(user_ids), User.is_active.is_(True))
            .all()
        )
        return users + entities, {user_id for user_id, in active}

    @trace_sync(
        span_name="share.batch_add_members",
        tracer_name="backend.services.share",
        extract_attributes=lambda self, db, resource_id, current_user_id, members_data: {
            "resource_id": resource_id,
            "current_user_id": current_user_id,
            "members_count": len(members_data),
        },
    )
    def batch_add_members(
        self,
        db: Session,
        resource_id: int,
        current_user_id: int,
        members_data: list[MemberInput],
    ) -> BatchResourceMemberResponse:
        """Validate and grant user and entity memberships in one transaction."""
        self._require_manager(
            db, resource_id, current_user_id, "No permission to add members"
        )
        share_link = self._member_link(db, resource_id, current_user_id)
        targets, active_users = self._batch_grants(db, members_data)
        grants, failed, names = self._resolve_grants(db, targets)
        existing = self._existing_members(db, resource_id, grants)
        processed = set()
        succeeded = []
        for grant in grants:
            is_user = grant.entity_type == "user"
            member = existing.get(grant.key)
            if is_user and int(grant.entity_id) == current_user_id:
                failed.append(grant.failure("Cannot add yourself"))
            elif grant.key in processed:
                failed.append(grant.failure("Duplicate entry in request"))
            elif is_user and int(grant.entity_id) not in active_users:
                failed.append(grant.failure("User not found or inactive"))
            elif member and member.status.lower() == MemberStatus.APPROVED.value:
                subject = "User" if is_user else "Entity"
                failed.append(grant.failure(f"{subject} already has access"))
            else:
                succeeded.append(
                    self._grant_member(
                        db,
                        member,
                        resource_id=resource_id,
                        current_user_id=current_user_id,
                        link_id=share_link.id,
                        grant=grant,
                    )
                )
                processed.add(grant.key)

        db.flush()
        member_ids = [member.id for member in succeeded]
        db.commit()
        if member_ids:
            # Rehydrate the identity map in one query, preserving input order.
            db.query(ResourceMember).filter(
                ResourceMember.id.in_(member_ids)
            ).populate_existing().all()
        return BatchResourceMemberResponse(
            succeeded=self._member_responses(db, succeeded, names),
            failed=failed,
        )

    def remove_member(
        self,
        db: Session,
        resource_id: int,
        member_id: int,
        current_user_id: int,
    ) -> bool:
        """Remove a member from a resource."""
        owner_id = self._require_manager(
            db, resource_id, current_user_id, "No permission to remove members"
        )

        # Note: Database may store resource_type in different formats (e.g., "KNOWLEDGE_BASE" vs "KnowledgeBase")
        resource_type_variants = self._resource_type_variants

        # Find member
        member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.id == member_id,
                ResourceMember.resource_type.in_(resource_type_variants),
                ResourceMember.resource_id == resource_id,
            )
            .first()
        )

        if not member:
            raise HTTPException(status_code=404, detail="Member not found")

        # Prevent non-owners from removing the owner
        if member.get_effective_role() == ResourceRole.Owner.value:
            if current_user_id != owner_id:
                raise HTTPException(status_code=403, detail="Cannot remove the owner")

        # Prevent self-removal via this endpoint (should use leave)
        if member.entity_type == "user" and member.entity_id == str(current_user_id):
            raise HTTPException(
                status_code=400, detail="Use leave instead of removing yourself"
            )

        # Prevent self-demotion: if removing this entity member would cause the
        # current user to lose their management permission, reject. Owners are
        # always exempt since their role is not revoked by member deletion.
        if current_user_id != owner_id and self._remove_would_lose_manage(
            db, resource_id, current_user_id, member
        ):
            raise HTTPException(
                status_code=400,
                detail=(
                    "Cannot remove this member: you would lose your own "
                    "management permission"
                ),
            )

        # Delete member record
        db.delete(member)
        db.commit()

        return True

    def _remove_would_lose_manage(
        self,
        db: Session,
        resource_id: int,
        user_id: int,
        member_to_remove: ResourceMember,
    ) -> bool:
        """Check whether removing a member would drop the given user below Maintainer.

        Looks at all remaining approved member records for the resource (excluding
        the one being removed) and recomputes the user's effective role: direct
        user-type record first, then highest entity-type role matched via resolvers.
        Returns True if none of them grant Maintainer or higher.
        """
        resource_type_variants = self._resource_type_variants
        approved_status_variants = self._approved_status_variants

        # Direct user-type membership still grants manage?
        direct_member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(resource_type_variants),
                ResourceMember.resource_id == resource_id,
                ResourceMember.entity_type == "user",
                ResourceMember.entity_id == str(user_id),
                ResourceMember.status.in_(approved_status_variants),
                ResourceMember.id != member_to_remove.id,
            )
            .first()
        )
        if direct_member and has_permission(
            direct_member.get_effective_role(),
            BaseRole.Maintainer.value,
        ):
            return False

        # Any remaining entity-type binding that matches the user grants manage?
        entity_rows = (
            db.query(
                ResourceMember.entity_type,
                ResourceMember.entity_id,
                ResourceMember.role,
            )
            .filter(
                ResourceMember.resource_type.in_(resource_type_variants),
                ResourceMember.resource_id == resource_id,
                ResourceMember.entity_type != "user",
                ResourceMember.entity_type != "",
                ResourceMember.entity_id.isnot(None),
                ResourceMember.status.in_(approved_status_variants),
                ResourceMember.id != member_to_remove.id,
            )
            .all()
        )

        from collections import defaultdict

        entity_groups: defaultdict[str, list[tuple[str, str]]] = defaultdict(list)
        for et, eid, role in entity_rows:
            if et and eid:
                entity_groups[et].append((eid, role))

        for entity_type_str, entries in entity_groups.items():
            resolver = get_entity_resolver(entity_type_str)
            if not resolver:
                continue
            eids = [eid for eid, _ in entries]
            matched = resolver.match_entity_bindings(db, user_id, entity_type_str, eids)
            if not matched:
                continue
            role_by_eid = {eid: role for eid, role in entries}
            for eid in matched:
                role = role_by_eid.get(eid)
                if role and has_permission(role, BaseRole.Maintainer.value):
                    return False

        return True

    def _resolve_source_type(self, member: ResourceMember) -> str:
        """
        Determine the source type of a member permission.

        Returns:
            'direct' — user was directly added as a member
            'entity_permission' — group/entity was authorized
            'share_link' — user joined via share link
        """
        if member.entity_type and member.entity_type != "user":
            return "entity_permission"
        if (
            member.share_link_id
            and member.share_link_id > 0
            and member.invited_by_user_id == 0
        ):
            return "share_link"
        return "direct"

    def _get_entity_display_name(
        self,
        db: Session,
        entity_type: str,
        entity_id: str,
        namespace_map: Optional[dict[int, str]] = None,
        external_display_names: _DisplayNames | None = None,
    ) -> Optional[str]:
        """
        Resolve display name for entity-type members.

        Built-in support for 'namespace' (group) entities with optional
        batch-preloaded namespace_map for performance.
        Subclasses can override to support additional entity types.

        Args:
            db: Database session
            entity_type: Entity type (e.g., 'namespace')
            entity_id: Entity identifier
            namespace_map: Optional preloaded dict of namespace_id -> display_name
            external_display_names: Display names keyed by entity type and ID.

        Returns:
            Display name string or None if not resolvable
        """
        if entity_type == "namespace":
            try:
                ns_id = int(entity_id)
            except (ValueError, TypeError):
                return None
            if namespace_map is not None:
                return namespace_map.get(ns_id)
            namespace = db.query(Namespace).filter(Namespace.id == ns_id).first()
            if namespace:
                return namespace.display_name or namespace.name
            return None

        if external_display_names is not None:
            return external_display_names.get((entity_type, entity_id))

        # Try external resolvers for display name
        resolver = get_entity_resolver(entity_type)
        if resolver:
            display_name = resolver.get_display_name(db, entity_id)
            if display_name:
                return display_name

        return None

    def _member_to_response(
        self,
        member: ResourceMember,
        user_map: Dict[int, User],
        db: Session = None,
        namespace_map: Optional[dict[int, str]] = None,
        external_display_names: _DisplayNames | None = None,
    ) -> ResourceMemberResponse:
        """Convert ResourceMember model to response schema."""
        is_entity_member = bool(
            member.entity_type and member.entity_type != "user" and member.entity_id
        )
        # Get user name and email from map
        user = None if is_entity_member else user_map.get(member.user_id)
        user_email = user.email if user else None

        # Determine unified display_name based on member type
        display_name = None
        if is_entity_member:
            # Entity-type member — prefer persisted snapshot for unreliable
            # types, then live lookup via _get_entity_display_name.
            if member.entity_display_name:
                display_name = member.entity_display_name
            elif member.entity_id and db:
                display_name = self._get_entity_display_name(
                    db,
                    member.entity_type,
                    member.entity_id,
                    namespace_map,
                    external_display_names,
                )
        elif user:
            # User-type member — use user name
            display_name = user.user_name

        # Get invited by user name
        invited_by_user = user_map.get(member.invited_by_user_id)
        invited_by_user_name = invited_by_user.user_name if invited_by_user else None

        # Get reviewed by user name
        reviewed_by_user_name = None
        if member.reviewed_by_user_id:
            reviewed_by_user = user_map.get(member.reviewed_by_user_id)
            reviewed_by_user_name = (
                reviewed_by_user.user_name if reviewed_by_user else None
            )

        # Get effective role for response
        effective_role = member.get_effective_role()
        source_type = self._resolve_source_type(member)

        return ResourceMemberResponse(
            id=member.id,
            resource_type=member.resource_type,
            resource_id=member.resource_id,
            user_id=None if is_entity_member else member.user_id,
            display_name=display_name,
            user_email=user_email,
            role=effective_role,
            status=member.status,
            entity_type=member.entity_type,
            entity_id=member.entity_id,
            entity_display_name=member.entity_display_name,
            source_type=source_type,
            invited_by_user_id=member.invited_by_user_id,
            invited_by_user_name=invited_by_user_name,
            reviewed_by_user_id=member.reviewed_by_user_id,
            reviewed_by_user_name=reviewed_by_user_name,
            reviewed_at=member.reviewed_at,
            copied_resource_id=member.copied_resource_id,
            requested_at=member.requested_at,
            created_at=member.created_at,
            updated_at=member.updated_at,
        )

    # =========================================================================
    # Approval Operations
    # =========================================================================

    def get_pending_requests(
        self, db: Session, resource_id: int, user_id: int
    ) -> PendingRequestListResponse:
        """Get pending approval requests for a resource."""
        self._require_manager(
            db, resource_id, user_id, "No permission to view pending requests"
        )

        # Note: Database may store resource_type in different formats (e.g., "KNOWLEDGE_BASE" vs "KnowledgeBase")
        # We need to query both formats to handle legacy data
        resource_type_variants = self._resource_type_variants

        # Note: Database may store status in different formats (e.g., "PENDING" vs "pending")
        pending_status_variants = [
            MemberStatus.PENDING.value,
            MemberStatus.PENDING.value.upper(),
        ]

        # Get pending members
        pending_members = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(resource_type_variants),
                ResourceMember.resource_id == resource_id,
                ResourceMember.status.in_(pending_status_variants),
            )
            .all()
        )

        # Get user names
        user_ids = {m.user_id for m in pending_members}
        users = db.query(User).filter(User.id.in_(user_ids)).all()
        user_map = {u.id: u for u in users}

        requests = []
        for m in pending_members:
            effective_role = m.get_effective_role()
            requests.append(
                PendingRequestResponse(
                    id=m.id,
                    user_id=m.user_id,
                    user_name=(
                        user_map.get(m.user_id).user_name
                        if user_map.get(m.user_id)
                        else None
                    ),
                    user_email=(
                        user_map.get(m.user_id).email
                        if user_map.get(m.user_id)
                        else None
                    ),
                    requested_role=effective_role,
                    requested_at=m.requested_at,
                )
            )

        return PendingRequestListResponse(requests=requests, total=len(requests))
