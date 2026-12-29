use super::{project_coordination_commands::COORDINATION_ACTIVE_EXECUTIONS_SQL, *};

pub(super) fn migrate(connection: &Connection) -> Result<(), TaskRuntimeError> {
    if schema_is_current(connection)? {
        stand_in_history_index::ensure_schema(connection)?;
        ensure_runtime_query_schema(connection)?;
        issue_comment_feed::ensure_schema(connection)?;
        ensure_default_work_item_project(connection)?;
        project_coordination_source::ensure_schema(connection)?;
        return Ok(());
    }
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS loop_items (
            id TEXT PRIMARY KEY,
            resource_type TEXT NOT NULL,
            project_space TEXT NOT NULL DEFAULT 'default',
            cloud_project_id TEXT REFERENCES loop_items(id) ON DELETE CASCADE,
            parent_id TEXT REFERENCES loop_items(id) ON DELETE CASCADE,
            loop_item_id TEXT REFERENCES loop_items(id) ON DELETE CASCADE,
            delivery_id TEXT REFERENCES loop_items(id) ON DELETE CASCADE,
            public_id TEXT UNIQUE,
            project_key TEXT UNIQUE,
            name TEXT,
            title TEXT,
            description TEXT NOT NULL DEFAULT '',
            storage_prefix TEXT UNIQUE,
            sequence_number INTEGER,
            next_item_number INTEGER,
            created_by_user_id INTEGER,
            updated_by_user_id INTEGER,
            assignee_user_id INTEGER,
            user_id INTEGER,
            added_by_user_id INTEGER,
            source TEXT,
            status TEXT,
            priority TEXT,
            due_at TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            current_delivery_id TEXT,
            local_project_id INTEGER,
            device_id TEXT,
            is_default INTEGER,
            task_user_id INTEGER,
            task_id TEXT,
            task_title TEXT,
            backend_task_id INTEGER,
            linked_by_user_id INTEGER,
            linked_at TEXT,
            unlinked_at TEXT,
            path TEXT,
            kind TEXT,
            display_name TEXT,
            relative_path TEXT,
            object_key TEXT,
            content_type TEXT,
            size_bytes INTEGER,
            sha256 TEXT,
            source_task_binding_id TEXT,
            source_task_snapshot TEXT,
            markdown_object_key TEXT,
            chat_object_key TEXT,
            manifest_object_key TEXT,
            metadata TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT,
            delivered_at TEXT,
            deleted_at TEXT,
            assignee_agent_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_loop_items_project_type
            ON loop_items(cloud_project_id, resource_type);
        CREATE INDEX IF NOT EXISTS idx_loop_items_parent_type
            ON loop_items(parent_id, resource_type, sort_order);
        CREATE INDEX IF NOT EXISTS idx_loop_items_project_path
            ON loop_items(cloud_project_id, path);
        CREATE INDEX IF NOT EXISTS ix_loop_items_resource_type
            ON loop_items(resource_type);
        CREATE INDEX IF NOT EXISTS ix_temporary_connection_cleanup
            ON loop_items(json_extract(metadata,'$.userId'), json_extract(metadata,'$.backend'), updated_at, id)
            WHERE resource_type='stand_in_temporary_connection_cleanup';
        CREATE INDEX IF NOT EXISTS ix_loop_items_project_space
            ON loop_items(project_space);
        CREATE INDEX IF NOT EXISTS ix_loop_items_deleted_at
            ON loop_items(deleted_at);
        CREATE TABLE IF NOT EXISTS loop_item_executions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            loop_item_id TEXT NOT NULL,
            cloud_project_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            execution_environment TEXT NOT NULL DEFAULT 'local',
            execution_device_id TEXT,
            runtime_instance_id TEXT NOT NULL DEFAULT '',
            assigner_user_id INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'queued',
            priority_weight INTEGER NOT NULL DEFAULT 0,
            queued_at TEXT,
            started_at TEXT,
            completed_at TEXT,
            lease_expires_at TEXT,
            heartbeat_at TEXT,
            retry_attempt INTEGER NOT NULL DEFAULT 0,
            max_retries INTEGER NOT NULL DEFAULT 1,
            error_message TEXT NOT NULL DEFAULT '',
            execution_note TEXT NOT NULL DEFAULT '',
            approval_status TEXT,
            approved_by_user_id INTEGER,
            approved_at TEXT,
            rejected_reason TEXT,
            runtime_device_id TEXT,
            runtime_task_id TEXT,
            execution_payload TEXT,
            attempt_no INTEGER NOT NULL DEFAULT 1,
            previous_execution_id INTEGER,
            execution_scope TEXT NOT NULL DEFAULT '',
            observed_state TEXT NOT NULL DEFAULT 'unconfirmed',
            sync_state TEXT NOT NULL DEFAULT 'pending',
            claimed_at TEXT,
            start_requested_at TEXT,
            observed_at TEXT,
            cancel_requested_at TEXT,
            last_event_seq INTEGER NOT NULL DEFAULT 0,
            termination_reason TEXT NOT NULL DEFAULT '',
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ix_exec_device_status_order
            ON loop_item_executions(execution_device_id, status, priority_weight, queued_at);
        CREATE INDEX IF NOT EXISTS ix_exec_agent_status
            ON loop_item_executions(agent_id, status);
        CREATE INDEX IF NOT EXISTS ix_exec_item_status
            ON loop_item_executions(loop_item_id, status);
        CREATE TABLE IF NOT EXISTS loop_item_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id TEXT NOT NULL UNIQUE,
            client_message_id TEXT,
            project_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            sender_type TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            sender_name TEXT NOT NULL,
            message_type TEXT NOT NULL DEFAULT 'text',
            content TEXT NOT NULL DEFAULT '',
            metadata TEXT NOT NULL DEFAULT '{}',
            trigger_message_id TEXT,
            reply_to_message_id TEXT,
            thread_root_message_id TEXT,
            status TEXT NOT NULL DEFAULT 'completed',
            sequence_number INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE INDEX IF NOT EXISTS ix_loop_item_comments_task
            ON loop_item_comments(task_id, sequence_number);
        CREATE TABLE IF NOT EXISTS project_provider_credentials (
            project_store TEXT NOT NULL,
            project_id TEXT NOT NULL,
            task_provider TEXT NOT NULL,
            provider_config TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(project_store, project_id)
        );
        CREATE TABLE IF NOT EXISTS external_project_catalog (
            project_store TEXT NOT NULL,
            project_id TEXT NOT NULL,
            descriptor TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(project_store, project_id)
        );",
    )?;
    // Existing databases created before assignee_agent_id existed.
    let has_assignee_agent = connection
        .prepare("PRAGMA table_info(loop_items)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|column| column == "assignee_agent_id");
    if !has_assignee_agent {
        connection.execute(
            "ALTER TABLE loop_items ADD COLUMN assignee_agent_id TEXT",
            [],
        )?;
    }
    let execution_columns = connection
        .prepare("PRAGMA table_info(loop_item_executions)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    for (column, definition) in [
        // Earlier upgrades only added this field to newly created tables.
        ("execution_payload", "TEXT"),
        ("attempt_no", "INTEGER NOT NULL DEFAULT 1"),
        ("previous_execution_id", "INTEGER"),
        ("execution_scope", "TEXT NOT NULL DEFAULT ''"),
        ("observed_state", "TEXT NOT NULL DEFAULT 'unconfirmed'"),
        ("sync_state", "TEXT NOT NULL DEFAULT 'pending'"),
        ("claimed_at", "TEXT"),
        ("start_requested_at", "TEXT"),
        ("observed_at", "TEXT"),
        ("cancel_requested_at", "TEXT"),
        ("last_event_seq", "INTEGER NOT NULL DEFAULT 0"),
        ("termination_reason", "TEXT NOT NULL DEFAULT ''"),
        ("runtime_instance_id", "TEXT NOT NULL DEFAULT ''"),
    ] {
        if !execution_columns.iter().any(|existing| existing == column) {
            connection.execute(
                &format!("ALTER TABLE loop_item_executions ADD COLUMN {column} {definition}"),
                [],
            )?;
        }
    }
    connection.execute_batch(
        "UPDATE loop_item_executions
         SET attempt_no = CASE WHEN attempt_no < retry_attempt + 1
                               THEN retry_attempt + 1 ELSE attempt_no END,
             execution_scope = CASE WHEN execution_scope = ''
                                    THEN 'project_robot:' || loop_item_id
                                    ELSE execution_scope END;
         UPDATE loop_item_executions
         SET status = 'claimed',
             claimed_at = COALESCE(claimed_at, started_at, queued_at),
             start_requested_at = COALESCE(start_requested_at, started_at, updated_at),
             observed_state = 'unconfirmed', sync_state = 'stale',
             termination_reason = CASE WHEN termination_reason = ''
                                       THEN 'legacy_running_state'
                                       ELSE termination_reason END
         WHERE status = 'running' AND observed_state = 'unconfirmed';
         CREATE INDEX IF NOT EXISTS ix_exec_scope_status
             ON loop_item_executions(execution_scope, status);
         CREATE INDEX IF NOT EXISTS ix_exec_runtime_capacity
             ON loop_item_executions(runtime_instance_id, status);",
    )?;
    // The index must be created after the column exists (old databases need
    // the ALTER first; a missing column here would abort the whole migration
    // and take down the wework_space MCP server).
    connection.execute(
        "CREATE INDEX IF NOT EXISTS ix_loop_items_assignee_agent_id
         ON loop_items(assignee_agent_id)",
        [],
    )?;
    connection.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS tr_local_task_status_created
         AFTER INSERT ON loop_items
         WHEN NEW.resource_type = 'task' AND NEW.status IS NOT NULL
         BEGIN
           UPDATE loop_items
           SET metadata = json_set(
             COALESCE(NEW.metadata, '{}'), '$.status_history',
             json_array(json_object(
               'from_status', '', 'from_status_name', '',
               'to_status', NEW.status,
               'to_status_name', COALESCE((
                 SELECT json_extract(value, '$.name')
                 FROM json_each((SELECT metadata FROM loop_items WHERE id = NEW.cloud_project_id), '$.board_config.statuses')
                 WHERE json_extract(value, '$.id') = NEW.status LIMIT 1
               ), NEW.status),
               'trigger', 'create', 'by_user_id', NULLIF(NEW.created_by_user_id, 0),
               'at', NEW.created_at
             ))
           )
           WHERE id = NEW.id;
         END;
         CREATE TRIGGER IF NOT EXISTS tr_local_task_status_changed
         AFTER UPDATE OF status ON loop_items
         WHEN NEW.resource_type = 'task' AND OLD.status IS NOT NEW.status
         BEGIN
           UPDATE loop_items
           SET metadata = json_set(
             COALESCE(NEW.metadata, '{}'), '$.status_history',
             json_insert(
               COALESCE(json_extract(NEW.metadata, '$.status_history'), json('[]')),
               '$[#]', json_object(
                 'from_status', COALESCE(OLD.status, ''),
                 'from_status_name', COALESCE((
                   SELECT json_extract(value, '$.name')
                   FROM json_each((SELECT metadata FROM loop_items WHERE id = NEW.cloud_project_id), '$.board_config.statuses')
                   WHERE json_extract(value, '$.id') = OLD.status LIMIT 1
                 ), COALESCE(OLD.status, '')),
                 'to_status', COALESCE(NEW.status, ''),
                 'to_status_name', COALESCE((
                   SELECT json_extract(value, '$.name')
                   FROM json_each((SELECT metadata FROM loop_items WHERE id = NEW.cloud_project_id), '$.board_config.statuses')
                   WHERE json_extract(value, '$.id') = NEW.status LIMIT 1
                 ), COALESCE(NEW.status, '')),
                 'trigger', 'local_status_change',
                 'by_user_id', NULLIF(NEW.updated_by_user_id, 0),
                 'at', NEW.updated_at
               )
             )
           )
           WHERE id = NEW.id;
         END;",
    )?;
    stand_in_telemetry::migrate(connection)?;
    stand_in_history_index::ensure_schema(connection)?;
    ensure_runtime_query_schema(connection)?;
    ensure_default_work_item_project(connection)?;
    local_execution_activity::repair_missing_execution_activity(connection)?;
    issue_comment_feed::ensure_schema(connection)?;
    project_coordination_source::ensure_schema(connection)?;
    connection.execute(
        "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?1, ?2)",
        params![LOCAL_SCHEMA_VERSION, now()],
    )?;
    Ok(())
}

