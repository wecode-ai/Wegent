# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Subtask database model."""

from datetime import datetime

from sqlalchemy import JSON, Boolean, Column, Computed, DateTime
from sqlalchemy import Enum as SQLEnum
from sqlalchemy import Index, Integer, String, Text
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func

from .base import Base
from .enums import SubtaskRole, SubtaskStatus
from .types import big_integer_id_type


class Subtask(Base):
    """Subtask model representing a message in a task conversation."""

    __tablename__ = "subtasks"

    id = Column(big_integer_id_type(), primary_key=True, autoincrement=True, index=True)
    user_id = Column(Integer, nullable=False)
    task_id = Column(big_integer_id_type(), nullable=False)
    team_id = Column(Integer, nullable=False)
    title = Column(String(256), nullable=False)
    bot_ids = Column(JSON, nullable=False)
    role = Column(SQLEnum(SubtaskRole), nullable=False, default=SubtaskRole.ASSISTANT)
    executor_namespace = Column(String(100))
    executor_name = Column(String(100))
    has_assistant_executor = Column(
        Boolean,
        Computed(
            "CASE WHEN `role` = 'ASSISTANT' AND executor_name <> '' THEN 1 ELSE 0 END",
            persisted=False,
        ),
    )
    executor_deleted_at = Column(Boolean, nullable=False, default=False)
    prompt = Column(Text)
    message_id = Column(Integer, nullable=False, default=1)
    parent_id = Column(big_integer_id_type(), nullable=True)
    status = Column(
        SQLEnum(SubtaskStatus), nullable=False, default=SubtaskStatus.PENDING
    )
    progress = Column(Integer, nullable=False, default=0)
    result = Column(JSON)
    error_message = Column(Text)
    created_at = Column(DateTime, default=func.now())
    updated_at = Column(DateTime, default=func.now(), onupdate=func.now())
    completed_at = Column(
        DateTime,
        nullable=False,
        default=datetime(1970, 1, 1),
    )

    # Group chat fields
    sender_type = Column(
        String(20), nullable=False, default=""
    )  # VARCHAR, empty string for non-group-chat messages
    sender_user_id = Column(
        Integer, nullable=False, default=0
    )  # 0 for non-user senders
    reply_to_subtask_id = Column(
        big_integer_id_type(), nullable=False, default=0
    )  # 0 for no reply

    # Relationship to SubtaskContext (no foreign key constraint, use primaryjoin)
    contexts = relationship(
        "SubtaskContext",
        primaryjoin="Subtask.id == foreign(SubtaskContext.subtask_id)",
        backref="subtask",
        viewonly=True,  # Read-only since no FK constraint
    )

    __table_args__ = (
        Index("idx_subtasks_task_message", "task_id", "message_id"),
        Index(
            "idx_subtasks_assistant_executor", "task_id", "has_assistant_executor", "id"
        ),
        {
            "sqlite_autoincrement": True,
            "mysql_engine": "InnoDB",
            "mysql_charset": "utf8mb4",
            "mysql_collate": "utf8mb4_unicode_ci",
        },
    )
