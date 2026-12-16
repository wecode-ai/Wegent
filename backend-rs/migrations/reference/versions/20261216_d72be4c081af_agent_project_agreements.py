"""Project invitations, owner policies and binding lookup."""

from alembic import op

revision = "d72be4c081af"
down_revision = "c9f6ea420d17"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """CREATE TABLE agent_project_policies (team_id BIGINT PRIMARY KEY,
        owner_id INT NOT NULL,
        automatic BOOLEAN NOT NULL,
        device_id BIGINT,
        model_id BIGINT,
        version BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"""
    )
    op.execute(
        """CREATE TABLE agent_project_agreements (id BIGINT AUTO_INCREMENT PRIMARY KEY,
        team_id BIGINT NOT NULL,
        project_id BIGINT NOT NULL,
        owner_id INT NOT NULL,
        requester_id INT NOT NULL,
        device_id BIGINT,
        model_id BIGINT,
        status VARCHAR(16) NOT NULL,
        unread BOOLEAN NOT NULL,
        binding_id VARCHAR(128),
        created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        latest BOOLEAN DEFAULT 1,
        review_required BOOLEAN NOT NULL DEFAULT 0,
        UNIQUE KEY active_pair(team_id,project_id,latest),
        INDEX inbox(owner_id,status,unread,id),
        INDEX owner_queue(owner_id,status,id),
        INDEX team_inbox(owner_id,team_id,status,id),
        INDEX project_inbox(project_id,latest,status,id),
        INDEX pair(team_id,project_id,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"""
    )
    op.execute(
        """CREATE INDEX idx_agent_projects ON loop_items (resource_type,
        (CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS CHAR(24))),
        status,
        id,
        cloud_project_id)"""
    )


def downgrade() -> None:
    op.execute("DROP INDEX idx_agent_projects ON loop_items")
    op.execute("DROP TABLE agent_project_agreements")
    op.execute("DROP TABLE agent_project_policies")