pub(super) const RUNTIME_QUERY_SCHEMA_IS_CURRENT_SQL: &str = "SELECT count(*) = 60 AND max(name = 'ix_stand_in_role_remote_due') = 0 FROM sqlite_master
         WHERE (type = 'table' AND name IN (
                    'local_issue_progress', 'binding_runtime_observations', 'local_binding_reconciliation', 'local_binding_bootstrap',
                    'project_coordination_clock', 'project_coordination_changes', 'project_router_legacy_seen',
                    'project_router_pending', 'project_router_receipts'))
            OR (type = 'index' AND name IN (
                    'ix_current_task_link', 'ix_current_device_link', 'ix_issue_link_target', 'ix_retained_task_link', 'ix_current_issue_tasks', 'ix_loop_items_bound_runtime_task', 'ix_loop_items_unfinished_arrangement_user',
                    'ix_coordination_assignment_attempt', 'ix_stand_in_role_request_root', 'ix_stand_in_role_request_parent',
                    'ix_stand_in_role_request_conversation', 'ix_stand_in_prepared_request_root',
                    'ix_stand_in_role_pending_dispatch', 'ix_stand_in_role_remote_due',
                    'ix_stand_in_role_remote_dispatch_due', 'ix_stand_in_role_remote_result_due',
                    'ix_stand_in_role_outstanding', 'ix_stand_in_role_cancel_due',
                    'ix_loop_items_git_sent_event', 'ix_issue_feedback_owner', 'ix_exec_item_latest',
                    'ix_loop_items_board_projection', 'ix_loop_items_runner_history', 'ix_exec_runner_device_history',
                    'ix_exec_runtime_latest', 'ix_open_human_assignment', 'ix_comment_execution',
                    'ix_exec_coordination_review', 'ix_exec_local_queue', 'ix_loop_items_git_uncertain_operation',
                    'ix_loop_items_binding_task_device', 'ix_local_binding_reconciliation_due_external',
                    'ix_local_binding_reconciliation_due_native', 'ix_assignment_receipts_due', 'ix_assignment_receipts_expiry',
                    'ix_project_coordination_changes_seq', 'ix_project_coordination_legacy_issues',
                    'ix_project_coordination_legacy_comments', 'ix_project_router_pending_due',
                    'ix_stand_in_delivery_native', 'ix_stand_in_delivery_pending'))
            OR (type = 'trigger' AND name IN (
                    'clear_local_issue_progress', 'enqueue_local_binding_reconciliation',
                    'project_coordination_loop_items_insert', 'project_coordination_loop_items_delete',
                    'project_coordination_loop_items_update', 'project_coordination_loop_item_comments_insert',
                    'project_coordination_loop_item_comments_delete', 'project_coordination_loop_item_comments_update',
                    'project_coordination_loop_item_executions_insert', 'project_coordination_loop_item_executions_delete',
                    'project_coordination_loop_item_executions_update'))";

