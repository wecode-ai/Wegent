"""Index Wework portable history by account and cursor.

Revision ID: 713d5afc0a27
Revises: c83a91d6e427
"""

from alembic import op
from sqlalchemy import inspect

revision = "713d5afc0a27"
down_revision = "c83a91d6e427"
branch_labels = None
depends_on = None


def upgrade() -> None:
    columns = inspect(op.get_bind()).get_columns("wework_transcripts")
    if not any(column["name"] == "portable_history" for column in columns):
        op.execute(
            "ALTER TABLE wework_transcripts "
            "ADD COLUMN portable_history INTEGER NOT NULL DEFAULT 0 "
            "COMMENT 'Transcript contains a committed portable history segment', "
            "ADD INDEX idx_wework_transcript_portable_page "
            "(user_id, portable_history, state, id)"
        )
    if not any(column["name"] == "encrypted_preview" for column in columns):
        op.execute(
            "ALTER TABLE wework_transcripts ADD COLUMN encrypted_preview VARCHAR(768) "
            "NOT NULL COMMENT 'Encrypted portable history preview' DEFAULT ''"
        )
    op.execute(
        "UPDATE wework_transcripts AS transcript "
        "JOIN wework_transcript_archives AS archive "
        "ON archive.transcript_db_id = transcript.id "
        "AND archive.from_sequence = 1 AND archive.to_sequence = 1 "
        "SET transcript.portable_history = 1, "
        "transcript.updated_at = transcript.updated_at "
        "WHERE archive.format = 'history-turn.v1.json.aes256gcm' "
        "AND transcript.portable_history = 0"
    )


def downgrade() -> None:
    columns = inspect(op.get_bind()).get_columns("wework_transcripts")
    if any(column["name"] == "encrypted_preview" for column in columns):
        op.execute("ALTER TABLE wework_transcripts DROP COLUMN encrypted_preview")
    op.execute(
        "ALTER TABLE wework_transcripts DROP INDEX idx_wework_transcript_portable_page, "
        "DROP COLUMN portable_history"
    )
