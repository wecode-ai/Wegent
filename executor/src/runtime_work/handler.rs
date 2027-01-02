// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[cfg(test)]
use super::runtime_handle_messages::{
    append_completed_transcript_messages, set_transcript_snapshot_messages,
};
use wegent_protocol::JsonFields;

use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    env, fs,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, Instant},
};

use chrono::Local;
use futures_util::{stream, StreamExt};
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Mutex as AsyncMutex, Semaphore};
use tokio::time::sleep;

use crate::{
    agents::{
        codex_notification_requires_user_input, codex_runtime_approval_policy,
        select_wework_codex_user_instructions, AgentCommandPlanner, AgentProcessEngine,
        CodexActiveTurnCallback, CodexActiveTurnFinishedCallback, CodexAppServerClient,
        CodexAppServerTurnOptions, CodexIdleMutationError, CodexNotification,
        CodexRequestUserInputReceiver, CodexThreadStartedCallback, CODEX_APP_SERVER_TURN_CANCELLED,
        CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE, CODEX_READ_ONLY_PERMISSION_PROFILE,
        CODEX_WORKSPACE_PERMISSION_PROFILE,
    },
    attachments::device_runtime_attachment_task_dir,
    config::device::ConnectionConfig,
    hooks::{
        codex::{post_tool_use_from_notification, CodexHookContext},
        host::HookService,
        model::HookUser,
    },
    local::app_ipc::{AppIpcError, LocalEndpointRole, RuntimeWorkHandler},
    logging::log_executor_event,
    protocol::ExecutionRequest,
    runner::ExecutionOutcome,
    server::{
        executor_loopback_base_url, harness_context, local_decision_proxy, local_model_proxy,
    },
    task_runtime::LocalTaskStore,
};

const WORKTREE_RECONCILIATION_RETRY_INTERVAL: Duration = Duration::from_secs(5);
const DEFAULT_RESTORE_STARTUP_CONCURRENCY: usize = 2;
const RESTORE_STARTUP_CONCURRENCY_ENV: &str = "WEGENT_RUNTIME_RESTORE_CONCURRENCY";
const RESTORED_TURN_MARKER: &str = "wegent_restore_after_restart";
const RESUME_GOAL_ONLY_MARKER: &str = "wegent_resume_goal_only";
const GOAL_NEEDS_ATTENTION_MARKER: &str = "wegent_goal_needs_attention";
const RESTORE_STARTUP_TIMEOUT: Duration = Duration::from_secs(120);
const INTERACTION_WAITING_FOR_USER_INPUT: &str = "waitingForUserInput";
const INTERACTION_AWAITING_USER_REPLY: &str = "awaitingUserReply";
const COLLABORATION_MANAGER_CONTEXT_KEY: &str = "collaborationManagerContext";

enum RestoreStartupState {
    Waiting {
        _permit: tokio::sync::OwnedSemaphorePermit,
    },
    Active,
    TimedOut,
    Finished,
}

struct RestoreStartupGate {
    state: Mutex<RestoreStartupState>,
}

impl RestoreStartupGate {
    fn new(permit: tokio::sync::OwnedSemaphorePermit) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(RestoreStartupState::Waiting { _permit: permit }),
        })
    }

    fn try_activate(&self) -> bool {
        let mut state = self
            .state
            .lock()
            .expect("restore startup state lock should not be poisoned");
        if matches!(*state, RestoreStartupState::Active) {
            return true;
        }
        if !matches!(*state, RestoreStartupState::Waiting { .. }) {
            return false;
        }
        *state = RestoreStartupState::Active;
        true
    }

    fn try_timeout(&self) -> bool {
        let mut state = self
            .state
            .lock()
            .expect("restore startup state lock should not be poisoned");
        if !matches!(*state, RestoreStartupState::Waiting { .. }) {
            return false;
        }
        *state = RestoreStartupState::TimedOut;
        true
    }

    fn finish(&self) {
        let mut state = self
            .state
            .lock()
            .expect("restore startup state lock should not be poisoned");
        if matches!(
            *state,
            RestoreStartupState::Waiting { .. } | RestoreStartupState::Active
        ) {
            *state = RestoreStartupState::Finished;
        }
    }
}

mod a2a;
#[path = "handler/providers/acp/acp_providers.rs"]
mod acp_providers;
#[path = "handler/providers/acp/acp_sessions.rs"]
mod acp_sessions;
#[path = "handler/providers/acp/acp_turns.rs"]
mod acp_turns;
mod active_text;
mod active_transcript;
mod archives;
mod assignment_receipts;
pub(in crate::runtime_work) mod assignment_runtime_states;
mod async_questions;
#[path = "handler/providers/acp/native_sessions.rs"]
mod native_sessions;
mod providers;
mod question_replies;
mod response_blocks;
use question_replies::PreparedQuestionReply;
mod automatic_turns;
mod automation_rpc;
mod background_terminals;
mod bounded_history;
#[path = "handler/providers/claude/claude_turns.rs"]
mod claude_turns;
#[path = "handler/providers/claude/usage.rs"]
mod claude_usage;
#[path = "handler/providers/codex/codex_accounts.rs"]
mod codex_accounts;
pub(crate) use codex_accounts::read_codex_auth_status;
mod assistant_message_inbox;
#[path = "handler/providers/codex/codex_config.rs"]
mod codex_config;
mod collection;
mod command_items;
mod command_journal;
mod concurrency;
mod connection_dependencies;
mod connections;
mod context_compaction;
mod control;
mod control_metadata;
mod conversation_provider;
mod conversation_sessions;
mod creation;
mod execution_control;
mod fork_transfer;
mod git_connections;
mod git_source_workspace;
mod git_webhook_setup;
mod goal_model_route;
mod goal_status;
mod group_model_turn;
mod handoff;
mod history_inventory;
mod history_maintenance;
mod hooks;
pub(super) mod lifecycle;
mod manager_event;
mod manager_stop;
mod mcp_app_source;
mod mcp_approval_context;
mod mcp_apps;
mod multi_worktree;
mod notifications;
mod order_queue;
mod orphan_archives;
mod personal_pipeline;
mod personal_stand_in;
mod platform_continuation;
mod platform_turns;
mod plugin_install;
mod plugin_marketplace;
mod project_coordination_binding;
mod project_coordination_commands;
mod project_coordination_execution;
mod project_coordinator;
mod project_preparation;
mod project_programs;
mod project_router;
mod queries;
mod queries_projection;
#[path = "handler/providers/codex/quota_recovery.rs"]
mod quota_recovery;
mod robot_queue_rpc;
mod runner_catalog;
pub(super) use runner_catalog::{claude_explicit_provider, claude_service_endpoint};
mod runner_cloud_models;
mod runtime_owner;
mod segment_retention;
mod side_source;
mod sidebar;
mod stand_in;
mod stand_in_agent;
mod stand_in_arrangements;
mod stand_in_assignment_intake;
mod stand_in_assistant_messages;
mod stand_in_calendar;
mod stand_in_connection_guidance;
mod stand_in_context;
pub(in crate::runtime_work) mod stand_in_conversations;
mod stand_in_diagnostics;
mod stand_in_dispatches;
mod stand_in_events;
mod stand_in_execution;
mod stand_in_ghost_evaluation;
mod stand_in_history;
mod stand_in_identity_rework;
mod stand_in_ingress;
mod stand_in_issue_follow;
mod stand_in_issue_mentions;
mod stand_in_issue_replies;
mod stand_in_issue_training;
mod stand_in_lifecycle;
mod stand_in_memory;
mod stand_in_memory_progress;
mod stand_in_memory_review;
mod stand_in_personal_issues;
mod stand_in_processing;
mod stand_in_proposal_continuations;
mod stand_in_read_sources;
mod stand_in_review;
mod stand_in_role_cancellation;
mod stand_in_role_delegation;
mod stand_in_role_dependencies;
mod stand_in_role_grant;
mod stand_in_role_results;
mod stand_in_schedules;
mod stand_in_share_sync;
mod stand_in_shared_conversation;
mod stand_in_source_tasks;
mod stand_in_subagents;
pub(super) use stand_in_subagents::{
    NATIVE_CHILDREN, NATIVE_CHILD_PARENT_OUTCOME, NATIVE_CHILD_RESULTS,
};
mod stand_in_outcome;
mod stand_in_task_permissions;
mod stand_in_task_results;
mod stand_in_tasks;
mod stand_in_telemetry;
mod stand_in_training;
mod stand_in_training_connections;
mod stand_in_training_progress;
mod stand_in_work;
mod stand_in_workspace;
mod submitted_model;
mod supervisor;
use concurrency::{
    QueuedTurnSnapshot, ReservationOwner, RuntimeSettings, RuntimeTaskKind, RuntimeTurnScheduler,
};
pub(super) use supervisor::supervisor_deadline;

mod assistant_history_pagination;
mod generated_issue_title;
mod keybindings;
mod reply_prediction_learning;
mod reply_prediction_learning_distill;
mod system;
mod tasks;
mod text_generation;
mod transcript_diagnostics;
mod transcript_overlays;
mod transcript_read_link;
mod transcript_search;
mod transcript_sync;
mod turn_settlement;
use turn_settlement::TurnSettlement;
mod message_sequences;
mod turn_queue_store;
mod turns;
mod workspace_read;
mod workspaces;

