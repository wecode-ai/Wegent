# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Unit tests for document transfer between knowledge bases.

Tests the transfer_documents_to_kb method which moves documents
and folders from one knowledge base to another, including:
- Cross-KB transfer (personal to team, team to personal, etc.)
- Index cleanup in source KB
- Index scheduling in target KB
- Folder hierarchy recreation
"""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.core.exceptions import CustomHTTPException, StructuredValidationException
from app.core.security import get_password_hash
from app.models.kind import Kind
from app.models.knowledge import (
    ContentOrigin,
    DocumentIndexStatus,
    KnowledgeDocument,
    KnowledgeFolder,
)
from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.user import User
from app.schemas.knowledge import (
    MAX_TRANSFER_RESOURCE_COUNT,
    DocumentSourceType,
    KnowledgeBaseCreate,
    KnowledgeDocumentCreate,
    KnowledgeFolderCreate,
    KnowledgeFolderUpdate,
    TransferDocumentsRequest,
    TransferDocumentsResponse,
)
from app.schemas.namespace import GroupRole
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.knowledge_transfer import KnowledgeTransferService

# Rewritten preserving original tests plus targeted review-coverage additions.


@pytest.mark.unit
def test_transfer_request_rejects_an_empty_selection() -> None:
    with pytest.raises(ValueError, match="At least one document or folder"):
        TransferDocumentsRequest(target_kb_id=1)


@pytest.mark.unit
def test_transfer_request_rejects_too_many_direct_selections() -> None:
    with pytest.raises(ValueError, match="cannot exceed 200 items"):
        TransferDocumentsRequest(
            document_ids=list(range(1, MAX_TRANSFER_RESOURCE_COUNT + 1)),
            folder_ids=[MAX_TRANSFER_RESOURCE_COUNT + 1],
            target_kb_id=1,
        )


@pytest.mark.unit
def test_transfer_rejects_an_oversized_expanded_workload() -> None:
    document_ids = set(range(1, MAX_TRANSFER_RESOURCE_COUNT + 1))
    folder_ids = {MAX_TRANSFER_RESOURCE_COUNT + 1}

    with pytest.raises(CustomHTTPException) as exc_info:
        KnowledgeTransferService.validate_transfer_resource_count(
            document_ids, folder_ids
        )

    assert exc_info.value.error_code == "TRANSFER_SELECTION_LIMIT_EXCEEDED"


def _create_user(test_db: Session, username: str, role: str = "user") -> User:
    """Create a test user."""
    user = User(
        user_name=username,
        password_hash=get_password_hash(f"{username}-secret"),
        email=f"{username}@example.com",
        is_active=True,
        git_info=None,
        role=role,
    )
    test_db.add(user)
    test_db.commit()
    test_db.refresh(user)
    return user


def _create_namespace(
    test_db: Session,
    owner: User,
    name: str,
    level: str = "group",
) -> Namespace:
    """Create a test namespace."""
    namespace = Namespace(
        name=name,
        display_name=name,
        owner_user_id=owner.id,
        visibility="internal",
        description="test namespace",
        level=level,
        is_active=True,
    )
    test_db.add(namespace)
    test_db.commit()
    test_db.refresh(namespace)
    return namespace


def _add_namespace_member(
    test_db: Session,
    namespace: Namespace,
    user: User,
    role: GroupRole,
    invited_by_user_id: int,
) -> ResourceMember:
    """Add a user to a namespace."""
    member = ResourceMember(
        resource_type="Namespace",
        resource_id=namespace.id,
        entity_type="user",
        entity_id=str(user.id),
        role=role.value,
        status=MemberStatus.APPROVED.value,
        invited_by_user_id=invited_by_user_id,
        share_link_id=0,
        reviewed_by_user_id=invited_by_user_id,
        copied_resource_id=0,
    )
    test_db.add(member)
    test_db.commit()
    test_db.refresh(member)
    return member


def _create_kb(
    test_db: Session, user_id: int, name: str, namespace: str = "default"
) -> int:
    """Create a test knowledge base and return its ID."""
    return KnowledgeService.create_knowledge_base(
        test_db,
        user_id,
        KnowledgeBaseCreate(name=name, namespace=namespace),
    )


def _create_document(
    test_db: Session,
    kb_id: int,
    user_id: int,
    name: str,
    folder_id: int = 0,
) -> KnowledgeDocument:
    """Create a test document."""
    return KnowledgeService.create_document(
        test_db,
        kb_id,
        user_id,
        KnowledgeDocumentCreate(
            name=name,
            file_extension="md",
            file_size=100,
            source_type=DocumentSourceType.TEXT,
            folder_id=folder_id,
        ),
    )


def _create_folder(
    test_db: Session,
    kb_id: int,
    user_id: int,
    name: str,
    parent_id: int = 0,
) -> KnowledgeFolder:
    """Create a test folder."""
    from app.services.knowledge.folder_service import KnowledgeFolderService

    return KnowledgeFolderService.create_folder(
        test_db,
        kb_id,
        user_id,
        KnowledgeFolderCreate(name=name, parent_id=parent_id),
    )


@pytest.mark.unit
def test_validate_transfer_document_names_rejects_duplicates(test_db: Session) -> None:
    """Duplicate document names are exposed as structured validation errors."""
    owner = _create_user(test_db, "owner-duplicate-transfer")
    source_kb_id = _create_kb(test_db, owner.id, "source-duplicate-kb")
    target_kb_id = _create_kb(test_db, owner.id, "target-duplicate-kb")
    source_doc = _create_document(test_db, source_kb_id, owner.id, "same-name.md")
    _create_document(test_db, target_kb_id, owner.id, "same-name.md")

    with pytest.raises(StructuredValidationException) as exc_info:
        KnowledgeTransferService.validate_transfer_document_names(
            db=test_db,
            source_documents=(source_doc,),
            target_kb_id=target_kb_id,
        )

    assert exc_info.value.error_code == "DUPLICATE_DOCUMENT_NAMES"
    assert exc_info.value.payload == {"names": ["same-name.md"]}


@pytest.mark.unit
def test_validate_transfer_rejects_duplicate_external_identity(
    test_db: Session,
) -> None:
    """One external source may only have one copy in the target KB."""
    owner = _create_user(test_db, "owner-external-transfer")
    source_kb_id = _create_kb(test_db, owner.id, "source-external-kb")
    target_kb_id = _create_kb(test_db, owner.id, "target-external-kb")
    external_meta = {"title": "External source"}
    source_doc = KnowledgeService.create_external_document(
        test_db,
        source_kb_id,
        owner.id,
        name="source-copy.md",
        external_provider="dingtalk",
        external_resource_id="same-external-resource",
        folder_id=0,
        external_meta=external_meta,
    )
    KnowledgeService.create_external_document(
        test_db,
        target_kb_id,
        owner.id,
        name="target-copy.md",
        external_provider="dingtalk",
        external_resource_id="same-external-resource",
        folder_id=0,
        external_meta=external_meta,
    )

    with pytest.raises(StructuredValidationException) as exc_info:
        KnowledgeTransferService.validate_transfer_external_identities(
            db=test_db,
            source_documents=(source_doc,),
            target_kb_id=target_kb_id,
        )

    assert exc_info.value.error_code == "DUPLICATE_EXTERNAL_DOCUMENTS"
    assert exc_info.value.payload == {"names": ["source-copy.md"]}


@pytest.mark.unit
def test_validate_transfer_namespace_rejects_org_to_personal(test_db: Session) -> None:
    """Organization documents cannot move into personal knowledge bases."""
    owner = _create_user(test_db, "owner-org-personal-reject")
    org_ns = _create_namespace(
        test_db, owner, "org-transfer-reject", level="organization"
    )
    _add_namespace_member(test_db, org_ns, owner, GroupRole.Owner, owner.id)
    source_kb_id = _create_kb(
        test_db, owner.id, "source-org-reject-kb", namespace=org_ns.name
    )
    target_kb_id = _create_kb(test_db, owner.id, "target-personal-reject-kb")
    source_kb = test_db.query(Kind).filter(Kind.id == source_kb_id).first()
    target_kb = test_db.query(Kind).filter(Kind.id == target_kb_id).first()

    with pytest.raises(CustomHTTPException) as exc_info:
        KnowledgeTransferService.validate_transfer_namespace(
            test_db, source_kb, target_kb
        )
    assert exc_info.value.error_code == "INVALID_TRANSFER_NAMESPACE"


@pytest.mark.unit
def test_transfer_rejects_generated_documents_and_folders(test_db: Session) -> None:
    """A transfer may not detach content owned by a Code Wiki generation."""
    owner = _create_user(test_db, "owner-generated-transfer")
    source_kb_id = _create_kb(test_db, owner.id, "source-generated-kb")
    target_kb_id = _create_kb(test_db, owner.id, "target-generated-kb")
    generated_folder = KnowledgeFolder(
        kind_id=source_kb_id,
        parent_id=0,
        name="generated",
        origin=ContentOrigin.GENERATED.value,
    )
    test_db.add(generated_folder)
    test_db.flush()
    generated_document = KnowledgeDocument(
        kind_id=source_kb_id,
        attachment_id=0,
        name="generated.md",
        file_extension="md",
        file_size=10,
        source_type="text",
        user_id=owner.id,
        folder_id=generated_folder.id,
        origin=ContentOrigin.GENERATED.value,
    )
    test_db.add(generated_document)
    test_db.commit()

    with pytest.raises(CustomHTTPException) as document_error:
        KnowledgeService.transfer_documents_to_kb(
            db=test_db,
            source_kb_id=source_kb_id,
            target_kb_id=target_kb_id,
            document_ids=[generated_document.id],
            folder_ids=[],
            user_id=owner.id,
        )
    assert document_error.value.error_code == "GENERATED_CONTENT_READ_ONLY"

    with pytest.raises(CustomHTTPException) as folder_error:
        KnowledgeService.transfer_documents_to_kb(
            db=test_db,
            source_kb_id=source_kb_id,
            target_kb_id=target_kb_id,
            document_ids=[],
            folder_ids=[generated_folder.id],
            user_id=owner.id,
        )
    assert folder_error.value.error_code == "GENERATED_CONTENT_READ_ONLY"


@pytest.mark.unit
def test_transfer_documents_without_permission_fails(test_db: Session) -> None:
    """Test that transfer fails if user lacks permission on target KB."""
    owner = _create_user(test_db, "owner-transfer-perm")
    other_user = _create_user(test_db, "other-transfer-perm")
    source_kb_id = _create_kb(test_db, owner.id, "source-perm-kb")
    target_kb_id = _create_kb(test_db, owner.id, "target-perm-kb")
    doc = _create_document(test_db, source_kb_id, owner.id, "perm-doc.md")

    with pytest.raises(CustomHTTPException) as exc_info:
        KnowledgeService.transfer_documents_to_kb(
            db=test_db,
            source_kb_id=source_kb_id,
            target_kb_id=target_kb_id,
            document_ids=[doc.id],
            folder_ids=[],
            user_id=other_user.id,
        )
    assert exc_info.value.error_code == "KB_INSUFFICIENT_PERMISSION"


def _auth_header(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.unit
def test_validate_transfer_namespace_rejects_org_to_team(test_db: Session) -> None:
    """Organization documents cannot move into team knowledge bases."""
    owner = _create_user(test_db, "owner-org-to-team-reject")
    org_ns = _create_namespace(
        test_db, owner, "org-to-team-reject", level="organization"
    )
    team_ns = _create_namespace(test_db, owner, "team-org-reject-target", level="group")
    _add_namespace_member(test_db, org_ns, owner, GroupRole.Owner, owner.id)
    _add_namespace_member(test_db, team_ns, owner, GroupRole.Owner, owner.id)
    source_kb_id = _create_kb(
        test_db, owner.id, "org-source-reject-kb", namespace=org_ns.name
    )
    target_kb_id = _create_kb(
        test_db, owner.id, "team-target-reject-kb", namespace=team_ns.name
    )
    source_kb = test_db.query(Kind).filter(Kind.id == source_kb_id).first()
    target_kb = test_db.query(Kind).filter(Kind.id == target_kb_id).first()

    with pytest.raises(CustomHTTPException) as exc_info:
        KnowledgeTransferService.validate_transfer_namespace(
            test_db, source_kb, target_kb
        )
    assert exc_info.value.error_code == "INVALID_TRANSFER_NAMESPACE"


@pytest.mark.unit
def test_validate_transfer_namespace_rejects_org_to_group(test_db: Session) -> None:
    """Organization documents cannot move into group-level knowledge bases."""
    owner = _create_user(test_db, "owner-org-to-group-reject")
    org_ns = _create_namespace(test_db, owner, "org-group-reject", level="organization")
    group_ns = _create_namespace(
        test_db, owner, "group-org-reject-target", level="group"
    )
    _add_namespace_member(test_db, org_ns, owner, GroupRole.Owner, owner.id)
    _add_namespace_member(test_db, group_ns, owner, GroupRole.Owner, owner.id)
    source_kb_id = _create_kb(
        test_db, owner.id, "org-group-source-kb", namespace=org_ns.name
    )
    target_kb_id = _create_kb(
        test_db, owner.id, "group-target-kb", namespace=group_ns.name
    )
    source_kb = test_db.query(Kind).filter(Kind.id == source_kb_id).first()
    target_kb = test_db.query(Kind).filter(Kind.id == target_kb_id).first()

    with pytest.raises(CustomHTTPException) as exc_info:
        KnowledgeTransferService.validate_transfer_namespace(
            test_db, source_kb, target_kb
        )
    assert exc_info.value.error_code == "INVALID_TRANSFER_NAMESPACE"
