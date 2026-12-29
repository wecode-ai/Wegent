# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime
from typing import List, Optional

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.base_role import BaseRole

# MemberRole is an alias to BaseRole for backward compatibility
# All role-related code should use BaseRole as the single source of truth
MemberRole = BaseRole


class ResourceMemberResponse(BaseModel):
    """Response containing resource member information."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    resource_type: str
    resource_id: int
    user_id: Optional[int] = (
        None  # Null for entity-type members (namespace, department, etc.)
    )
    display_name: Optional[str] = None  # Unified display name for all member types
    user_email: Optional[str] = None  # Populated from user lookup
    role: str = Field(description="Member role: Owner, Maintainer, Developer, Reporter")
    status: str
    entity_type: Optional[str] = None
    entity_id: Optional[str] = None
    source_type: str = Field(
        default="direct",
        description="Permission source: 'direct', 'entity_permission', 'share_link', 'group_membership'",
    )
    invited_by_user_id: int
    invited_by_user_name: Optional[str] = None  # Populated from user lookup
    reviewed_by_user_id: Optional[int] = None
    reviewed_by_user_name: Optional[str] = None  # Populated from user lookup
    reviewed_at: Optional[datetime] = None
    copied_resource_id: Optional[int] = None  # For Task type
    requested_at: datetime
    created_at: datetime
    updated_at: datetime


class FailedMemberResponse(BaseModel):
    """Response entry for a failed member addition."""

    user_id: int
    error: str
    entity_type: Optional[str] = None
    entity_id: Optional[str] = None


class BatchResourceMemberResponse(BaseModel):
    """Response containing batch member addition results."""

    succeeded: List[ResourceMemberResponse] = Field(
        default_factory=list, description="Successfully added members"
    )
    failed: List[FailedMemberResponse] = Field(
        default_factory=list,
        description="Failed additions with user_id and error message",
    )


class AuthorizationCreator(BaseModel):
    """Creator identity shown independently of explicit membership rows."""

    user_id: int
    display_name: str


class InheritedAuthorizationSource(BaseModel):
    """An inherited authorization rule, without expanding its members."""

    source_type: str
    entity_type: str
    entity_id: str
    display_name: str
    role: Optional[BaseRole] = None


class MemberListResponse(BaseModel):
    """Response containing list of resource members."""

    members: List[ResourceMemberResponse]
    total: int


class KnowledgeBaseMemberListResponse(MemberListResponse):
    """Knowledge-specific display context alongside explicit member records."""

    creator: AuthorizationCreator
    inherited_sources: List[InheritedAuthorizationSource] = Field(default_factory=list)


class PendingRequestResponse(BaseModel):
    """Response containing pending approval request."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    user_name: Optional[str] = None
    user_email: Optional[str] = None
    requested_role: str = Field(description="Requested role")
    requested_at: datetime


class PendingRequestListResponse(BaseModel):
    """Response containing list of pending requests."""

    requests: List[PendingRequestResponse]
    total: int


class PendingRequestInfo(BaseModel):
    """Schema for current user's pending request info."""

    id: int = Field(..., description="Member record ID")
    role: MemberRole = Field(..., description="Requested role")
    requested_at: datetime = Field(..., description="Request timestamp")


class MyKBPermissionResponse(BaseModel):
    """Schema for current user's permission on a knowledge base."""

    has_access: bool = Field(
        ...,
        description="Whether the user may directly access the KB after ACL and direct-access requirement checks",
    )
    role: Optional[MemberRole] = Field(
        None,
        description="Highest underlying ACL role; may be set even when direct access is denied",
    )
    is_creator: bool = Field(..., description="Whether user is the KB creator")
    pending_request: Optional[PendingRequestInfo] = Field(
        None,
        description="Pending permission request info if exists",
    )


class PermissionSourceInfo(BaseModel):
    """Schema describing a single permission source."""

    source_type: str = Field(
        ...,
        description="Source type: 'direct', 'entity_permission', 'group_membership', 'share_link', 'creator'",
    )
    display_name: Optional[str] = Field(
        None, description="Display name of the source (e.g., group name)"
    )
    role: str = Field(..., description="Role granted by this source")
    entity_type: Optional[str] = Field(
        None, description="Entity type if source is entity_permission"
    )
    entity_id: Optional[str] = Field(
        None, description="Entity ID if source is entity_permission"
    )


class MyPermissionSourcesResponse(BaseModel):
    """Schema for current user's permission sources on a resource."""

    has_access: bool = Field(..., description="Whether user may access the resource")
    effective_role: Optional[str] = Field(
        None,
        description="Highest underlying ACL role across all permission sources",
    )
    is_creator: bool = Field(..., description="Whether user is the resource creator")
    sources: List[PermissionSourceInfo] = Field(
        default_factory=list, description="All permission sources"
    )


class KBShareInfoResponse(BaseModel):
    """Schema for knowledge base share info response."""

    id: int = Field(..., description="Knowledge base ID")
    name: str = Field(..., description="Knowledge base name")
    description: Optional[str] = Field(None, description="Knowledge base description")
    namespace: str = Field(..., description="Knowledge base namespace")
    creator_id: int = Field(..., description="Creator user ID")
    creator_name: str = Field(..., description="Creator username")
    created_at: Optional[str] = Field(
        None, description="Creation timestamp (ISO format)"
    )
    my_permission: MyKBPermissionResponse = Field(
        ..., description="Current user's permission info"
    )


class PublicKnowledgeBaseResponse(BaseModel):
    """Public knowledge base info for anonymous access via share token."""

    id: int = Field(..., description="Knowledge base ID")
    name: str = Field(..., description="Knowledge base name")
    namespace: str = Field(..., description="Knowledge base namespace")
    description: Optional[str] = Field(None, description="Knowledge base description")
    creator_id: int = Field(..., description="Creator user ID")
    creator_name: str = Field(..., description="Creator username")
    require_approval: bool = Field(..., description="Whether joining requires approval")
    default_role: str = Field(..., description="Default role for joiners")
    is_expired: bool = Field(False, description="Whether the share link has expired")