fn ensure_runtime_query_schema(connection: &Connection) -> Result<(), rusqlite::Error> {
    connection.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS binding_runtime_observations (
             binding_id TEXT PRIMARY KEY REFERENCES loop_items(id) ON DELETE CASCADE,
             observed_at_ms INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS ix_comment_execution
            ON loop_item_comments(json_extract(metadata, '$.execution_id'), task_id)
            WHERE deleted_at IS NULL AND json_valid(metadata)
              AND json_extract(metadata, '$.execution_id') IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_exec_item_latest
            ON loop_item_executions(loop_item_id, id DESC);
         CREATE INDEX IF NOT EXISTS ix_exec_runtime_latest
            ON loop_item_executions(runtime_device_id, runtime_task_id, id DESC)
            WHERE runtime_device_id IS NOT NULL AND runtime_task_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_open_human_assignment
            ON loop_items(parent_id, sequence_number DESC, id DESC)
            WHERE parent_id IS NOT NULL AND resource_type='task' AND deleted_at IS NULL AND current_delivery_id IS NULL
              AND COALESCE(status, '') != 'completed' AND json_valid(metadata)
              AND json_extract(metadata, '$.collaboration_assignment.assignee_type') = 'human';
         CREATE INDEX IF NOT EXISTS ix_exec_local_queue
            ON loop_item_executions(id) WHERE execution_environment='local' AND status='queued';
         CREATE INDEX IF NOT EXISTS ix_exec_coordination_review
            ON loop_item_executions(id) WHERE {COORDINATION_ACTIVE_EXECUTIONS_SQL};
         CREATE INDEX IF NOT EXISTS ix_exec_runner_device_history
            ON loop_item_executions(loop_item_id, runtime_device_id)
            WHERE runtime_device_id!='';
         CREATE INDEX IF NOT EXISTS ix_loop_items_board_projection
            ON loop_items(cloud_project_id, sort_order, updated_at DESC, id, {})
            WHERE resource_type='task' AND deleted_at IS NULL;
         CREATE INDEX IF NOT EXISTS ix_loop_items_runner_history
            ON loop_items(loop_item_id, device_id)
            WHERE resource_type='execution' AND device_id!='';
         CREATE TABLE IF NOT EXISTS local_issue_progress (
            item_id TEXT PRIMARY KEY REFERENCES loop_items(id) ON DELETE CASCADE,
            previous_status TEXT NOT NULL, completed_at TEXT
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS clear_local_issue_progress
            AFTER UPDATE OF status ON loop_items
            WHEN NEW.resource_type='task' AND OLD.status='in_progress' AND NEW.status IS NOT OLD.status
            BEGIN
                DELETE FROM local_issue_progress WHERE item_id=NEW.id;
            END;
         CREATE INDEX IF NOT EXISTS ix_current_task_link
            ON loop_items(task_id, device_id)
            WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default IS NOT 0;
         CREATE INDEX IF NOT EXISTS ix_current_device_link
            ON loop_items(device_id, task_id)
            WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default IS NOT 0 AND loop_item_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_issue_link_target
            ON loop_items(COALESCE(loop_item_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.external_item_id') END),
                          task_id, device_id, COALESCE(cloud_project_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.project_id') END))
            WHERE resource_type='execution' AND unlinked_at IS NULL;
         CREATE INDEX IF NOT EXISTS ix_retained_task_link
            ON loop_items(task_id,device_id,linked_at)
            WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default=0;
         CREATE INDEX IF NOT EXISTS ix_current_issue_tasks
            ON loop_items(loop_item_id)
            WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default IS NOT 0;
         CREATE INDEX IF NOT EXISTS ix_loop_items_bound_runtime_task
            ON loop_items(device_id, task_id)
            WHERE resource_type = 'execution' AND unlinked_at IS NULL AND loop_item_id IS NOT NULL;
         CREATE TABLE IF NOT EXISTS local_binding_reconciliation (
             device_id TEXT NOT NULL,
             task_id TEXT NOT NULL,
             revision BLOB NOT NULL,
             due_at INTEGER NOT NULL,
             external_probe INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (device_id, task_id)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS local_binding_bootstrap (
             device_id TEXT NOT NULL,
             legacy INTEGER NOT NULL,
             after_task TEXT,
             PRIMARY KEY (device_id, legacy)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS ix_local_binding_reconciliation_due_external
            ON local_binding_reconciliation(device_id, due_at, task_id) WHERE external_probe = 1;
         CREATE INDEX IF NOT EXISTS ix_local_binding_reconciliation_due_native
            ON local_binding_reconciliation(device_id, due_at, task_id) WHERE external_probe = 0;
         CREATE TRIGGER IF NOT EXISTS enqueue_local_binding_reconciliation
            AFTER INSERT ON loop_items
            WHEN NEW.resource_type = 'execution' AND NEW.device_id IS NOT NULL
                 AND NEW.task_id IS NOT NULL AND NEW.loop_item_id IS NOT NULL
                 AND NEW.unlinked_at IS NULL
            BEGIN
                INSERT INTO local_binding_reconciliation(device_id, task_id, revision, due_at)
                VALUES (NEW.device_id, NEW.task_id, randomblob(16), 0)
                ON CONFLICT(device_id, task_id) DO UPDATE
                SET revision = excluded.revision, due_at = 0, external_probe = 0;
            END;
         CREATE INDEX IF NOT EXISTS ix_loop_items_binding_task_device
            ON loop_items(task_id, device_id)
            WHERE resource_type = 'execution' AND unlinked_at IS NULL AND loop_item_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_loop_items_unfinished_arrangement_user
            ON loop_items(resource_type, json_extract(metadata,'$.userId'))
            WHERE resource_type='stand_in_action' AND json_valid(metadata)
              AND json_extract(metadata,'$.kind')='run_arrangement'
              AND json_extract(metadata,'$.status') IN ('pending','sending');
         CREATE INDEX IF NOT EXISTS ix_loop_items_git_sent_event
            ON loop_items(json_extract(metadata,'$.userId'),
                          json_extract(metadata,'$.action.profile'),
                          json_extract(metadata,'$.result.canonicalEventId'))
            WHERE resource_type='stand_in_git_operation' AND json_extract(metadata,'$.status')='succeeded';
         CREATE INDEX IF NOT EXISTS ix_loop_items_git_uncertain_operation
            ON loop_items(json_extract(metadata,'$.userId'),
                          json_extract(metadata,'$.workId'),
                          json_extract(metadata,'$.actionKey'))
            WHERE resource_type='stand_in_git_operation' AND json_extract(metadata,'$.status')='sending';
         CREATE INDEX IF NOT EXISTS ix_coordination_assignment_attempt
            ON loop_item_executions(loop_item_id,json_extract(execution_payload,'$.dispatch_id'),
               json_extract(execution_payload,'$.coordination_round_id'),json_extract(execution_payload,'$.assignment_id'))
            WHERE json_valid(execution_payload) AND json_extract(execution_payload,'$.dispatch_id') IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_stand_in_delivery_native
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.nativeMessageId'))
            WHERE resource_type='stand_in_delivery' AND json_extract(metadata,'$.nativeMessageId') IS NOT NULL;
         CREATE INDEX IF NOT EXISTS ix_stand_in_delivery_pending
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.requestId'))
            WHERE resource_type='stand_in_delivery' AND json_type(metadata,'$.providerTaskId')='text'
              AND json_extract(metadata,'$.nativeMessageId') IS NULL;
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_request_root
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.root'))
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_stand_in_prepared_request_root
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.pendingPreparedCoordination.requestRoot'))
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_type(metadata,'$.pendingPreparedCoordination')='object';
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_pending_dispatch
            ON loop_items(json_extract(metadata,'$.intent.sourceDevice'),coalesce(json_extract(metadata,'$.dependencyCheckAt'),0),created_at,id)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_extract(metadata,'$.taskAddress') IS NULL
              AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
              AND (json_extract(metadata,'$.terminalError') IS NULL
                   OR (json_extract(metadata,'$.intent.sourceRoute') IS NULL AND json_extract(metadata,'$.resultReceipt') IS NULL));
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_remote_dispatch_due
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.intent.sourceDevice'),
                          coalesce(json_extract(metadata,'$.retryAt'),0),created_at,id)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
              AND json_extract(metadata,'$.resultReceipt') IS NULL
              AND json_extract(metadata,'$.taskAddress') IS NULL
              AND json_extract(metadata,'$.terminalError') IS NULL
              AND (json_type(metadata,'$.preparedCoordination') IS NULL
                   OR json_type(metadata,'$.preparedCoordination.activatedReceipt')='text')
              AND coalesce(json_extract(metadata,'$.cancelRequested'),0)=0
              AND (coalesce(json_array_length(metadata,'$.intent.dependsOn'),0)=0
                   OR json_type(metadata,'$.dependencyEvidence')='array');
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_remote_result_due
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.intent.sourceDevice'),
                          coalesce(json_extract(metadata,'$.retryAt'),0),created_at,id)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_extract(metadata,'$.intent.sourceRoute') IS NOT NULL
              AND json_extract(metadata,'$.resultReceipt') IS NULL
              AND (json_extract(metadata,'$.taskAddress') IS NOT NULL
                   OR json_extract(metadata,'$.terminalError') IS NOT NULL
                   OR json_extract(metadata,'$.cancelRequested')=1);
         DROP INDEX IF EXISTS ix_stand_in_role_remote_due;
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_cancel_due
            ON loop_items(json_extract(metadata,'$.intent.sourceDevice'),updated_at,id)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_extract(metadata,'$.cancelRequested')=1 AND json_extract(metadata,'$.resultReceipt') IS NULL;
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_outstanding
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.intent.sourceDevice'),
                          json_extract(metadata,'$.intent.sourceTaskId'),created_at DESC,id DESC)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
              AND json_extract(metadata,'$.resultConsumedAttempt') IS NOT coalesce(json_extract(metadata,'$.attempt'),0)
             AND (json_extract(metadata,'$.resultReceipt') IS NULL
                  OR coalesce(json_extract(metadata,'$.resultConsumedReceipt'),'')
                     != json_extract(metadata,'$.resultReceipt'));
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_request_parent
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.intent.sourceDevice'),
                          json_extract(metadata,'$.intent.sourceTaskId'),created_at DESC,id DESC)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_stand_in_role_request_conversation
            ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.intent.sourceDevice'),
                          json_extract(metadata,'$.intent.roleDelegation.ancestors[0]'),
                          (json_extract(metadata,'$.resultReceipt') IS NULL) DESC,
                          created_at DESC,id DESC)
            WHERE resource_type='stand_in_role_request' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_issue_feedback_owner
            ON loop_items(resource_type,user_id,device_id,status,created_at,id);",
        super::task_records::BOARD_ITEM_SQL
    ))?;
    assignment_receipts::ensure_assignment_receipt_indexes(connection)?;
    LocalTaskStore::ensure_runtime_binding_journal(connection)
}

