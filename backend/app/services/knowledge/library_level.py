"""Viewer-independent presentation levels for an already authorized list."""

from sqlalchemy.orm import Session

from app.schemas.knowledge import KnowledgeBaseWithGroupInfo
from app.services.knowledge.classification import effective_read_shares
from app.services.knowledge.namespace_utils import load_active_namespace_map


def enrich_library_levels(
    db: Session, libraries: list[KnowledgeBaseWithGroupInfo]
) -> None:
    """Classify current grants in bulk without expanding recipient identities."""
    if not libraries:
        return
    namespaces = load_active_namespace_map(db, [kb.namespace for kb in libraries])
    shares = effective_read_shares(
        db,
        list({kb.id for kb in libraries if kb.namespace == "default"}),
    )
    for kb in libraries:
        namespace = namespaces.get(kb.namespace)
        kb.organization_name = None
        if kb.namespace == "default":
            shared = shares[kb.id]
            kb.knowledge_level = (
                None if shared is None else "organization" if shared else "personal"
            )
        elif namespace and namespace.level == "organization":
            kb.knowledge_level = "company"
        else:
            kb.knowledge_level = "organization"
            kb.organization_name = (
                str(namespace.display_name or namespace.name)
                if namespace
                else kb.namespace
            )
