"""Store the definition index, occurrences and deletion fences for Wework cloud arrangements."""

from alembic import op

revision: str = "3cf18a92d760"
down_revision: str = "c83a91d6e427"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """CREATE TABLE IF NOT EXISTS wework_automation_schedules (
    automation_id BIGINT NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    device_record_id BIGINT NOT NULL,
    version BIGINT NOT NULL DEFAULT 1,
    execution_version BIGINT NOT NULL DEFAULT 1,
    next_run_at DATETIME(6) NULL,
    last_run_at DATETIME(6) NULL,
    imported_device_id BIGINT NULL,
    imported_automation_id VARCHAR(128) COLLATE utf8mb4_bin NULL,
    UNIQUE KEY uq_wework_automation_import (user_id, imported_device_id, imported_automation_id),
    KEY ix_wework_automation_user (user_id, automation_id),
    KEY ix_wework_automation_due (next_run_at, automation_id),
    KEY ix_wework_automation_device (device_record_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"""
    )
    op.execute(
        """CREATE TABLE IF NOT EXISTS wework_automation_runs (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    automation_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    device_record_id BIGINT NOT NULL,
    device_id VARCHAR(255) NOT NULL,
    definition_version BIGINT NOT NULL,
    request_key VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    trigger_type VARCHAR(16) NOT NULL,
    scheduled_for DATETIME(6) NOT NULL,
    task_id VARCHAR(255) NULL,
    runtime_instance_id VARCHAR(255) NULL,
    admission_token CHAR(36) COLLATE ascii_bin NULL,
    status VARCHAR(24) NOT NULL,
    reason VARCHAR(255) NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    check_after DATETIME(6) NULL,
    UNIQUE KEY uq_wework_automation_run (automation_id, request_key),
    KEY ix_wework_automation_active_run (automation_id, status),
    KEY ix_wework_automation_history (automation_id, id),
    KEY ix_wework_automation_check (check_after, id),
    KEY ix_wework_automation_device_runs (device_record_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"""
    )
    op.execute(
        """CREATE TABLE IF NOT EXISTS wework_automation_device_deletions (
    user_id BIGINT NOT NULL,
    sandbox_id VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    state VARCHAR(16) NOT NULL,
    backup_verified BOOL NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    check_after DATETIME(6) NULL,
    PRIMARY KEY (user_id, sandbox_id),
    KEY ix_wework_automation_delete_check (check_after)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"""
    )


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS wework_automation_device_deletions")
    op.execute("DROP TABLE IF EXISTS wework_automation_runs")
    op.execute("DROP TABLE IF EXISTS wework_automation_schedules")