pub(super) fn schema_is_current(connection: &Connection) -> Result<bool, rusqlite::Error> {
    let migration_table_exists = connection
        .prepare_cached(
            "SELECT EXISTS(
            SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'schema_migrations'
         )",
        )?
        .query_row([], |row| row.get::<_, bool>(0))?;
    if !migration_table_exists {
        return Ok(false);
    }
    connection
        .prepare_cached(
            "SELECT EXISTS(
            SELECT 1 FROM schema_migrations WHERE version = ?1
         )",
        )?
        .query_row([LOCAL_SCHEMA_VERSION], |row| row.get::<_, bool>(0))
}

pub(super) fn ensure_default_work_item_project(
    connection: &Connection,
) -> Result<(), TaskRuntimeError> {
    if !default_work_item_project_is_current(connection)? {
        repair_default_work_item_project(connection)?;
    }
    Ok(())
}

pub(super) const DEFAULT_WORK_ITEM_PROJECT_IS_CURRENT_SQL: &str = "SELECT EXISTS(
            SELECT 1 FROM loop_items
            WHERE id = ?1 AND resource_type = 'project'
              AND project_key = ?2
              AND status = 'active'
              AND deleted_at IS NULL
              AND json_extract(metadata, '$.system_kind') = 'default_work_items'
         )";