use super::{
    automations::{AutomationRunStatus, AutomationStore},
    codex_global_state::{
        activate_codex_global_project, open_codex_global_project,
        register_codex_global_thread_workspace_root, remove_codex_global_project,
        rename_codex_global_project, reorder_codex_global_project_thread,
        reorder_codex_global_projects, set_codex_global_project_appearance,
        set_codex_global_project_pinned, set_codex_global_thread_pinned,
        sync_codex_global_remote_projects, upsert_codex_global_local_project,
        CodexGlobalProjectIndex, CodexGlobalRemoteProject, RemoteProjectsSyncOptions,
    },
    codex_notifications::{codex_notification, is_root_codex_turn_event},
    codex_rollout::rollout_context_usage,
    codex_transcript_page::{
        load_codex_transcript, load_codex_transcript_navigation, read_codex_thread_metadata,
        CodexTranscriptDirection, CodexTranscriptNavigation, CodexTranscriptPage,
        CodexTranscriptRequest,
    },
    connectors::ConnectorRuntime,
    events::{
        emit_response_event, emit_runtime_work_changed, is_context_compaction_request,
        next_runtime_event_sequence, CodexNotificationEventMapper,
    },
    notification_mapping::{codex_stream_debug_enabled, set_codex_stream_debug_enabled},
    response::{
        archived_conversations_response, codex_thread_has_in_progress_turn,
        codex_thread_in_progress_turn_id, codex_thread_terminal_task_status,
        runtime_status_is_running, search_result_item, workspace_response, RuntimeTaskLink,
        RuntimeWorkspaceLink, SearchResultMatch,
    },
    runtime_handle_messages::{
        append_runtime_handle_user_message_presentation, append_unique_transcript_messages,
        bind_runtime_handle_user_message_presentation_to_turn, cached_messages,
        clear_completed_transcript_messages, clear_runtime_handle_messages,
        clear_transcript_snapshot_messages, completed_transcript_messages,
        merge_assistant_transcript_message, set_runtime_handle_messages,
        transcript_snapshot_message_refs, transcript_snapshot_messages,
        transcript_snapshot_pagination, user_message_presentations, visit_transcript_blocks_mut,
    },
    store::{runtime_work_dir, RuntimeWorkStore},
    transcript::{notification_item, transcript_messages},
    transcript_page::transcript_page,
    util::{
        apply_runtime_payload_metadata, bool_field, cloud_project_id, execution_request, id_field,
        infer_workspace_kind, integer_field, is_codex_context_compaction_item_type,
        is_codex_runtime, item_id, item_type, model_provider_routing, normalize_device_id,
        normalize_runtime_goal_timestamps, normalize_workspace_path, now_ms, prompt_text,
        raw_string_field, replace_runtime_task_id, restore_cloud_project_id, restore_origin,
        runtime_task_id, set_runtime_task_title, string_field, timestamp_ms_field,
        workspace_group_path, workspace_path,
    },
    worktrees::{WorktreeManager, WorktreeSettingsPatch},
};

const CODEX_THREAD_LIST_PAGE_SIZE: usize = 100;
const CODEX_THREAD_LIST_MAX_ITEMS: usize = 500;
const CODEX_THREAD_SOURCE_KINDS: &[&str] = &["cli", "vscode", "exec", "appServer"];
const PENDING_THREAD_EVENT_ROUTE_PREFIX: &str = "pending:";
const ACTIVE_CODEX_TURN_WAIT_ATTEMPTS: usize = 20;
const ACTIVE_CODEX_TURN_WAIT_MS: u64 = 50;
const CODEX_TRANSCRIPT_PAGE_SIZE: usize = 40;
const CODEX_TRANSCRIPT_NAVIGATION_CACHE_TTL: Duration = Duration::from_secs(30);
const CODEX_TRANSCRIPT_NAVIGATION_CACHE_MAX_ENTRIES: usize = 64;
const PROVIDER_STATE_RECONCILIATION_TIMEOUT: Duration = Duration::from_millis(500);
const PROVIDER_TURN_INTERRUPT_WAIT_ATTEMPTS: usize = 100;
/// How long the App-IPC caller waits for a compaction response. The owned native
/// action retains its activity and model route until completion beyond this.
pub(crate) const CONTEXT_COMPACTION_ACTION_BUDGET_SECONDS: u64 = 180;
const PROVIDER_TURN_INTERRUPT_WAIT_MS: u64 = 100;
const TRANSCRIPT_NAVIGATION_PREVIEW_CHARS: usize = 96;
const SEARCH_SNIPPET_CONTEXT_CHARS: usize = 80;
const SEARCH_SNIPPET_MAX_CHARS: usize = 240;
const ARCHIVED_BACKGROUND_THREAD_DELETE_SLOW_THRESHOLD: Duration = Duration::from_secs(5);
const ARCHIVED_BACKGROUND_DELETE_INTERVAL: Duration = Duration::from_millis(250);
const ARCHIVED_BACKGROUND_FORK_RETRY_LIMIT: usize = 3;
const ARCHIVED_BACKGROUND_FORK_RETRY_DELAY: Duration = Duration::from_secs(1);
const WORKTREE_AUTO_CLEANUP_IDLE_DELAY: Duration = Duration::from_secs(5 * 60);
const WORKTREE_AUTO_CLEANUP_BATCH_DELAY: Duration = Duration::from_secs(30);
const WORKTREE_AUTO_CLEANUP_ERROR_DELAY: Duration = Duration::from_secs(5 * 60);
const CODEX_OFFICIAL_PROVIDER_ID: &str = "openai";
const CODEX_OFFICIAL_PROVIDER_NAME: &str = "CodeX";
const DEFAULT_MAX_CONCURRENT_TASKS: usize = 10;
const MIN_MAX_CONCURRENT_TASKS: usize = 1;
const MAX_MAX_CONCURRENT_TASKS: usize = 20;
const MAX_PENDING_CODEX_NOTIFICATIONS: usize = 256;

fn restore_startup_concurrency(max_concurrent_tasks: usize) -> usize {
    let configured = env::var(RESTORE_STARTUP_CONCURRENCY_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok());
    normalized_restore_startup_concurrency(configured, max_concurrent_tasks)
}

fn normalized_restore_startup_concurrency(
    configured: Option<usize>,
    max_concurrent_tasks: usize,
) -> usize {
    configured
        .unwrap_or(DEFAULT_RESTORE_STARTUP_CONCURRENCY)
        .clamp(1, max_concurrent_tasks.max(1))
}

fn worktree_error_code(error: &str) -> &'static str {
    [
        "worktree_source_missing",
        "worktree_source_not_git",
        "worktree_source_changed",
        "worktree_source_invalid",
        "worktree_root_unwritable",
        "worktree_git_common_dir_unwritable",
        "worktree_ref_not_found",
        "worktree_invalid_ref",
        "worktree_subpath_missing",
        "worktree_subpath_invalid",
        "worktree_target_conflict",
        "worktree_persistent_storage_unverified",
    ]
    .into_iter()
    .find(|code| error.starts_with(&format!("{code}:")))
    .unwrap_or("worktree_prepare_failed")
}

#[derive(Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SpawnTurnRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claude_edit: Option<claude_turns::ClaudeEditIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scoped_followup: Option<stand_in_tasks::ScopedFollowupAdmission>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    platform_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_kind: Option<RuntimeTaskKind>,
    local_task_id: String,
    #[serde(default = "default_turn_runtime")]
    runtime: String,
    request: ExecutionRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    send_payload: Option<Value>,
    direct_thread_id: Option<String>,
    fork_thread_id: Option<String>,
    fork_thread_path: Option<String>,
    resume_thread_id: Option<String>,
    initial_thread_goal: Option<Value>,
}

fn default_turn_runtime() -> String {
    "codex".to_owned()
}

fn standalone_chat_workspace_path(
    local_task_id: &str,
    request: &ExecutionRequest,
) -> Option<String> {
    if !is_standalone_chat_workspace(request) {
        return None;
    }
    let segment = workspace_segment(local_task_id);
    let path = standalone_workspace_root()
        .join(Local::now().format("%Y-%m-%d").to_string())
        .join(segment);
    if let Err(error) = fs::create_dir_all(&path) {
        log_executor_event(
            "runtime work standalone workspace create failed",
            &[("error", error.to_string())],
        );
        return None;
    }
    Some(path.display().to_string())
}

fn standalone_workspace_root() -> PathBuf {
    env::var_os("WEGENT_STANDALONE_WORKSPACE_ROOT")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join("Documents").join("Codex"))
}

