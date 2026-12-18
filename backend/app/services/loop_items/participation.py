"""Use the same participant records shown in the Issue detail."""

from sqlalchemy import select
from sqlalchemy.sql.elements import ColumnElement

from app.models.delivery import LoopItem, LoopItemCollaborator


def participating_item_filter(user_id: int) -> ColumnElement[bool]:
    return LoopItem.id.in_(
        select(LoopItemCollaborator.loop_item_id).where(
            LoopItemCollaborator.user_id == user_id
        )
    )


def invited_issue_summary(item: LoopItem) -> dict[str, object]:
    """A navigation entry only. Opening it rechecks access and loads live detail."""
    return {
        "id": item.id,
        "cloud_project_id": item.cloud_project_id,
        "project_key": "",
        "project_name": "",
        "sequence_number": item.sequence_number or 0,
        "title": item.title or item.id,
        "description": "",
        "status": item.status or "pending",
        "priority": item.priority or "none",
        "sort_order": item.sort_order or 0,
        "created_by_user_id": item.created_by_user_id or 0,
        "created_at": item.created_at,
        "updated_at": item.updated_at,
        "completed_at": item.completed_at,
        "due_at": item.due_at,
        "version": item.version,
        "assignee_user_id": None,
        "current_delivery_id": None,
        "parent_id": None,
        "invited_only": True,
        "can_edit": True,
        "permissions": {
            "edit_content": True,
            "comment": True,
            "assign": False,
            "execute": False,
        },
        "detail_loaded": False,
        "has_active_task": False,
    }