fn default_work_item_project_is_current(connection: &Connection) -> Result<bool, rusqlite::Error> {
    connection
        .prepare_cached(DEFAULT_WORK_ITEM_PROJECT_IS_CURRENT_SQL)?
        .query_row(
            params![DEFAULT_WORK_ITEM_PROJECT_ID, DEFAULT_WORK_ITEM_PROJECT_KEY],
            |row| row.get::<_, bool>(0),
        )
}

fn repair_default_work_item_project(connection: &Connection) -> Result<(), TaskRuntimeError> {
    {
        let timestamp = now();
        let metadata = local_project_metadata(TaskProviderKind::Local, json!({}));
        let metadata = json!({
            "system_kind": "default_work_items",
            "project_store": metadata["project_store"],
            "task_provider": metadata["task_provider"],
            "provider_config": metadata["provider_config"],
            "board_config": metadata["board_config"],
            "tags": metadata["tags"],
        });
        let conflicting_project_ids = connection
            .prepare(
                "SELECT id FROM loop_items
                 WHERE resource_type = 'project' AND project_key = ?1 AND id != ?2",
            )?
            .query_map(
                params![DEFAULT_WORK_ITEM_PROJECT_KEY, DEFAULT_WORK_ITEM_PROJECT_ID],
                |row| row.get::<_, String>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        for project_id in conflicting_project_ids {
            let replacement_key = unused_project_key(connection)?;
            connection.execute(
                "UPDATE loop_items
                 SET project_key = ?1, updated_at = ?2
                 WHERE id = ?3 AND resource_type = 'project'",
                params![replacement_key, timestamp, project_id],
            )?;
        }
        connection.execute(
            "INSERT OR IGNORE INTO loop_items (
                id, resource_type, project_space, public_id, project_key, name,
                description, storage_prefix, next_item_number, status, sort_order,
                metadata, version, created_at, updated_at
             ) VALUES (?1, 'project', 'default', ?1, ?2, ?3, ?4, ?5, 1, 'active',
                       0, ?6, 1, ?7, ?7)",
            params![
                DEFAULT_WORK_ITEM_PROJECT_ID,
                DEFAULT_WORK_ITEM_PROJECT_KEY,
                "我的任务",
                "自动收纳任务，并同步每次执行的生命周期。",
                format!("projects/{DEFAULT_WORK_ITEM_PROJECT_ID}"),
                metadata.to_string(),
                timestamp,
            ],
        )?;
        connection.execute(
            "UPDATE loop_items
             SET project_key = ?1, name = ?2, description = ?3, metadata = ?4,
                 status = 'active', deleted_at = NULL, updated_at = ?5
             WHERE id = ?6 AND resource_type = 'project'",
            params![
                DEFAULT_WORK_ITEM_PROJECT_KEY,
                "我的任务",
                "自动收纳任务，并同步每次执行的生命周期。",
                metadata.to_string(),
                timestamp,
                DEFAULT_WORK_ITEM_PROJECT_ID,
            ],
        )?;
        let canonical_project_exists = connection.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM loop_items
                WHERE id = ?1 AND resource_type = 'project'
                  AND project_key = ?2
                  AND json_extract(metadata, '$.system_kind') = 'default_work_items'
             )",
            params![DEFAULT_WORK_ITEM_PROJECT_ID, DEFAULT_WORK_ITEM_PROJECT_KEY],
            |row| row.get::<_, bool>(0),
        )?;
        if !canonical_project_exists {
            return Err(TaskRuntimeError::Invalid(
                "failed to reserve the default work-item project".to_owned(),
            ));
        }
    }
    Ok(())
}

pub(super) fn unused_project_key(connection: &Connection) -> Result<String, rusqlite::Error> {
    loop {
        let candidate =
            format!("PRJ{}", &Uuid::new_v4().simple().to_string()[..8]).to_ascii_uppercase();
        let exists = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items WHERE project_key = ?1)",
            [&candidate],
            |row| row.get::<_, bool>(0),
        )?;
        if !exists {
            return Ok(candidate);
        }
    }
}