fn is_standalone_chat_workspace(request: &ExecutionRequest) -> bool {
    request
        .extra
        .get("standalone_chat_workspace")
        .or_else(|| request.extra.get("standaloneChatWorkspace"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn workspace_segment(value: &str) -> String {
    let segment = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_owned();
    if segment.is_empty() {
        format!("chat-{}", now_ms())
    } else {
        segment
    }
}

fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(env::temp_dir)
}

#[derive(Clone)]
struct CodexModelProviderInfo {
    id: String,
    display_name: String,
    kind: &'static str,
    current: bool,
}

fn current_codex_model_provider_from_config(config_response: &Value) -> CodexModelProviderInfo {
    let configured_provider = crate::agents::configured_inference_model_provider();
    current_codex_model_provider(config_response, &configured_provider)
}

fn current_codex_model_provider(
    config_response: &Value,
    configured_provider: &str,
) -> CodexModelProviderInfo {
    let config = config_response
        .get_object("config")
        .cloned()
        .unwrap_or_default();
    let runtime_provider = string_from_map(&config, "modelProvider")
        .or_else(|| string_from_map(&config, "model_provider"))
        .filter(|provider| {
            provider != crate::server::codex_model_catalog::PROVIDER_ID
                && provider != crate::server::codex_model_catalog::LEGACY_PROVIDER_ID
                && provider != "wework-catalog"
        });
    let current_provider = if configured_provider != CODEX_OFFICIAL_PROVIDER_ID {
        configured_provider.to_owned()
    } else {
        runtime_provider.unwrap_or_else(|| configured_provider.to_owned())
    };
    let display_name = config
        .get("model_providers")
        .or_else(|| config.get("modelProviders"))
        .and_then(Value::as_object)
        .and_then(|providers| providers.get(&current_provider))
        .and_then(Value::as_object)
        .and_then(|provider| string_from_map(provider, "name"))
        .unwrap_or_else(|| {
            if current_provider == CODEX_OFFICIAL_PROVIDER_ID {
                CODEX_OFFICIAL_PROVIDER_NAME.to_owned()
            } else {
                current_provider.clone()
            }
        });
    let kind = if current_provider == CODEX_OFFICIAL_PROVIDER_ID {
        "official"
    } else {
        "provider"
    };
    CodexModelProviderInfo {
        id: current_provider,
        display_name,
        kind,
        current: true,
    }
}

fn codex_models_with_provider(response: &Value, provider: &CodexModelProviderInfo) -> Vec<Value> {
    response
        .get_array("data")
        .map(|models| {
            models
                .iter()
                .filter_map(|model| {
                    let mut model = model.clone();
                    let object = model.as_object_mut()?;
                    object.insert("providerId".to_owned(), Value::String(provider.id.clone()));
                    object.insert(
                        "providerName".to_owned(),
                        Value::String(provider.display_name.clone()),
                    );
                    object.insert(
                        "providerType".to_owned(),
                        Value::String(provider.kind.to_owned()),
                    );
                    object.insert("providerCurrent".to_owned(), Value::Bool(provider.current));
                    Some(model)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn string_from_map(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(Value::as_str)
        .and_then(non_empty_string)
}

fn non_empty_string(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_owned())
    }
}

fn hook_payload<T: serde::de::DeserializeOwned>(
    payload: &Value,
    key: &str,
) -> Result<T, AppIpcError> {
    let value = payload
        .get(key)
        .cloned()
        .ok_or_else(|| AppIpcError::bad_request(format!("{key} is required")))?;
    serde_json::from_value(value)
        .map_err(|error| AppIpcError::bad_request(format!("invalid {key}: {error}")))
}

fn hook_rpc_error(error: String) -> AppIpcError {
    AppIpcError::new("hook_error", error)
}

enum RpcControl {
    PrivateAssistant(String),
    Unscoped,
    Desktop,
    Personal(Option<turns::ControlAccountScope>),
}

type SupervisorCancels = HashMap<String, (u64, watch::Sender<bool>)>;

#[derive(Clone)]
pub struct RuntimeWorkRpcHandler {
    #[cfg(test)]
    transcript_test_workers: Option<Arc<tokio::sync::Semaphore>>,
    device_id: String,
    codex_app_server: CodexAppServerClient,
    claude_process_engine: AgentProcessEngine,
    claude_usage: Arc<claude_usage::ReportedQuota>,
    codex_runtime_proxy_config: Arc<AsyncMutex<CodexRuntimeProxyConfig>>,
    startup_recovery_deferred: Arc<AtomicBool>,
    native_child_recovery_started: Arc<AtomicBool>,
    native_child_result_ready: Arc<tokio::sync::Notify>,
    bundled_plugin_marketplace_reconciliation: Arc<AsyncMutex<()>>,
    event_tx: Option<broadcast::Sender<Value>>,
    next_execution_id: Arc<AtomicU64>,
    task_send_gates: collection::TaskSendGates,
    diff_pages: Arc<crate::local::git_commands::file_pages::FilePages>,
    worktree_lifecycle_gates: Arc<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>>,
    goal_status_revisions:
        Arc<Mutex<HashMap<String, Weak<Mutex<goal_status::GoalStatusRevision>>>>>,
    cancelled_pending_sends: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    archiving_tasks: Arc<Mutex<HashMap<String, usize>>>,
    stand_in_lifecycle_gate: Arc<Mutex<()>>,
    assistant_execution_placements: Arc<Mutex<stand_in_lifecycle::ExecutionPlacements>>,
    remote_role_result_hints:
        Arc<Mutex<std::collections::VecDeque<stand_in_role_results::RemoteRoleResultHint>>>,
    dispatch_waits: Arc<stand_in_dispatches::DispatchWaits>,
    local_role_dispatch_wakeup: Arc<tokio::sync::Notify>,
    remote_role_result_wakeup: Arc<tokio::sync::Notify>,
    device_role_relay: Arc<Mutex<Option<super::reader::DeviceRoleConnection>>>,
    turn_scheduler: Arc<Mutex<RuntimeTurnScheduler>>,
    active_goal_turns: Arc<Mutex<HashMap<String, SpawnTurnRequest>>>,
    connection_goal_reconciliations: Arc<Mutex<HashMap<String, u64>>>,
    connection_observation_activations: Arc<tokio::sync::RwLock<()>>,
    restore_startup_semaphore: Arc<Semaphore>,
    restore_issue_materialization_semaphore: Arc<Semaphore>,
    command_journal: Arc<Mutex<command_journal::CommandJournal>>,
    legacy_owner_replays: Arc<Mutex<submitted_model::LegacyOwnerReplayIndex>>,
    turn_queue_operation: Arc<AsyncMutex<()>>,
    message_sequence_tasks: Arc<Mutex<HashMap<String, message_sequences::SequenceWake>>>,
    message_sequence_restore_started: Arc<AtomicBool>,
    message_sequence_restored: Arc<AtomicBool>,
    turn_queue_path: Arc<PathBuf>,
    history_maintenance_wakeup: Arc<tokio::sync::Notify>,
    history_measurement_slots: Arc<Semaphore>,
    quota_wake: Arc<tokio::sync::Notify>,
    retrying_queue_records: Arc<Mutex<HashSet<turns::QueueRecord>>>,
    queue_restore_failed: bool,
    queue_isolation: Arc<turn_queue_store::Isolation>,
    queue_reconciled: Arc<AtomicBool>,
    quota_waker_started: Arc<AtomicBool>,
    preparing_turns: Arc<Mutex<HashMap<String, PreparingTurn>>>,
    active_local_executions: Arc<Mutex<HashMap<String, ActiveLocalExecution>>>,
    active_codex_turn_count: Arc<AtomicUsize>,
    live_acp_sessions: Arc<acp_sessions::AcpSessions<acp_turns::ParkedSession>>,
    active_text_generations: Arc<Mutex<HashMap<String, Option<oneshot::Sender<()>>>>>,
    pending_reply_predictions: Arc<Mutex<reply_prediction_learning::PendingReplyPredictions>>,
    pending_reply_prediction_count: Arc<AtomicUsize>,
    reply_prediction_learning_cache:
        Arc<Mutex<reply_prediction_learning::ReplyPredictionLearningCache>>,
    training_preflights: Arc<Mutex<HashMap<String, stand_in_training_progress::TrainingPreflight>>>,
    active_codex_transcript_items: Arc<Mutex<HashMap<String, ActiveCodexTranscriptItems>>>,
    codex_transcript_navigation_cache: Arc<Mutex<HashMap<String, CachedCodexTranscriptNavigation>>>,
    active_request_user_inputs: Arc<Mutex<HashMap<String, ActiveRequestUserInput>>>,
    supervisor_model_configs: Arc<Mutex<HashMap<String, Arc<supervisor::CachedSupervisorModel>>>>,
    runtime_model_configs: Arc<Mutex<HashMap<String, Value>>>,
    creation_model_profiles: Arc<Mutex<creation::CreationModelProfiles>>,
    submitted_model_bindings:
        Arc<Mutex<HashMap<String, submitted_model::SubmittedInterfaceBinding>>>,
    local_runner_models: Arc<Mutex<runner_catalog::LocalRunnerModels>>,
    active_collaboration_rounds: Arc<Mutex<HashSet<String>>>,
    collaboration_device_registered: Arc<tokio::sync::Notify>,
    thread_event_routing: Arc<Mutex<RuntimeThreadEventRouting>>,
    codex_notification_delivery: Arc<Mutex<()>>,
    notification_router: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    local_issue_scheduler_started: Arc<AtomicBool>,
    local_binding_reconciliation_gate: Arc<AsyncMutex<()>>,
    archived_delete_tx: mpsc::UnboundedSender<archives::ArchivedDeleteKey>,
    automation_store: AutomationStore,
    task_store_path: Arc<PathBuf>,
    task_list_encoder: Arc<crate::local::backend::runtime_rpc_encoding::TaskListEncoder>,
    issue_store_pool: Arc<crate::task_runtime::LocalTaskStorePool>,
    store: RuntimeWorkStore,
    worktrees: WorktreeManager,
    worktree_reconciliation_state: Arc<AsyncMutex<StartupReconciliationState>>,
    worktree_cleanup_wake: Arc<Mutex<watch::Sender<()>>>,
    opened_workspace_roots: Arc<Mutex<HashSet<PathBuf>>>,
    hook_service: HookService,
    connectors: ConnectorRuntime,
    /// Authoritative backend connection configuration (URL + auth tokens)
    /// updated by `executor.backend.configure`. Runtime task payloads do not
    /// carry credentials, so turns fill them from here before launching the
    /// project-space MCP server.
    backend_connection: Arc<Mutex<Option<ConnectionConfig>>>,
    verified_connection_owner: runtime_owner::ConnectionOwnerCache,
    connection_owner_initialization: Arc<AsyncMutex<()>>,
    project_programs: project_programs::Host,
    project_binding_discovery: Arc<AsyncMutex<Option<project_router::BindingDiscovery>>>,
    connection_owner_verification: Arc<runtime_owner::OwnerVerification>,
    remote_comment_scope_cache:
        Arc<Mutex<Option<stand_in_issue_follow::passive::RemoteCommentScopeCache>>>,
    portable_scope: Arc<Mutex<Option<(String, String)>>>,
    stand_in_intake_workers: Arc<Mutex<stand_in_processing::StandInIntakeWorkers>>,
    backend_device_route: Option<Arc<Mutex<Option<String>>>>,
    cloud_connection_observations: Arc<AtomicBool>,
    connection_dispatcher_started: Arc<AtomicBool>,
    connection_event_store_preparation_pending: Arc<AtomicBool>,
    connection_event_recovery_deferred: Arc<AtomicBool>,
    ci_turn_released: broadcast::Sender<String>,
    connection_subscribers: Arc<Mutex<stand_in_ingress::ConnectionSubscribers>>,
    timer_schedule_changed: Arc<tokio::sync::Notify>,
    connection_observation_wakeup: Arc<tokio::sync::Notify>,
    boot_id: Arc<String>,
    handoff_owner: Arc<Mutex<Option<tempfile::NamedTempFile>>>,
    handoff_recovery_started: Arc<AtomicBool>,
    supervisor_cancels: Arc<Mutex<SupervisorCancels>>,
    supervisor_completions: Arc<OnceLock<mpsc::Sender<supervisor::CompletionWake>>>,
    supervisor_eval_seq: Arc<std::sync::atomic::AtomicU64>,
    supervisor_preparation: Arc<tokio::sync::Semaphore>,
    supervisor_cli_semaphore: Arc<tokio::sync::Semaphore>,
}

struct CodexRuntimeProxyConfig {
    initialized: bool,
    proxy_url: Option<String>,
}

impl Default for CodexRuntimeProxyConfig {
    fn default() -> Self {
        Self {
            initialized: true,
            proxy_url: None,
        }
    }
}

#[derive(Default)]
struct StartupReconciliationState {
    completed: bool,
    last_attempt: Option<Instant>,
}

impl StartupReconciliationState {
    fn due(&self) -> bool {
        !self.completed
            && self
                .last_attempt
                .is_none_or(|at| at.elapsed() >= WORKTREE_RECONCILIATION_RETRY_INTERVAL)
    }
}

struct ActiveLocalExecution {
    provider_turn_id: Option<String>,
    delegation: Option<Box<stand_in_outcome::AcceptedDelegation>>,
    platform_task: Option<(
        String,
        Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>,
    )>,
    execution_id: u64,
    request: Option<ExecutionRequest>,
    generated_user_start: Option<Arc<std::sync::Once>>,
    stop_requested: bool,
    stop_acknowledged: bool,
    cancel: oneshot::Sender<()>,
    stopped: oneshot::Receiver<()>,
    claude_approvals: HashMap<String, claude_turns::PendingApproval>,
    codex_turn: Option<CountedCodexTurn>,
    native_turn_settled: bool,
    settled: watch::Sender<()>,
    running_commands: Arc<background_terminals::RunningCommands>,
}

enum ActiveLocalExecutionSettlement {
    Inactive,
    Running,
    Settling(watch::Receiver<()>),
}

#[derive(Debug, PartialEq, Eq)]
struct PreparingTurn {
    client_user_message_id: Option<String>,
    owner_request: Option<Value>,
    quota_recheck: Option<Arc<quota_recovery::QuotaRecheckCancellation>>,
    reservation_owner: Option<ReservationOwner>,
    issue_grant_owner: Option<ReservationOwner>,
    cancellation_requested: bool,
}

#[derive(Clone)]
struct ActiveRequestUserInput {
    execution_id: u64,
    sender: mpsc::Sender<Value>,
}

#[derive(Clone)]
struct ActiveCodexTurn {
    execution_id: u64,
    thread_id: String,
    turn_id: String,
}

struct CountedCodexTurn {
    turn: ActiveCodexTurn,
    count: Arc<AtomicUsize>,
}

impl CountedCodexTurn {
    fn new(turn: ActiveCodexTurn, count: Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self { turn, count }
    }
}

impl Drop for CountedCodexTurn {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone)]
struct ActiveCodexTranscriptItems {
    thread_id: String,
    turn_id: String,
    private_discussion: bool,
    items: BTreeMap<usize, Value>,
    item_positions: BTreeMap<String, usize>,
    unfinished_response_id: Option<String>,
    // Keep settled request IDs until the turn ends so replay cannot reopen them.
    user_input_requests: HashMap<String, bool>,
    guidance_references: HashMap<String, Value>,
    running_commands: Arc<background_terminals::RunningCommands>,
}

#[derive(Clone)]
struct CachedCodexTranscriptNavigation {
    cached_at: Instant,
    navigation: CodexTranscriptNavigation,
}

struct RuntimeThreadEventRoute {
    delivery_gate: Option<Arc<collection::TaskSendGate>>,
    chat_delivery: Option<crate::plugin_account_auth::broker::chat::Delivery>,
    approvals: crate::agents::CodexApprovalPolicy,
    goal_model_route: Option<crate::agents::ModelActionRegistration>,
    goal_route_revision: u64,
    local_task_id: String,
    request: ExecutionRequest,
    event_mapper: Arc<Mutex<CodexNotificationEventMapper>>,
    active: bool,
    nested: bool,
    generation: u64,
    stand_in_final_turn: Option<String>,
    stand_in_child_events: BTreeMap<(u64, String), stand_in_subagents::ChildEvent>,
}

#[derive(Default)]
struct RuntimeThreadEventRouting {
    routes: HashMap<String, RuntimeThreadEventRoute>,
    handoff_deliveries: BTreeMap<String, notifications::HandoffDeliveries>,
    children_by_generation: HashMap<u64, BTreeMap<String, u64>>,
    pending_notifications: VecDeque<PendingCodexNotification>,
    replaying_route_generations: HashMap<String, u64>,
    next_route_generation: u64,
}

struct PendingCodexNotification {
    thread_id: String,
    message: CodexNotification,
}

struct PendingCodexNotificationReplay {
    route_generations: HashMap<String, u64>,
    notifications: Vec<PendingCodexNotification>,
}

struct ScheduledTurnGuard {
    handler: RuntimeWorkRpcHandler,
    local_task_id: String,
    execution_id: u64,
    reservation_owner: Option<ReservationOwner>,
    disposition: Mutex<TurnDisposition>,
}

struct TurnDisposition {
    transferred: bool,
    command_id: Option<String>,
    outcome: Option<command_journal::CommandState>,
    terminal: Option<(
        Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>,
        crate::emitter::EventEnvelope,
    )>,
}

type ShellLaunch<'a> = Box<
    dyn FnOnce(
            u64,
            oneshot::Receiver<()>,
            Arc<ScheduledTurnGuard>,
        ) -> Pin<Box<dyn Future<Output = ()> + Send>>
        + 'a,
>;

/// Authenticated Shell resources prepared synchronously while admission still owns the session.
struct PreparedShell<'a> {
    provider_turn_id: Option<String>,
    session: String,
    journal_session: String,
    command: Option<String>,
    reservation_owner: Option<ReservationOwner>,
    platform: Option<Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>>,
    run: ShellLaunch<'a>,
}

impl<'a> PreparedShell<'a> {
    fn new<F: Future<Output = ()> + Send + 'static>(
        session: String,
        journal_session: String,
        command: Option<String>,
        reservation_owner: Option<ReservationOwner>,
        platform: Option<Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>>,
        prepare: impl FnOnce(u64, oneshot::Receiver<()>, Arc<ScheduledTurnGuard>) -> F + 'a,
    ) -> Self {
        Self {
            provider_turn_id: None,
            session,
            journal_session,
            command,
            reservation_owner,
            platform,
            run: Box::new(move |generation, rx, guard| Box::pin(prepare(generation, rx, guard))),
        }
    }
}

struct StoppedTurnGuard {
    sender: Option<oneshot::Sender<()>>,
}

impl StoppedTurnGuard {
    fn new(sender: oneshot::Sender<()>) -> Self {
        Self {
            sender: Some(sender),
        }
    }
}

impl Drop for StoppedTurnGuard {
    fn drop(&mut self) {
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(());
        }
    }
}

impl ScheduledTurnGuard {
    fn new(
        handler: RuntimeWorkRpcHandler,
        local_task_id: String,
        execution_id: u64,
        command_id: Option<String>,
        reservation_owner: Option<ReservationOwner>,
    ) -> Self {
        Self {
            handler,
            local_task_id,
            execution_id,
            reservation_owner,
            disposition: Mutex::new(TurnDisposition {
                transferred: false,
                command_id,
                outcome: None,
                terminal: None,
            }),
        }
    }
    fn settle(&self, state: command_journal::CommandState) {
        self.disposition
            .lock()
            .expect("turn disposition poisoned")
            .outcome = Some(state);
    }
    fn deliver_after_release(
        &self,
        job: Arc<dyn wegent_execution_contracts::ipc::PlatformTurn>,
        event: crate::emitter::EventEnvelope,
    ) {
        self.disposition
            .lock()
            .expect("turn disposition poisoned")
            .terminal = Some((job, event));
    }

    fn transfer(&self) {
        self.disposition
            .lock()
            .expect("turn disposition poisoned")
            .transferred = true;
    }
    fn detach_command(&self) {
        self.disposition
            .lock()
            .expect("turn disposition poisoned")
            .command_id = None;
    }
}

impl Drop for ScheduledTurnGuard {
    fn drop(&mut self) {
        let disposition = self
            .disposition
            .get_mut()
            .expect("turn disposition poisoned");
        if disposition.transferred {
            return;
        }
        let handler = self.handler.clone();
        let local_task_id = self.local_task_id.clone();
        let execution_id = self.execution_id;
        let reservation_owner = self.reservation_owner;
        let command_id = disposition.command_id.take();
        let command_outcome = disposition.outcome.take();
        let terminal = disposition.terminal.take();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                handler
                    .finish_command_execution(
                        &local_task_id,
                        execution_id,
                        command_id.as_deref(),
                        command_outcome,
                        reservation_owner,
                    )
                    .await;
                if let Some(id) = command_id {
                    if let Some((job, event)) = terminal {
                        if let Err(error) = handler
                            .deliver_saved_terminal(
                                &(local_task_id.clone(), id.clone()),
                                job.as_ref(),
                                event,
                            )
                            .await
                        {
                            log_executor_event(
                                "platform terminal delivery unconfirmed",
                                &[("error", error.message)],
                            );
                        }
                    }
                    handler.close_delivery(&local_task_id, &id, execution_id);
                }
            });
        }
    }
}

