# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Knowledge Base share service for unified resource sharing.

Provides KnowledgeBase-specific implementation of the UnifiedShareService.
Includes permission check methods previously in KnowledgePermissionService.
"""

import logging
from datetime import datetime
from typing import List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.resource_member import (
    MemberStatus,
    ResourceMember,
    ResourceRole,
)
from app.models.share_link import ResourceType, ShareLink
from app.models.user import User
from app.schemas.base_role import BaseRole, has_permission
from app.schemas.share import (
    AuthorizationCreator,
    BatchResourceMemberResponse,
    FailedMemberResponse,
    InheritedAuthorizationSource,
    KBShareInfoResponse,
    KnowledgeBaseMemberListResponse,
    MyKBPermissionResponse,
    MyPermissionSourcesResponse,
    PendingRequestInfo,
    ResourceMemberResponse,
)
from app.services.knowledge.knowledge_access_policy import (
    get_user_knowledge_base_permission,
    meets_direct_access_requirement,
    resolve_knowledge_base_permission,
)
from app.services.knowledge.namespace_utils import is_organization_namespace
from app.services.share.base_service import MemberInput, UnifiedShareService

logger = logging.getLogger(__name__)


class KnowledgeShareService(UnifiedShareService):
    """
    KnowledgeBase-specific share service.

    Knowledge bases are shared directly without copying.
    Members get access based on their permission level.
    """

    def __init__(self) -> None:
        super().__init__(ResourceType.KNOWLEDGE_BASE)

    def get_members(
        self, db: Session, resource_id: int, user_id: int
    ) -> KnowledgeBaseMemberListResponse:
        """Include non-member authorization sources after native access validation."""
        response = super().get_members(db, resource_id, user_id)
        kb = db.get(Kind, resource_id)
        creator = db.get(User, kb.user_id)
        result = KnowledgeBaseMemberListResponse(
            **response.model_dump(),
            creator=AuthorizationCreator(
                user_id=kb.user_id,
                display_name=creator.user_name if creator else str(kb.user_id),
            ),
        )
        namespace = (
            db.query(Namespace)
            .filter(Namespace.name == kb.namespace, Namespace.is_active.is_(True))
            .first()
        )
        if kb.namespace != "default" and namespace is not None:
            organization = is_organization_namespace(db, kb.namespace)
            result.inherited_sources.append(
                InheritedAuthorizationSource(
                    source_type="organization" if organization else "group_membership",
                    entity_type="organization" if organization else "namespace",
                    entity_id=str(namespace.id),
                    display_name=namespace.display_name or namespace.name,
                )
            )
        return result

    def _get_resource(
        self, db: Session, resource_id: int, user_id: int
    ) -> Optional[Kind]:
        """
        Fetch KnowledgeBase resource.

        For Knowledge Bases, we check if resource exists and user has access via:
        1. Creator (user_id matches)
        2. Explicit shared access (ResourceMember)
        3. Organization membership (for organization knowledge bases)
        4. Team membership (for team knowledge bases)

        Note: For group KBs, Restricted Analysts are denied access regardless of
        explicit permissions (creator or ResourceMember grants). The KB's direct-
        access requirement is applied after these ACL checks.
        """
        logger.info(
            f"[_get_resource] Fetching KnowledgeBase: resource_id={resource_id}, user_id={user_id}"
        )

        kb = (
            db.query(Kind)
            .filter(
                Kind.id == resource_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active == True,
            )
            .first()
        )

        if not kb:
            logger.warning(
                f"[_get_resource] KnowledgeBase not found: resource_id={resource_id}"
            )
            return None

        logger.info(
            f"[_get_resource] KnowledgeBase found: id={kb.id}, "
            f"kb.user_id={kb.user_id}, namespace={kb.namespace}"
        )

        permission = resolve_knowledge_base_permission(db, kb, user_id)
        if not meets_direct_access_requirement(kb=kb, permission=permission):
            logger.warning(
                "[_get_resource] Access denied for KB %s and user %s",
                resource_id,
                user_id,
            )
            return None

        return kb

    def _get_resource_owner_id(self, resource: Kind) -> int:
        """Get KnowledgeBase owner user ID."""
        return resource.user_id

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
        """Add a member to a KnowledgeBase with group-native KB protection.

        Prevents sharing a group-native KB back to its own group via
        entity-type membership, which would create a redundant record.
        """
        if entity_type == "namespace" and entity_id:
            if entity_id in self._own_group_ids(db, resource_id, {entity_id}):
                raise HTTPException(
                    status_code=400,
                    detail="Cannot share a knowledge base to its own group",
                )

        return super().add_member(
            db=db,
            resource_id=resource_id,
            current_user_id=current_user_id,
            target_user_id=target_user_id,
            role=role,
            entity_type=entity_type,
            entity_id=entity_id,
            entity_display_name=entity_display_name,
        )

    @staticmethod
    def _own_group_ids(db: Session, resource_id: int, ids: set[str]) -> set[str]:
        """Match target groups to the KB's namespace in one query."""
        parsed = {}
        for value in ids:
            try:
                parsed[value] = int(value)
            except (ValueError, TypeError):
                continue
        if not parsed:
            return set()
        rows = (
            db.query(Namespace.id, Namespace.name, Kind.namespace)
            .join(Kind, Kind.namespace == Namespace.name)
            .filter(
                Kind.id == resource_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active.is_(True),
                Namespace.id.in_(set(parsed.values())),
            )
            .all()
        )
        # Keep exact comparisons even on case-insensitive database collations.
        own_ids = {group_id for group_id, name, namespace in rows if name == namespace}
        return {value for value, group_id in parsed.items() if group_id in own_ids}

    def batch_add_members(
        self,
        db: Session,
        resource_id: int,
        current_user_id: int,
        members_data: list[MemberInput],
    ) -> BatchResourceMemberResponse:
        """Batch add members to a KnowledgeBase with group-native KB protection.

        Filters out entries that would share a group-native KB back to its
        own group; those entries are returned in the failed list.
        """
        own_ids = self._own_group_ids(
            db,
            resource_id,
            {eid for _, _, kind, eid, _ in members_data if kind == "namespace" and eid},
        )
        filtered_members = []
        failed: List[FailedMemberResponse] = []
        for entry in members_data:
            _, _, entity_type, entity_id, _ = entry
            if entity_type == "namespace" and entity_id in own_ids:
                failed.append(
                    FailedMemberResponse(
                        user_id=0,
                        entity_type=entity_type,
                        entity_id=entity_id,
                        error="Cannot share a knowledge base to its own group",
                    )
                )
            else:
                filtered_members.append(entry)

        result = super().batch_add_members(
            db=db,
            resource_id=resource_id,
            current_user_id=current_user_id,
            members_data=filtered_members,
        )

        result.failed.extend(failed)
        return result

    def get_user_kb_permission(
        self,
        db: Session,
        knowledge_base_id: int,
        user_id: int,
    ) -> Tuple[bool, Optional[str], bool]:
        """
        Get user's permission for a knowledge base.

        Returns:
            Tuple of (has_access, role, is_creator)
        """
        permission = get_user_knowledge_base_permission(
            db,
            knowledge_base_id,
            user_id,
        )
        return (
            permission.has_access,
            permission.role.value if permission.role else None,
            permission.is_creator,
        )

    def check_permission(
        self,
        db: Session,
        resource_id: int,
        user_id: int,
        required_role: BaseRole,
    ) -> bool:
        """Check permission using merged KB access semantics."""
        permission = get_user_knowledge_base_permission(
            db,
            resource_id,
            user_id,
        )
        if not permission.has_access:
            return False

        effective_role = BaseRole.Owner if permission.is_creator else permission.role
        if effective_role is None:
            return False

        return has_permission(effective_role, required_role)

    def can_manage_permissions(
        self,
        db: Session,
        knowledge_base_id: int,
        user_id: int,
    ) -> bool:
        """Check if user can manage permissions for a knowledge base."""
        permission = get_user_knowledge_base_permission(
            db,
            knowledge_base_id,
            user_id,
        )
        if permission.is_creator:
            return True
        return (
            permission.has_access
            and permission.role is not None
            and has_permission(permission.role, BaseRole.Maintainer)
        )

    def get_my_permission(
        self,
        db: Session,
        knowledge_base_id: int,
        user_id: int,
    ) -> MyKBPermissionResponse:
        """
        Get current user's permission for a knowledge base.

        Args:
            db: Database session
            knowledge_base_id: Knowledge base ID
            user_id: Current user ID

        Returns:
            MyKBPermissionResponse
        """
        # Get the knowledge base
        kb = (
            db.query(Kind)
            .filter(
                Kind.id == knowledge_base_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active,
            )
            .first()
        )

        if not kb:
            return MyKBPermissionResponse(
                has_access=False,
                is_creator=False,
                pending_request=None,
            )

        permission = resolve_knowledge_base_permission(db, kb, user_id)
        explicit_perm = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.KNOWLEDGE_BASE.value,
                ResourceMember.resource_id == knowledge_base_id,
                ResourceMember.entity_type == "user",
                ResourceMember.entity_id == str(user_id),
            )
            .first()
        )

        pending_request = None

        if explicit_perm and not permission.is_denied:
            if explicit_perm.status == MemberStatus.PENDING.value:
                effective_role = explicit_perm.get_effective_role()
                pending_request = PendingRequestInfo(
                    id=explicit_perm.id,
                    role=BaseRole(effective_role),
                    requested_at=explicit_perm.requested_at,
                )

        # If user already has access and the pending role is not higher than
        # the current effective role, suppress the pending request to avoid
        # UX confusion (user already has access via entity permission, etc.)
        if pending_request and permission.has_access and permission.role:
            pending_role = (
                pending_request.role.value
                if hasattr(pending_request.role, "value")
                else str(pending_request.role)
            )
            if has_permission(permission.role, pending_role):
                pending_request = None

        has_access = meets_direct_access_requirement(kb=kb, permission=permission)

        return MyKBPermissionResponse(
            has_access=has_access,
            role=(
                BaseRole.Owner
                if permission.is_creator
                else (
                    BaseRole(permission.role.value)
                    if permission.role is not None
                    else None
                )
            ),
            is_creator=permission.is_creator,
            pending_request=pending_request,
        )

    def get_kb_share_info(
        self,
        db: Session,
        knowledge_base_id: int,
        user_id: int,
    ) -> KBShareInfoResponse:
        """
        Get knowledge base info for share page.

        Returns basic info about the KB and current user's permission status.
        This is used by the share link page to display KB info and handle
        permission requests.

        Args:
            db: Database session
            knowledge_base_id: Knowledge base ID
            user_id: Current user ID

        Returns:
            KBShareInfoResponse

        Raises:
            ValueError: If knowledge base not found
        """
        # Get KB basic info (allow access even without permission for share page)
        kb = (
            db.query(Kind)
            .filter(
                Kind.id == knowledge_base_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active,
            )
            .first()
        )

        if not kb:
            raise ValueError("Knowledge base not found")

        spec = kb.json.get("spec", {})

        # Get current user's permission
        my_permission = self.get_my_permission(
            db=db,
            knowledge_base_id=knowledge_base_id,
            user_id=user_id,
        )

        # Get creator info
        creator = db.query(User).filter(User.id == kb.user_id).first()
        creator_name = creator.user_name if creator else f"User {kb.user_id}"

        return KBShareInfoResponse(
            id=kb.id,
            name=spec.get("name", ""),
            description=spec.get("description"),
            namespace=kb.namespace,
            creator_id=kb.user_id,
            creator_name=creator_name,
            created_at=kb.created_at.isoformat() if kb.created_at else None,
            my_permission=my_permission,
        )

    def get_public_kb_info(
        self,
        db: Session,
        share_token: str,
        viewer_id: Optional[int] = None,
    ) -> dict:
        """
        Read KB share info. Only opaque tokens grant anonymous access.

        Args:
            db: Database session
            share_token: Persisted share token

        Returns:
            Dict with public KB info

        Raises:
            ValueError: If token is invalid or KB not found
        """

        share_link = self._find_share_link(db, share_token)
        if not share_link:
            raise ValueError("Invalid share token")

        resource_id = share_link.resource_id

        if share_link.resource_type not in self._resource_type_variants:
            raise ValueError("Invalid resource type")
        self._require_link_access(db, share_link, viewer_id)
        is_expired = share_link.is_expired

        # Get KB info
        kb = (
            db.query(Kind)
            .filter(
                Kind.id == resource_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active == True,
            )
            .first()
        )

        if not kb:
            raise ValueError("Knowledge base not found")

        spec = kb.json.get("spec", {})

        # Get creator info
        creator = db.query(User).filter(User.id == kb.user_id).first()
        creator_name = creator.user_name if creator else f"User {kb.user_id}"

        # Get default_role from the model, fallback to Reporter
        default_role = getattr(share_link, "default_role", None)
        if not default_role:
            default_role = ResourceRole.Reporter.value

        return {
            "id": kb.id,
            "name": spec.get("name", ""),
            "namespace": kb.namespace,
            "description": spec.get("description"),
            "creator_id": kb.user_id,
            "creator_name": creator_name,
            "require_approval": share_link.require_approval,
            "default_role": default_role,
            "is_expired": is_expired,
        }

    def get_share_token_by_kb_id(
        self,
        db: Session,
        knowledge_base_id: int,
        user_id: int,
    ) -> str | None:
        """
        Get share token for a knowledge base by its ID.

        Used for redirecting old share links to new token-based format.

        Args:
            db: Database session
            knowledge_base_id: Knowledge base ID

        Returns:
            Share token if found, None otherwise
        """
        resource = self._get_resource(db, knowledge_base_id, user_id)
        if not resource:
            raise HTTPException(status_code=403, detail="Resource access required")

        # An ID is never a sharing credential. Only owners may retrieve bearers;
        # authorized members may resolve legacy locators, which grant no access.
        resource_type_variants = self._resource_type_variants

        share_link = (
            db.query(ShareLink)
            .filter(
                ShareLink.resource_type.in_(resource_type_variants),
                ShareLink.resource_id == knowledge_base_id,
                ShareLink.is_active == True,
                ShareLink.expires_at > datetime.utcnow(),
            )
            .filter(
                (ShareLink.token_version == ShareLink.LEGACY_TOKEN_VERSION)
                | (resource.user_id == user_id)
            )
            .order_by(ShareLink.token_version.desc(), ShareLink.id.desc())
            .first()
        )

        return share_link.share_token if share_link else None

    # =========================================================================
    # Permission Sources
    # =========================================================================

    def get_my_permission_sources(
        self,
        db: Session,
        resource_id: int,
        user_id: int,
    ) -> MyPermissionSourcesResponse:
        """
        Get all permission sources for the current user on a knowledge base.

        Delegates to the knowledge access policy for consistent permission logic.
        """
        kb = (
            db.query(Kind)
            .filter(
                Kind.id == resource_id,
                Kind.kind == "KnowledgeBase",
                Kind.is_active,
            )
            .first()
        )
        if not kb:
            return MyPermissionSourcesResponse(
                has_access=False,
                is_creator=False,
                sources=[],
            )

        permission = resolve_knowledge_base_permission(
            db,
            kb,
            user_id,
            include_sources=True,
        )
        has_access = meets_direct_access_requirement(kb=kb, permission=permission)

        return MyPermissionSourcesResponse(
            has_access=has_access,
            is_creator=permission.is_creator,
            effective_role=(permission.role.value if permission.role else None),
            sources=list(permission.sources),
        )

    # =========================================================================
    # Cleanup Methods
    # =========================================================================

    def delete_members_for_kb(
        self,
        db: Session,
        knowledge_base_id: int,
    ) -> int:
        """
        Delete all members for a knowledge base (called when KB is deleted).

        Args:
            db: Database session
            knowledge_base_id: Knowledge base ID

        Returns:
            Number of deleted records
        """
        result = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.KNOWLEDGE_BASE.value,
                ResourceMember.resource_id == knowledge_base_id,
            )
            .delete()
        )
        db.flush()
        return result


knowledge_share_service = KnowledgeShareService()
