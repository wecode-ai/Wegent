CREATE TABLE loop_item_executions (id BIGINT PRIMARY KEY,execution_scope VARCHAR(255) NOT NULL,assigner_user_id BIGINT NOT NULL,loop_item_id VARCHAR(64) NOT NULL,status VARCHAR(30) NOT NULL,execution_payload TEXT NOT NULL,
         agent_id VARCHAR(64),team_id BIGINT,approval_status VARCHAR(30),approved_at DATETIME,approved_by_user_id BIGINT,
         attempt_no BIGINT,completed_at DATETIME,error_message TEXT,execution_note TEXT,heartbeat_at DATETIME,
         last_event_seq BIGINT,lease_expires_at DATETIME,observed_state VARCHAR(30),queued_at DATETIME,
         rejected_reason TEXT,runtime_device_id VARCHAR(128),runtime_task_id VARCHAR(128),started_at DATETIME,
         sync_state VARCHAR(30),updated_at DATETIME,INDEX(execution_scope))