struct SideSourceThread {
    thread_id: String,
    thread_path: Option<String>,
    workspace_path: String,
}

impl RuntimeThreadEventRoute {
    fn new(
        local_task_id: String,
        (request, approvals): (ExecutionRequest, crate::agents::CodexApprovalPolicy),
        active: bool,
        generation: u64,
    ) -> Self {
        Self {
            delivery_gate: None,
            chat_delivery: None,
            approvals,
            goal_model_route: None,
            goal_route_revision: 0,
            local_task_id,
            request,
            event_mapper: Arc::new(Mutex::new(CodexNotificationEventMapper::default())),
            active,
            nested: false,
            generation,
            stand_in_final_turn: None,
            stand_in_child_events: BTreeMap::new(),
        }
    }
}

struct RuntimeWorkResources {
    device_id: String,
    codex_app_server: CodexAppServerClient,
    runtime_settings: RuntimeSettings,
    store: RuntimeWorkStore,
    worktrees: WorktreeManager,
    turn_queue_path: PathBuf,
    automation_store: AutomationStore,
    task_store_path: PathBuf,
    hook_service: HookService,
}

impl RuntimeWorkResources {
    fn from_env(device_id: impl Into<String>, codex_binary: impl Into<String>) -> Self {
        let device_id = normalize_device_id(device_id.into());
        Self {
            codex_app_server: CodexAppServerClient::new(codex_binary),
            runtime_settings: system::read_runtime_settings(),
            store: RuntimeWorkStore::from_env(),
            worktrees: WorktreeManager::from_env(&device_id),
            device_id,
            turn_queue_path: turns::runtime_turn_queue_path(),
            automation_store: AutomationStore::new(
                super::store::runtime_work_dir().join("automations.json"),
            ),
            task_store_path: LocalTaskStore::default_path(),
            hook_service: HookService::new(
                crate::hooks::registry::HookRegistryStore::from_env(),
                crate::agents::wework_codex_home(),
            ),
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub fn new(device_id: impl Into<String>, codex_binary: impl Into<String>) -> Self {
        Self::from_resources(
            RuntimeWorkResources::from_env(device_id, codex_binary),
            None,
            Arc::new(Mutex::new(None)),
            None,
        )
    }

    fn from_resources(
        resources: RuntimeWorkResources,
        event_tx: Option<broadcast::Sender<Value>>,
        backend_connection: Arc<Mutex<Option<ConnectionConfig>>>,
        backend_device_route: Option<Arc<Mutex<Option<String>>>>,
    ) -> Self {
        let RuntimeWorkResources {
            device_id,
            codex_app_server,
            runtime_settings,
            store,
            worktrees,
            turn_queue_path,
            automation_store,
            task_store_path,
            hook_service,
        } = resources;
        let (archived_delete_tx, archived_delete_rx) = mpsc::unbounded_channel();
        let persisted_turns = turns::read_runtime_turn_state(&turn_queue_path);
        let turn_queue_read = persisted_turns.is_ok();
        let mut persisted_turns = persisted_turns.unwrap_or_else(|error| {
            log_executor_event("runtime turn queue restore failed", &[("error", error)]);
            turns::RuntimeTurnQueueState::default()
        });
        for turn in &persisted_turns.queued_turns {
            if turn.request.extra.contains_key(quota_recovery::MARKER) {
                log_executor_event(
                    "quota recovery wait loaded",
                    &[("task_id", turn.local_task_id.clone())],
                );
            }
        }
        quota_recovery::restore_dispatches(&mut persisted_turns);
        for command in persisted_turns.commands.values_mut() {
            // The platform engine keeps suspended interactions in process memory.
            // After restart an awaiting receipt cannot prove that its turn is live.
            let lost_platform_interaction = command.turn.platform_command.is_some()
                && command.state == command_journal::CommandState::AwaitingUser;
            if command.is_owner_abandoned()
                || lost_platform_interaction
                || matches!(
                    command.state,
                    command_journal::CommandState::Dispatching
                        | command_journal::CommandState::Started
                )
            {
                command.state = command_journal::CommandState::RecoveryRequired;
            }
        }
        // The shared task index also records Goal changes made by a rolled-back executor.
        // Clearing recovery ownership also updates this index before the queue deletion.
        // A restart during a failed delete must not resurrect the old recovery request.
        let goal_recovery = |task: &str| {
            store.read_loaded_task(task, |link| {
                (
                    link.has_goal_recovery(),
                    is_claude_runtime(&link.runtime)
                        && link.goal_execution_status.as_deref() == Some("needsAttention"),
                )
            })
        };
        // Older executors could replace a queued Claude /goal with an ordinary follow-up
        // in the recovery journal. Only a single matching queued command can reclaim it.
        let mut displaced_goals = HashMap::new();
        persisted_turns.queued_turns.retain(|turn| {
            let retained = turn.request.extra.get(RESUME_GOAL_ONLY_MARKER)
                != Some(&Value::Bool(true))
                || !matches!(goal_recovery(&turn.local_task_id), Some((false, _)));
            if !retained && turn.request.extra.contains_key(quota_recovery::MARKER) {
                log_executor_event(
                    "quota recovery wait dropped on startup",
                    &[("task_id", turn.local_task_id.clone())],
                );
            }
            if retained
                && claude_turns::displaced_goal(&store, &persisted_turns.active_goal_turns, turn)
            {
                displaced_goals
                    .entry(turn.local_task_id.clone())
                    .and_modify(|candidate| *candidate = None)
                    .or_insert_with(|| Some(turn.clone()));
            }
            retained
        });
        persisted_turns.active_goal_turns.retain(|task, turn| {
            let recovery = goal_recovery(task);
            if matches!(recovery, Some((false, _))) {
                return false;
            }
            if let Some(candidate) = displaced_goals.remove(task) {
                match candidate {
                    Some(command) => *turn = command,
                    None => {
                        turn.request
                            .extra
                            .insert(GOAL_NEEDS_ATTENTION_MARKER.into(), json!(true));
                    }
                }
            }
            // A Claude failure commits with the reply before its separate
            // recovery journal can be updated. Never replay that failed input.
            if matches!(recovery, Some((_, true)))
                && is_claude_runtime(&turn.runtime)
                && claude_turns::is_claude_goal_invocation(&turn.request)
            {
                turn.request
                    .extra
                    .insert(GOAL_NEEDS_ATTENTION_MARKER.into(), json!(true));
            }
            let Some(id) = turn.request.extra.get_str("runtime_command_id") else {
                return true;
            };
            let Some(command) = persisted_turns
                .commands
                .get(&command_journal::key(task, id))
            else {
                return false;
            };
            if command.is_owner_abandoned()
                || matches!(
                    command.state,
                    command_journal::CommandState::Cancelled
                        | command_journal::CommandState::Failed
                )
            {
                return false;
            }
            let known_native = command.native.is_some()
                || store
                    .read_task(task, |link| {
                        link.runtime_handle["turnIdsBySubtask"][&turn.request.subtask_id]
                            .is_string()
                    })
                    .unwrap_or(false);
            command.state != command_journal::CommandState::RecoveryRequired || known_native
        });
        let legacy_owner_replays =
            command_journal::restore_interrupted_turns(&store, &mut persisted_turns, &device_id);
        let active_goal_turns = persisted_turns.active_goal_turns.clone();
        let mut command_journal = persisted_turns.commands;
        for turn in persisted_turns.active_goal_turns.values_mut() {
            turn.initial_thread_goal = None;
            turn.request.prompt = Value::String(String::new());
            turns::clear_previous_input(&mut turn.request);
            turn.request
                .extra
                .insert(RESUME_GOAL_ONLY_MARKER.to_owned(), Value::Bool(true));
        }
        let mut queued_turns = persisted_turns.queued_turns;
        let mut restored_inputs = queued_turns
            .iter()
            .map(|turn| (turn.local_task_id.clone(), turn.request.subtask_id.clone()))
            .collect::<HashSet<_>>();
        queued_turns.extend(
            persisted_turns
                .active_goal_turns
                .into_values()
                .filter(|turn| {
                    restored_inputs
                        .insert((turn.local_task_id.clone(), turn.request.subtask_id.clone()))
                })
                .filter(|turn| {
                    turn.request
                        .extra
                        .get(GOAL_NEEDS_ATTENTION_MARKER)
                        .and_then(Value::as_bool)
                        != Some(true)
                }),
        );
        // Every persisted first launch belongs to another boot. Its owner
        // either still runs it or needs explicit recovery, never queue replay.
        queued_turns.retain(|turn| {
            turn.request.extra.get(handoff::HANDOFF_FIRST_TURN_EXTRA) != Some(&Value::Bool(true))
        });
        for turn in &mut queued_turns {
            turn.bind_task_kind(&store);
            turn.request
                .extra
                .insert(RESTORED_TURN_MARKER.to_owned(), Value::Bool(true));
        }
        let restored_turn_count = queued_turns.len();
        let restore_startup_concurrency =
            restore_startup_concurrency(runtime_settings.total_limit());
        if restored_turn_count > 0 {
            log_executor_event(
                "runtime persisted turn startup ramp configured",
                &[
                    ("restored_turn_count", restored_turn_count.to_string()),
                    (
                        "restore_startup_concurrency",
                        restore_startup_concurrency.to_string(),
                    ),
                ],
            );
        }
        let removed_worktree_turn_count = turns::remove_worktree_turns_after_restart(
            &worktrees,
            &mut queued_turns,
            &mut command_journal,
        );
        if removed_worktree_turn_count > 0 {
            log_executor_event(
                "persisted worktree turns removed after executor restart",
                &[("count", removed_worktree_turn_count.to_string())],
            );
        }
        let queued_goals: HashSet<_> = queued_turns
            .iter()
            .filter(|turn| {
                turn.request.extra.get(RESUME_GOAL_ONLY_MARKER) == Some(&Value::Bool(true))
            })
            .map(|turn| turn.local_task_id.as_str())
            .collect();
        store.restore_goal_execution_statuses(|task| match active_goal_turns.get(task) {
            Some(turn)
                if turn.request.extra.get(GOAL_NEEDS_ATTENTION_MARKER)
                    == Some(&Value::Bool(true)) =>
            {
                Some("needsAttention")
            }
            Some(_) => Some("recovering"),
            None if queued_goals.contains(task) => Some("recovering"),
            None => None,
        });
        if turn_queue_read {
            automation_rpc::reconcile_interrupted_runs(
                &automation_store,
                &queued_turns,
                &active_goal_turns,
            );
        }
        let verified_connection_owner = runtime_owner::ConnectionOwnerCache::default();
        let handler = Self {
            #[cfg(test)]
            transcript_test_workers: None,
            device_id,
            connectors: ConnectorRuntime::new(codex_app_server.clone()),
            codex_app_server,
            claude_process_engine: AgentProcessEngine::new(AgentCommandPlanner::from_env()),
            claude_usage: Arc::default(),
            codex_runtime_proxy_config: Arc::new(AsyncMutex::new(
                CodexRuntimeProxyConfig::default(),
            )),
            startup_recovery_deferred: Arc::new(AtomicBool::new(false)),
            native_child_recovery_started: Arc::new(AtomicBool::new(false)),
            native_child_result_ready: Arc::new(tokio::sync::Notify::new()),
            bundled_plugin_marketplace_reconciliation: Arc::new(AsyncMutex::new(())),
            event_tx,
            next_execution_id: Arc::new(AtomicU64::new(1)),
            task_send_gates: collection::TaskSendGates::default(),
            diff_pages: Default::default(),
            worktree_lifecycle_gates: Arc::new(Mutex::new(HashMap::new())),
            goal_status_revisions: Arc::new(Mutex::new(HashMap::new())),
            cancelled_pending_sends: Arc::new(Mutex::new(HashMap::new())),
            archiving_tasks: Arc::default(),
            stand_in_lifecycle_gate: Arc::new(Mutex::new(())),
            assistant_execution_placements: Arc::default(),
            remote_role_result_hints: Arc::default(),
            dispatch_waits: Arc::default(),
            local_role_dispatch_wakeup: Arc::default(),
            remote_role_result_wakeup: Arc::default(),
            device_role_relay: Arc::default(),
            turn_scheduler: Arc::new(Mutex::new({
                let mut scheduler = RuntimeTurnScheduler::new(runtime_settings, queued_turns);
                scheduler.bind_backend_connection(backend_connection.clone());
                scheduler.bind_connection_owner_cache(verified_connection_owner.clone());
                scheduler.bind_backend_device_route(backend_device_route.clone());
                scheduler
            })),
            active_goal_turns: Arc::new(Mutex::new(active_goal_turns)),
            connection_goal_reconciliations: Arc::new(Mutex::new(HashMap::new())),
            connection_observation_activations: Arc::new(tokio::sync::RwLock::new(())),
            command_journal: Arc::new(Mutex::new(command_journal)),
            legacy_owner_replays: Arc::new(Mutex::new(legacy_owner_replays)),
            restore_startup_semaphore: Arc::new(Semaphore::new(restore_startup_concurrency)),
            restore_issue_materialization_semaphore: Arc::new(Semaphore::new(
                restore_startup_concurrency,
            )),
            turn_queue_operation: Arc::new(AsyncMutex::new(())),
            message_sequence_tasks: Arc::default(),
            message_sequence_restore_started: Arc::default(),
            message_sequence_restored: Arc::default(),
            turn_queue_path: Arc::new(turn_queue_path),
            history_maintenance_wakeup: Arc::default(),
            history_measurement_slots: Arc::new(Semaphore::new(4)),
            quota_wake: Arc::new(tokio::sync::Notify::new()),
            retrying_queue_records: Arc::default(),
            queue_restore_failed: !turn_queue_read,
            queue_isolation: Arc::new(persisted_turns.isolation),
            queue_reconciled: Arc::default(),
            quota_waker_started: Arc::new(AtomicBool::new(false)),
            preparing_turns: Arc::new(Mutex::new(HashMap::new())),
            active_local_executions: Arc::new(Mutex::new(HashMap::new())),
            active_codex_turn_count: Arc::new(AtomicUsize::new(0)),
            live_acp_sessions: Arc::default(),
            active_text_generations: Arc::new(Mutex::new(HashMap::new())),
            pending_reply_predictions: Arc::new(Mutex::new(
                reply_prediction_learning::PendingReplyPredictions::default(),
            )),
            pending_reply_prediction_count: Arc::new(AtomicUsize::new(0)),
            reply_prediction_learning_cache: Arc::new(Mutex::new(
                reply_prediction_learning::ReplyPredictionLearningCache::default(),
            )),
            training_preflights: Default::default(),
            active_codex_transcript_items: Arc::new(Mutex::new(HashMap::new())),
            codex_transcript_navigation_cache: Arc::new(Mutex::new(HashMap::new())),
            active_request_user_inputs: Arc::new(Mutex::new(HashMap::new())),
            supervisor_model_configs: Arc::new(Mutex::new(HashMap::new())),
            runtime_model_configs: Arc::new(Mutex::new(HashMap::new())),
            creation_model_profiles: Arc::default(),
            submitted_model_bindings: Arc::new(Mutex::new(HashMap::new())),
            local_runner_models: Arc::new(Mutex::new(runner_catalog::LocalRunnerModels::default())),
            active_collaboration_rounds: Arc::new(Mutex::new(HashSet::new())),
            collaboration_device_registered: Arc::default(),
            thread_event_routing: Arc::new(Mutex::new(RuntimeThreadEventRouting::default())),
            codex_notification_delivery: Arc::new(Mutex::new(())),
            notification_router: Arc::new(Mutex::new(None)),
            local_issue_scheduler_started: Arc::new(AtomicBool::new(false)),
            local_binding_reconciliation_gate: Arc::new(AsyncMutex::new(())),
            archived_delete_tx,
            automation_store,
            task_store_path: Arc::new(task_store_path),
            task_list_encoder: Arc::default(),
            issue_store_pool: Arc::default(),
            store,
            worktrees,
            worktree_reconciliation_state: Arc::new(AsyncMutex::new(
                StartupReconciliationState::default(),
            )),
            worktree_cleanup_wake: Arc::new(Mutex::new(watch::channel(()).0)),
            opened_workspace_roots: Arc::new(Mutex::new(HashSet::new())),
            hook_service,
            backend_connection,
            verified_connection_owner,
            connection_owner_initialization: Arc::new(AsyncMutex::new(())),
            project_programs: Default::default(),
            project_binding_discovery: Arc::default(),
            connection_owner_verification: Arc::default(),
            remote_comment_scope_cache: Arc::new(Mutex::new(None)),
            portable_scope: Arc::new(Mutex::new(None)),
            stand_in_intake_workers: Arc::new(Mutex::new(Default::default())),
            backend_device_route,
            cloud_connection_observations: Arc::new(AtomicBool::new(false)),
            connection_dispatcher_started: Arc::new(AtomicBool::new(false)),
            connection_event_store_preparation_pending: Arc::new(AtomicBool::new(false)),
            connection_event_recovery_deferred: Arc::new(AtomicBool::new(false)),
            ci_turn_released: broadcast::channel(64).0,
            connection_subscribers: Arc::new(Mutex::new(Default::default())),
            timer_schedule_changed: Arc::new(tokio::sync::Notify::new()),
            connection_observation_wakeup: Arc::new(tokio::sync::Notify::new()),
            boot_id: Arc::new(uuid::Uuid::new_v4().to_string()),
            handoff_owner: Arc::default(),
            handoff_recovery_started: Arc::default(),
            supervisor_cancels: Arc::new(Mutex::new(HashMap::new())),
            supervisor_completions: Arc::default(),
            supervisor_eval_seq: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            supervisor_preparation: Arc::new(tokio::sync::Semaphore::new(
                crate::runtime_work::supervisor_review::MAX_CLI_SUPERVISOR_CONCURRENCY,
            )),
            supervisor_cli_semaphore: Arc::new(tokio::sync::Semaphore::new(
                crate::runtime_work::supervisor_review::MAX_CLI_SUPERVISOR_CONCURRENCY,
            )),
        };
        let queued = handler
            .turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .queued_turns
            .clone();
        handler.project_quota_waits(&queued);
        handler.schedule_connection_event_indexes();
        handler.reconcile_command_recovery();
        handler.spawn_handoff_recovery_once();
        handler.spawn_archived_delete_worker(archived_delete_rx);
        crate::workbench_control::register(&handler.device_id, Arc::new(handler.clone()));
        handler
    }

    pub fn with_event_sender(
        device_id: impl Into<String>,
        codex_binary: impl Into<String>,
        event_tx: broadcast::Sender<Value>,
    ) -> Self {
        Self::with_event_sender_and_backend_connection(
            device_id,
            codex_binary,
            event_tx,
            None,
            None,
        )
    }

    pub fn with_event_sender_and_backend_connection(
        device_id: impl Into<String>,
        codex_binary: impl Into<String>,
        event_tx: broadcast::Sender<Value>,
        backend_connection: Option<Arc<Mutex<Option<ConnectionConfig>>>>,
        backend_device_route: Option<Arc<Mutex<Option<String>>>>,
    ) -> Self {
        let handler = Self::with_event_sender_deferred_startup_recovery(
            device_id,
            codex_binary,
            event_tx,
            backend_connection,
            backend_device_route,
        );
        handler
            .startup_recovery_deferred
            .store(false, Ordering::Release);
        handler.spawn_startup_worktree_reconciliation();
        handler
    }

    pub fn with_connection_observation_device_type(self, device_type: &str) -> Self {
        self.cloud_connection_observations
            .store(matches!(device_type, "remote" | "cloud"), Ordering::Release);
        self
    }

    pub fn with_event_sender_deferred_startup_recovery(
        device_id: impl Into<String>,
        codex_binary: impl Into<String>,
        event_tx: broadcast::Sender<Value>,
        backend_connection: Option<Arc<Mutex<Option<ConnectionConfig>>>>,
        backend_device_route: Option<Arc<Mutex<Option<String>>>>,
    ) -> Self {
        super::connection_host::ensure_channel_resolver_registered();
        let has_backend = backend_connection.is_some();
        let handler = Self::from_resources(
            RuntimeWorkResources::from_env(device_id, codex_binary),
            Some(event_tx),
            backend_connection.unwrap_or_else(|| Arc::new(Mutex::new(None))),
            backend_device_route,
        );
        if let Some(sender) = handler.event_tx.clone() {
            crate::task_runtime::mcp_http::register_runtime_event_sender(sender.clone());
            handler.hook_service.set_event_sender(sender);
        }
        handler
            .startup_recovery_deferred
            .store(true, Ordering::Release);
        handler.start_automation_scheduler();
        handler.start_history_maintenance();
        handler.start_connection_dispatcher();
        if has_backend {
            handler.register_backend_dispatchers();
            handler.start_supervisor_scheduler();
        }
        handler.start_task_store_services(has_backend);
        handler
    }

    #[cfg(test)]
    pub fn with_backend_device_route(mut self, route: Arc<Mutex<Option<String>>>) -> Self {
        self.turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .bind_backend_device_route(Some(route.clone()));
        self.backend_device_route = Some(route);
        self
    }

    #[cfg(test)]
    pub fn with_backend_connection(
        mut self,
        backend_connection: Arc<Mutex<Option<ConnectionConfig>>>,
    ) -> Self {
        self.turn_scheduler
            .lock()
            .expect("turn scheduler poisoned")
            .bind_backend_connection(backend_connection.clone());
        self.backend_connection = backend_connection;
        self.register_backend_dispatchers();
        self.start_backend_schedulers();
        self.start_supervisor_scheduler();
        self
    }

    fn register_backend_dispatchers(&self) {
        crate::workbench_control::register(&self.device_id, Arc::new(self.clone()));
        self.register_cloud_collaboration_dispatcher();
        self.register_stand_in_task_dispatcher();
    }

    fn start_task_store_services(&self, has_backend: bool) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let handler = self.clone();
        runtime.spawn(async move {
            // Cold schema setup and its filesystem locks must leave an I/O worker
            // free to accept local IPC during plugin recovery.
            loop {
                let path = handler.task_store_path.clone();
                let result = tokio::task::spawn_blocking(move || {
                    LocalTaskStore::open(path.as_ref()).map(|_| ())
                })
                .await;
                match result {
                    Ok(Ok(())) => break,
                    Ok(Err(error)) => log_executor_event(
                        "task store services startup deferred",
                        &[("error", error.to_string())],
                    ),
                    Err(error) => log_executor_event(
                        "task store services startup interrupted",
                        &[("error", error.to_string())],
                    ),
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            handler.start_local_issue_scheduler();
            if has_backend {
                handler.start_backend_schedulers();
            }
        });
    }

    fn start_backend_schedulers(&self) {
        self.start_local_stand_in_scheduler();
        self.resume_cloud_collaboration_rounds();
        self.flush_issue_publications();
    }

    /// Fill the request's backend connection fields from the executor's
    /// current configuration when the run payload did not provide them.
    /// Runtime tasks created through the App IPC (queue dispatches, project
    /// chat runs) do not carry credentials; `wework_space` relies on them to
    /// read cloud project data. This mirrors `normalize_local_task_request`
    /// used by the `task:execute` channel so both paths behave identically
    /// regardless of when the executor process was spawned.
    pub(super) fn backend_connection_snapshot(
        &self,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        self.backend_connection
            .lock()
            .map(|guard| guard.clone())
            .map_err(|_| {
                AppIpcError::new(
                    "backend_connection_unavailable",
                    "Backend connection state is unavailable",
                )
            })
    }

    fn apply_backend_connection(&self, request: &mut ExecutionRequest) {
        let connection = self.backend_connection_for_launch(request);
        Self::apply_backend_connection_with_snapshot(request, connection, false);
    }

    fn backend_connection_for_launch(
        &self,
        request: &ExecutionRequest,
    ) -> Option<ConnectionConfig> {
        if request.is_local_project() {
            return None;
        }
        match self.backend_connection_snapshot() {
            Ok(connection) => connection,
            Err(error) => {
                log_executor_event(
                    "backend connection snapshot failed",
                    &[("error", error.message)],
                );
                None
            }
        }
    }

    // None is an offline snapshot, never a request to look up a later account.
    fn apply_backend_connection_with_snapshot(
        request: &mut ExecutionRequest,
        connection: Option<ConnectionConfig>,
        replace_unscoped_credentials: bool,
    ) {
        if request.is_local_project() {
            request.clear_backend_credentials();
            return;
        }
        let project_credentials = Self::preserves_saved_grant_credentials(request);
        let replace_connection_credentials =
            replace_unscoped_credentials && connection.is_some() && !project_credentials;
        // A saved assistant execution profile keeps its model route without its bearer.
        if let Some(connection) = connection.as_ref() {
            runner_cloud_models::restore_stand_in_gateway_credential(request, connection);
        }
        let gateway_backend = connection
            .as_ref()
            .map(|connection| connection.backend_url.as_str())
            .filter(|url| !url.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| crate::agents::request_backend_url(request))
            .unwrap_or_default();
        crate::agents::bind_backend_model_gateway(request, &gateway_backend);
        let Some(connection) = connection else {
            return;
        };
        if connection.backend_url.trim().is_empty() || connection.auth_token.trim().is_empty() {
            return;
        }
        if replace_connection_credentials
            || request
                .backend_url
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
        {
            request.backend_url = Some(connection.backend_url.clone());
        }
        // Keep callback and skill identities scoped to the dispatch.
        if project_credentials && !request.project_group_execution() {
            return;
        }
        if replace_connection_credentials {
            request.auth_token = Some(connection.auth_token);
            request.runtime_auth_token = (!connection.runtime_auth_token.trim().is_empty())
                .then_some(connection.runtime_auth_token);
            request.skill_identity_token = None;
            return;
        }
        bind_runtime_token(
            request,
            connection.authenticated_user_id,
            &connection.runtime_auth_token,
        );
        if !project_credentials
            && request
                .auth_token
                .as_deref()
                .is_none_or(|v| v.trim().is_empty())
        {
            request.auth_token = Some(connection.auth_token);
        }
    }

    fn uses_scoped_project_credentials(request: &ExecutionRequest) -> bool {
        request.project_group_execution()
            || request
                .extra
                .get("origin")
                .is_some_and(|origin| origin.get("project_coordination").is_some())
    }

    fn retain_runtime_model_config(&self, local_task_id: &str, model_config: &Value) {
        let mut configs = self
            .runtime_model_configs
            .lock()
            .expect("runtime model config map lock should not be poisoned");
        if model_config
            .as_object()
            .is_some_and(|value| !value.is_empty())
        {
            configs.insert(local_task_id.to_owned(), model_config.clone());
        } else {
            configs.remove(local_task_id);
        }
    }

    fn runtime_model_config(&self, local_task_id: &str) -> Option<Value> {
        self.runtime_model_configs
            .lock()
            .expect("runtime model config map lock should not be poisoned")
            .get(local_task_id)
            .cloned()
    }

    fn forget_runtime_model_config(&self, local_task_id: &str) {
        self.forget_submitted_interfaces(local_task_id);
        self.runtime_model_configs
            .lock()
            .expect("runtime model config map lock should not be poisoned")
            .remove(local_task_id);
    }

    fn dispatch<'a>(
        &'a self,
        method: &'a str,
        payload: Value,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, AppIpcError>> {
        self.dispatch_with_personal_control(method, payload, RpcControl::Unscoped, None)
    }

    fn dispatch_with_personal_control<'a>(
        &'a self,
        method: &'a str,
        payload: Value,
        control: RpcControl,
        submitted_send: Option<submitted_model::SubmittedInterfaceSource<'a>>,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, AppIpcError>> {
        dispatch::boxed_rpc(move || self.dispatch_inner(method, payload, control, submitted_send))
    }

    async fn dispatch_inner(
        &self,
        method: &str,
        payload: Value,
        control: RpcControl,
        submitted_send: Option<submitted_model::SubmittedInterfaceSource<'_>>,
    ) -> Result<Value, AppIpcError> {
        if method.starts_with("runtime.codex.plugin.")
            || method.starts_with("runtime.codex.marketplace.")
            || method.starts_with("runtime.connections.dependencies.")
            || method.starts_with("runtime.local_connector_auth.")
            || matches!(
                method,
                "runtime.codex.app_server.request"
                    | "runtime.composer.catalog.read"
                    | "runtime.connections.catalog"
                    | "runtime.connections.readiness"
                    | "runtime.connections.resources"
                    | "runtime.connections.email.accounts"
                    | "runtime.connections.mcp"
                    | "runtime.connections.cli"
            )
        {
            drop(crate::services::capability_activation::begin_execution().await);
        }
        let configure_before_startup_recovery = method == "runtime.codex.runtime_config.update";
        let startup_recovery_deferred = self.startup_recovery_deferred.load(Ordering::Acquire);
        if !startup_recovery_deferred
            && !configure_before_startup_recovery
            && should_resume_persisted_turns_before_rpc(method)
        {
            dispatch::boxed_rpc(|| self.reconcile_and_resume_persisted_turns()).await;
        }
        let stand_in_operation = self.stand_in_operation(method, &payload);
        let receipt = self.conversation_receipt(method, &payload);
        let result = match (method, control) {
            ("runtime.stand_in.conversation", RpcControl::PrivateAssistant(token)) => {
                dispatch::boxed_rpc(move || async move {
                    self.stand_in_conversation_with_activity(payload, None, Some(token))
                        .await
                })
            }
            ("runtime.tasks.create", RpcControl::Desktop) => dispatch::boxed_rpc(|| {
                self.create_task_with_initial_permissions(
                    payload,
                    tasks::TaskStartInput::DesktopCreate,
                    None,
                    None,
                )
            }),
            ("runtime.tasks.create", RpcControl::Personal(scope)) => {
                dispatch::boxed_rpc(|| self.create_personal_control_task(payload, scope))
            }
            ("runtime.tasks.create_from_intent", RpcControl::Personal(scope)) => {
                dispatch::boxed_rpc(|| async {
                    let compiled = self.compile_creation_intent(payload).await?;
                    self.create_personal_control_task(compiled, scope).await
                })
            }
            ("runtime.tasks.send", RpcControl::Personal(scope)) => {
                let owner = scope.map(tasks::OwnerMessage::AuthenticatedControl);
                dispatch::boxed_rpc(|| self.send_owner_message(payload, owner, submitted_send))
            }
            ("runtime.tasks.send", route)
                if matches!(route, RpcControl::Desktop) || submitted_send.is_some() =>
            {
                let owner = tasks::OwnerMessage::Direct {
                    desktop: matches!(route, RpcControl::Desktop),
                };
                dispatch::boxed_rpc(|| {
                    self.send_owner_message(payload, Some(owner), submitted_send)
                })
            }
            ("runtime.tasks.interrupt_and_send", RpcControl::Desktop) => {
                dispatch::boxed_rpc(|| {
                    self.interrupt_and_send_from(
                        payload,
                        tasks::OwnerMessage::Interrupt { desktop: true },
                    )
                })
            }
            ("runtime.tasks.rollback", route) => dispatch::boxed_rpc(|| {
                self.rollback_task(payload, matches!(route, RpcControl::Desktop))
            }),
            _ => self.dispatch_method(method, payload),
        }
        .await;
        if let Some((user, channel, identity)) = receipt {
            if result.as_ref().is_ok_and(|v| {
                v["accepted"] != false && v["success"] != false && v["pending"] != true
            }) {
                self.record_message(
                    user,
                    crate::task_runtime::stand_in_telemetry::MessageDirection::Received,
                    channel,
                    identity,
                );
            }
        }
        if let Some((user, operation, properties)) = stand_in_operation {
            // Successful configuration diffs are recorded in the settings transaction.
            if operation != "configuration" || result.is_err() {
                let rejected = result
                    .as_ref()
                    .ok()
                    .filter(|value| value["success"] == false || value["accepted"] == false)
                    .map(|_| {
                        AppIpcError::new("stand_in_start_failed", "Operation was not accepted")
                    });
                self.record_stand_in_result(
                    user,
                    operation,
                    properties,
                    result.as_ref().err().or(rejected.as_ref()),
                );
            }
        }
        if configure_before_startup_recovery && result.is_ok() {
            let was_deferred = self.startup_recovery_deferred.swap(false, Ordering::AcqRel);
            let reconciled =
                dispatch::boxed_rpc(|| self.reconcile_and_resume_persisted_turns()).await;
            if was_deferred {
                if reconciled {
                    self.schedule_worktree_prune();
                } else {
                    self.spawn_startup_worktree_reconciliation();
                }
            }
        }
        result
    }
}

fn should_resume_persisted_turns_before_rpc(method: &str) -> bool {
    // Connection discovery and transport must never resume unrelated model work.
    if method.starts_with("runtime.connections.")
        || method.starts_with("runtime.stand_in.telemetry.")
        || method.starts_with("runtime.stand_in.onboarding.")
        || method == "runtime.stand_in.processing.status"
        || method == "runtime.stand_in.memory.rework_report"
        || method == "runtime.stand_in.share.definition"
        || method == "runtime.stand_in.binding"
        || method == "runtime.stand_in.personal.lifecycle"
    {
        return false;
    }
    // Task inventory remains readable while worktrees and queued turns recover.
    !matches!(
        method,
        "runtime.tasks.running_count"
            | "runtime.python.has_demand"
            | "runtime.stand_in.assignment_tasks"
            | "runtime.tasks.inspect_live_diagnostics"
            | "runtime.diagnostics.tail_logs"
            | "runtime.tasks.get"
            | "runtime.tasks.list"
            | "runtime.composer.catalog.read"
            | "runtime.composer.plugin_image.read"
            | "runtime.worktrees.capabilities"
            | "runtime.worktrees.preflight"
            | "runtime.codex.runtime_config.update"
    )
}

fn codex_app_server_restart_gate() -> &'static tokio::sync::RwLock<()> {
    static GATE: OnceLock<tokio::sync::RwLock<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::RwLock::new(()))
}

include!("handler/helpers.rs");

mod collaboration;
mod composer_catalog;
mod diagnostics_logs;
mod dispatch;
mod live_diagnostics;
mod plugin_catalog;
mod runtime_rpc;
pub(super) use runtime_rpc::REMOTE_PERSONAL_RUNTIME_IDENTITY;

use runtime_rpc::{
    log_runtime_collect_diagnostic, log_runtime_work_list_diagnostic,
    log_slow_runtime_collect_thread, log_slow_runtime_collect_thread_missing,
};

#[cfg(test)]
use runtime_rpc::is_allowed_plugin_app_server_method;

pub(crate) fn bind_runtime_token(request: &mut ExecutionRequest, owner: Option<i64>, token: &str) {
    if token.trim().is_empty()
        || request
            .runtime_auth_token
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty())
    {
        return;
    }
    if request.project_group_execution()
        && !owner.is_some_and(|id| id > 0 && runtime_owner::request_user_id(request) == Some(id))
    {
        return;
    }
    request.runtime_auth_token = Some(token.to_owned());
}

#[cfg(test)]
#[path = "handler/tests.rs"]
pub(super) mod tests;

#[cfg(test)]
#[path = "handler/private_discussion_tests.rs"]
mod private_discussion_tests;
