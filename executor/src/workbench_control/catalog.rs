use crate::local::app_ipc::AppIpcError;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub(super) mod assistant_calendar;
pub(super) mod assistants;

fn text() -> Value {
    json!({"type":"string","minLength":1})
}
fn boolean() -> Value {
    json!({"type":"boolean"})
}
fn integer(min: u64, max: u64) -> Value {
    json!({"type":"integer","minimum":min,"maximum":max})
}

fn schedule() -> Value {
    json!({"type":"object","description":"Examples: {type:interval,value:5,unit:minutes}, {type:cron,expression:0 9 * * *}, or {type:one_time,execute_at:RFC3339 timestamp}.","oneOf":[
        {"properties":{"type":{"const":"interval"},"value":{"type":"integer","minimum":1},"unit":{"enum":["minutes","hours","days"]}},"required":["type","value","unit"],"additionalProperties":false},
        {"properties":{"type":{"const":"cron"},"expression":{"type":"string","minLength":1},"workdayOnly":{"type":"boolean","description":"Run only on China statutory workdays, including adjusted weekend workdays. Defaults to false; use a daily cron to include adjusted weekends."}},"required":["type","expression"],"additionalProperties":false},
        {"properties":{"type":{"const":"one_time"},"execute_at":{"type":"string","format":"date-time"}},"required":["type","execute_at"],"additionalProperties":false}
    ]})
}

fn operation(
    name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    read: bool,
) -> Value {
    json!({"name":name,"description":description,
        "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
        "outputSchema":super::output_schema::capability(name),
        "annotations":{"readOnlyHint":read,"openWorldHint":false}})
}

fn query_properties(search: bool) -> Value {
    let mut properties = json!({"count":integer(1,100),"cursor":text(),"include_archived":{"type":"boolean","description":"Include archived standalone tasks/conversations. Set true when finding a missing, archived or accidentally deleted task."},"archived":boolean(),"workspace_path":text(),"project_id":text(),"belongs_to_project":boolean(),"execution_status":text(),
        "device_id":{"type":"string","minLength":1,"description":"Query only this owned device; resolve its ID from list_devices. Omit to query all sources."},
        "scope":{"type":"string","enum":["all","current_device"],"description":"Defaults to all: current device, cloud history and other owned devices."},
        "updated_after":{"type":"string","format":"date-time"},"updated_before":{"type":"string","format":"date-time"}});
    if search {
        properties["query"] = text();
        properties["match_by"] =
            json!({"enum":["name","content"],"description":"Select exactly one search field."});
    }
    properties
}

pub(crate) fn capabilities() -> &'static [Value] {
    static CACHE: OnceLock<Vec<Value>> = OnceLock::new();
    CACHE.get_or_init(build_capabilities)
}

fn build_capabilities() -> Vec<Value> {
    let id = || json!({"conversation_id":text()});
    let settings = || {
        json!({
            "scope":{"type":"string","enum":["desktop","runtime","worktree","project","project_management","workspace_tabs","task_sidebar","task_project","project_sidebar","hook","keyboard","quick_phrase","notifications","app_package","app_lifecycle","app_market","smart_app","plugin"],"default":"desktop"},
            "offset":{"type":"integer","minimum":0,"description":"For workspace_tabs, quick_phrase, app_market, app_lifecycle, smart_app, hook and plugin lists, continue with settings.nextOffset until null."},
            "target":{"type":"string","minLength":1,"maxLength":256,"description":"For workspace_tabs use a returned tab ID. For project_management omit target to create or use a local project_id for other actions. For quick_phrase use an existing ID or a unique new ID. For app_package or app_lifecycle use a smart_app ID (manifest name for local ZIP installation). Read app_lifecycle without a target for model keys. For app_market omit to list or supply a numeric marketplace ID as a string. For task_sidebar or task_project use a local conversation_id. For project or project_sidebar use a project_id from list_projects. For smart_app, hook or plugin, omit on read to list IDs."}
        })
    };
    let mut change = settings();
    change.as_object_mut().unwrap().remove("offset");
    change["patch"] = json!({"type":"object","additionalProperties":{"type":["boolean","string","integer","null","object","array"],"maxLength":16384,"maxItems":100}});
    let mut ops = vec![
        operation("get_control_context", "Get the calling conversation, owning device and available control scope.", json!({}), &[], true),
        operation("list_devices", "List the current user's personal execution devices. Returns identity, status, type and runtime capability. Defaults to online devices. Pass status explicitly to select other states, for example [\"online\",\"busy\"] for reachable devices.", json!({"status":{"type":"array","minItems":1,"items":text(),"default":["online"]},"device_type":text(),"name":text()}), &[], true),
        operation("list_projects", "List code project IDs, names and paths on one device. Use wework_space list_spaces for collaboration project spaces.", json!({"device_id":text(),"count":integer(1,100),"cursor":text()}), &[], true),
        operation("search_projects", "Search the code project catalog on one device by name or path. Use device_id from list_devices when the user names a remote device. Returns project IDs, names and paths.", json!({"query":text(),"match_by":{"enum":["name","path"]},"device_id":text(),"count":integer(1,100),"cursor":text()}), &["query","match_by"], true),
        operation("resolve_model", "Resolve one model by name on a specific device. Returns the exact modelSelection needed by create_conversation, or explicit missing and ambiguous candidates. For ACP, select runtime acp and pass the exact provider instance ID as provider when known. For additional ACP candidates, pass next_cursor as cursor with the same device, name and provider.", json!({"device_id":text(),"name":text(),"cursor":{"type":"string","minLength":1,"maxLength":8192},"runtime":{"type":"string","enum":["codex","claude_code","acp"]},"provider":{"type":"string","minLength":1,"description":"Exact provider identifier reported by the execution device. For ACP this is the provider instance ID."}}), &["name"], true),
        operation("start_temporary_connection", "Request native approval to run a DSH connector from this task's workspace. Supply a relative directory containing package.json. If approval_required is returned, direct the owner to the connector confirmation in this conversation. After approval, discover the provider with list_connection_event_providers; do not submit the package again.", json!({"package_path":text()}), &["package_path"], false),
        operation("validate_connection_manifest", "Check the wework.connections declaration from a candidate DSH package.json using this device's connection protocol. Returns declared provider IDs. Does not run, install, or bind the plugin.", json!({"manifest":{"type":"object"}}), &["manifest"], true),
        operation("list_connection_event_providers", "List installed event providers with their IDs, names, resource kinds and availability. Pass provider_id to read one provider's query schema, event types and assistance before choosing match fields for a subscription.", json!({"provider_id":text()}), &[], true),
        operation("list_connection_event_resources", "Discover resources using an installed provider's resourceQuerySchema. Pass the returned resource unchanged as source when subscribing. For delegated Git use kind repository and a serialized JSON object with only instance (https://host), repository and monitoredObjects (one object with entityKind and positive integer number). Put git_wait and head_sha only in subscribe_connection_events. For a one-shot wake in X minutes use provider_id wework/timer, kind delay, query X as text.", json!({"provider_id":text(),"kind":text(),"query":{"type":"string"},"cursor":text()}), &["provider_id","kind","query"], true),
        operation("subscribe_connection_events", "Arm a durable one-shot wait for THIS conversation. For a requested delay, discover wework/timer with kind delay and query in minutes, omit match and timeout_seconds, then yield. For external events discover providers/resources and read current state first; handle existing blockers immediately. For a PR/MR, discover that exact PR/MR and set git_wait:merge. One wait covers CI failures, final check results, merge conflicts even while CI is pending, and PR/MR closure or merge. Merge waits also wake on new review feedback. Once CI success is confirmed, pass settled_ci_sha to wait for further review feedback without repeating that success. The wait follows head changes and reuses any active wait for the same PR/MR. After wake, use a fresh wait if follow-up still requires waiting. Use git_wait:checks for terminal checks only, or git_wait:run for completion of a particular CI run. On GitHub a run wait can also wake on a conflict in the single PR associated with that exact run head. Pass source unchanged from discovery. Checks and run waits require a full 40-hex head_sha. Delegated Git waits require wait_for_event=true. Use the returned subscription_key to cancel or refresh. Omit match with git_wait. For other conditions, custom match maps RFC6901 event pointers to exact values; common fields are AND, optional $any contains OR alternatives of AND maps; a branch may contain $not with one exact comparison to exclude. Maximum 32 comparisons. continuation describes work after wake; it does not filter. A wake requires inspecting current checks, reviews and protection rules; it never proves merge readiness or grants permission. On connection.wait_timeout inspect current state and, if still pending, resubscribe with a new subscription_key. timeout_seconds overrides the default 30 minutes per wait. wait_for_event=true blocks an active Goal. After arming, confirm current state once to close the activation gap; if satisfied handle it and cancel only the corresponding wait if still armed, otherwise finish the turn. Do not poll. Owning device must remain running. Reuse subscription_key for idempotency; use a new key after delivery.", json!({"subscription_key":text(),"source":{"type":"object"},"git_wait":{"type":"string","enum":["merge","checks","run"]},"head_sha":{"type":"string","pattern":"^[a-fA-F0-9]{40}$"},"settled_ci_sha":{"type":"string","pattern":"^[a-fA-F0-9]{40}$"},"match":{"type":"object","maxProperties":32},"continuation":text(),"timeout_seconds":integer(1,u32::MAX.into()),"wait_for_event":boolean()}), &["subscription_key","source","continuation"], false),
        operation("list_connection_event_subscriptions", "Read this conversation's event subscriptions, delivery state and collection failures. Do not poll this tool while waiting; the host wakes the session.", json!({}), &[], true),
        operation("cancel_connection_event_subscription", "Cancel this conversation's event subscription. Does not resume a Goal or override a user pause.", json!({"subscription_key":text()}), &["subscription_key"], false),
        operation("list_conversations", "List standalone Wework personal tasks (个人任务, conversations/会话) across this device, cloud history and other devices. For project Issues (事项, Issue, 看板事项), use wework_space list_board_items instead; a linked execution conversation is not the Issue itself. Set include_archived:true to find archived or missing tasks, even when no title or deletion time is known. Follow next_cursor until has_more is false and inspect coverage for unavailable sources. Time filters apply to conversation update times.", query_properties(false), &[], true),
        operation("search_conversations", "Search standalone Wework personal tasks (个人任务, conversations/会话) by name or message content. match_by selects one mode. Results contain conversation summaries and optional message locators. Specify device_id when known. For project Issues (事项, Issue, 看板事项), use wework_space search_board_items instead; a linked execution conversation is not the Issue itself. Set include_archived:true for archived or missing tasks. Paginate every page and inspect coverage before claiming a conversation is absent.", query_properties(true), &["query","match_by"], true),
        operation("get_conversation", "Read conversation metadata, original workspace, model, origin, PR bindings, queue and execution state.", id(), &["conversation_id"], true),
        operation("read_conversation", "Read conversation history using a current-turn reference or a native or cloud conversation ID. Read the latest page first, then pass next_cursor with the same ID to read older messages.", json!({"conversation_id":text(),"count":integer(1,200),"cursor":text()}), &["conversation_id"], true),
        operation("continue_conversation", "Send a message to the original native conversation and workspace, including other owned devices permitted by existing device policy. Queues when busy. Supply a stable request_key to prevent duplicate delivery, including repeated CI failures.", json!({"conversation_id":text(),"message":text(),"request_key":text(),"queue_if_busy":boolean()}), &["conversation_id","message","request_key"], false),
        operation("create_conversation", "Use for scenario 2, a user-owned independent Wework task. Create a conversation with composer options for an explicit target device, runtime, model, workspace and optional project/Issue binding. The user can open and continue this task directly. For assistant-owned delegated work whose result must return to this conversation, use wework_stand_in.create_task when that tool is available. Returns the actual target conversation address.", super::creation_schema::creation_properties(), &["message"], false),
        operation("bind_change_request", "Persist an explicit PR/MR URL binding to a conversation. Use only a confirmed relationship.", json!({"conversation_id":text(),"url":text(),"remove":boolean()}), &["conversation_id","url"], false),
        operation("find_conversations_by_change_request", "Find confirmed conversation bindings by canonical PR/MR URL. Returns unique, missing or ambiguous; never guesses from a branch.", json!({"url":text()}), &["url"], true),
        operation("get_operation", "Read a message operation receipt and current target execution state. Accepted delivery is distinct from execution completion.", json!({"operation_id":text()}), &["operation_id"], true),
        operation("rename_conversation", "Rename a conversation using the same handler as the Wework UI.", json!({"conversation_id":text(),"title":text()}), &["conversation_id","title"], false),
        operation("archive_conversation", "Archive a conversation.", id(), &["conversation_id"], false),
        operation("unarchive_conversation", "Restore an archived conversation on this device using the existing unarchive workflow. In recovery interactions, let users select a matching archived conversation and restore it; offer opening the conversation after accepted is true. Navigation alone does not restore it.", id(), &["conversation_id"], false),
        operation("cancel_conversation", "Cancel a running or queued conversation.", id(), &["conversation_id"], false),
        operation("guide_conversation", "Send guidance to the active turn of a conversation.", json!({"conversation_id":text(),"message":text()}), &["conversation_id","message"], false),
        operation("present_interaction", "Optionally render dynamically generated, self-contained HTML in this conversation. Respect the user's presentation preference; use when clickable results, forms or navigation help. Direct tool calls remain available. No business-specific template is required. HTML is a fragment with scoped CSS and inline JavaScript. Default to high information density. Simple records use one compact list or table, with name, key status/time and a small action in each row on desktop. No per-item cards, split panels, duplicate headings or oversized gaps. Keep internal IDs and secondary details collapsed. Follow the visualize skill for readable type, compact desktop controls and mobile touch targets. window.wework.callTool(name,args) executes a declared real capability and returns decoded business data matching its outputSchema, without the MCP wrapper. Use one render(state) function for immediate success and state restoration; show meaningful result fields, never raw JSON. navigate(pathOrWeworkUrl) opens an existing destination; navigationTargets lists registered destinations; state and async setState(object) restore/save this card's state. Declare only needed tools. Restore state on load; never repeat mutations automatically. Fill only known values and let users complete missing fields in the generated form. Disable duplicate submissions. After tool success, a later render or state-save failure must not re-enable the write or report it as failed. The host handles resizing and theme tokens. Opening the interaction does not execute its business operations.", json!({"title":text(),"html":{"type":"string","minLength":1,"maxLength":1048576},"tools":{"type":"array","maxItems":64,"items":text(),"description":"Exact capability names this interaction may call. Use [] for navigation-only interactions."}}), &["title","html","tools"], true),
        operation("list_automations", "List standalone personal schedules. Query a named assistant's calendar with list_assistant_schedules and project rules with wework_space.list_project_automations.", json!({}), &[], true),
        operation("get_automation", "Read one schedule, including its current version and public execution settings.", json!({"automation_id":text()}), &["automation_id"], true),
        operation("create_automation", "Use when the user explicitly requests a generic Wework automation, including while wework_stand_in.schedule_task is available. For a named assistant use its calendar via create_assistant_schedule. For project automation use wework_space. The owning device must be running for personal schedules to execute.", json!({"name":text(),"prompt":text(),"schedule":schedule(),"timezone":text(),"conversation_mode":{"type":"string","enum":["independent","continue_thread"]},"conversation_id":text(),"enabled":boolean()}), &["name","prompt","schedule","timezone"], false),
        operation("update_automation", "Update a schedule using its version for optimistic concurrency. Execution credentials remain private.", json!({"automation_id":text(),"version":integer(1,u64::MAX),"name":text(),"prompt":text(),"schedule":schedule(),"timezone":text(),"enabled":boolean()}), &["automation_id","version"], false),
        operation("toggle_automation", "Enable or disable a schedule.", json!({"automation_id":text(),"enabled":boolean()}), &["automation_id","enabled"], false),
        operation("delete_automation", "Delete a saved schedule.", json!({"automation_id":text()}), &["automation_id"], false),
        operation("run_automation", "Start a saved schedule immediately and return its actual run state.", json!({"automation_id":text()}), &["automation_id"], false),
        operation("list_automation_runs", "Read schedule run history.", json!({"automation_id":text()}), &[], true),
        operation("get_workbench_settings", "Discover this device's effective settings and writable fields. Choose desktop for preferences, runtime for concurrency, worktree for Git workspaces, project for a local code project’s AI defaults, project_management for local project creation, rename, root directories, default project space, permanent Git worktrees, archiving all project conversations and removal, workspace_tabs for pinned tabs, ordering and startup, task_sidebar or project_sidebar for pinning and ordering, project_sidebar for colors, task_project for explicit Codex task moves, keyboard for shortcut overrides, quick_phrase for global phrases, notifications for delivery channels, app_lifecycle for start/stop/uninstall and local ZIP install, app_market for marketplace discovery and installation, app_package for linked verification status and local export, hook for installed lifecycle hooks, smart_app for installed apps or plugin for DSH plugins.", settings(), &[], true),
        operation("update_workbench_settings", "Directly persist requested changes. Read the same scope first. Supply a non-empty patch and a target for quick_phrase, app_package, project, task_sidebar, task_project, project_sidebar, hook, smart_app or plugin. Adding folders, creating a permanent worktree and archiving all project conversations require confirmation on the owning device. Removing a project keeps its files. Use app actions only on explicit owner request. Uninstall requires local confirmation and keeps instance data. Disabling collaboration or general in_app also marks that inbox read. Enabling hooks allows their installed commands to run. Worktree cleanup can prune archived worktrees. Verify the returned settings.", change, &["patch"], false),
        operation("get_runtime_settings", "Read user-visible Runtime settings.", json!({}), &[], true),
        operation("get_runtime_capacity", "Read Runtime execution capacity and queues.", json!({}), &[], true),
        operation("list_models", "Read the owning device's safe model catalog.", json!({}), &[], true),
    ];
    ops.push(operation("set_conversation_goal", "Set or replace a writable local Codex or Claude Code conversation goal on explicit owner request. Active (default) may continue work automatically. Use paused to store without activation.", json!({
        "conversation_id":text(),"objective":text(),"status":{"type":"string","enum":["active","paused"]},
        "token_budget":integer(1,9_007_199_254_740_991)
    }), &["conversation_id","objective"],false));
    ops.push(operation("set_conversation_supervisor", "Configure supervision for a writable local conversation. Use a unique selectable model name or the desktop model key. Auto mode can send guidance; use only when explicitly requested.", json!({
        "conversation_id":text(),"model":text(),"mode":{"type":"string","enum":["suggest","auto"]},
        "instructions":{"type":"string"},"interval_seconds":{"type":"integer","enum":[10,30,60,300]}
    }), &["conversation_id","model","mode","interval_seconds"],false));
    for (name, description) in [
        ("run_conversation_supervisor_now","Request an immediate check on a ready, supervised local conversation that is not already checking."),
        ("get_conversation_goal", "Read the conversation's goal."),
        ("clear_conversation_goal", "Clear the conversation's goal."),
        (
            "get_conversation_supervisor",
            "Read the conversation's supervisor state.",
        ),
        (
            "clear_conversation_supervisor",
            "Clear the conversation's supervisor.",
        ),
    ] {
        ops.push(operation(
            name,
            description,
            id(),
            &["conversation_id"],
            name.starts_with("get_"),
        ));
    }
    ops.extend(assistants::operations());
    ops.extend(assistant_calendar::operations());
    ops
}

pub(crate) fn validate_arguments(name: &str, arguments: &Value) -> Result<(), AppIpcError> {
    let definition = capabilities()
        .iter()
        .find(|op| op["name"] == name)
        .ok_or_else(|| AppIpcError::new("not_found", "Unknown Wework capability"))?;
    use super::event_arguments::{schema_error, Step};
    let schema = &definition["inputSchema"];
    validate_schema(schema, arguments).map_err(|error| match name {
        "list_connection_event_resources" => schema_error(Step::Discover, schema, arguments),
        "subscribe_connection_events" => schema_error(Step::Subscribe, schema, arguments),
        _ => error,
    })
}

pub(super) fn validate_tool_arguments(name: &str, arguments: &Value) -> Result<(), AppIpcError> {
    let schema = match name {
        "list_capabilities" => {
            json!({"type":"object","properties":{},"additionalProperties":false})
        }
        "describe_capability" => {
            json!({"type":"object","properties":{"name":text()},"required":["name"],"additionalProperties":false})
        }
        "invoke_capability" => {
            json!({"type":"object","properties":{"name":text(),"arguments":{"type":"object"}},"required":["name","arguments"],"additionalProperties":false})
        }
        _ => return validate_arguments(name, arguments),
    };
    validate_schema(&schema, arguments)
}

fn validate_schema(schema: &Value, arguments: &Value) -> Result<(), AppIpcError> {
    if matches_schema(schema, arguments) {
        Ok(())
    } else {
        Err(AppIpcError::new(
            "bad_request",
            "Arguments do not match the capability's inputSchema",
        ))
    }
}

// Validate the schema vocabulary used by this fixed application catalog.
pub(crate) fn matches_schema(schema: &Value, value: &Value) -> bool {
    if schema
        .get("const")
        .is_some_and(|expected| expected != value)
        || schema["enum"]
            .as_array()
            .is_some_and(|allowed| !allowed.contains(value))
        || schema["oneOf"].as_array().is_some_and(|choices| {
            choices
                .iter()
                .filter(|choice| matches_schema(choice, value))
                .count()
                != 1
        })
    {
        return false;
    }
    if let Some(types) = schema["type"].as_array() {
        return types.iter().any(|kind| {
            let mut variant = schema.clone();
            variant["type"] = kind.clone();
            matches_schema(&variant, value)
        });
    }
    match schema["type"].as_str() {
        Some("string") => value.as_str().is_some_and(|s| {
            s.chars().count() >= schema["minLength"].as_u64().unwrap_or(0) as usize
                && s.chars().count() <= schema["maxLength"].as_u64().unwrap_or(u64::MAX) as usize
                && (schema["minLength"].as_u64().unwrap_or(0) == 0 || !s.trim().is_empty())
                && (schema["format"] != "date-time"
                    || chrono::DateTime::parse_from_rfc3339(s).is_ok())
        }),
        Some("boolean") => value.is_boolean(),
        Some("null") => value.is_null(),
        Some("array") => value.as_array().is_some_and(|items| {
            items.len() >= schema["minItems"].as_u64().unwrap_or(0) as usize
                && items.len() <= schema["maxItems"].as_u64().unwrap_or(u64::MAX) as usize
                && items.iter().all(|item| {
                    schema
                        .get("items")
                        .is_none_or(|spec| matches_schema(spec, item))
                })
        }),
        Some("integer") => value.as_u64().is_some_and(|n| {
            n >= schema["minimum"].as_u64().unwrap_or(0)
                && n <= schema["maximum"].as_u64().unwrap_or(u64::MAX)
        }),
        Some("object") | None
            if schema.get("properties").is_some() || schema["type"] == "object" =>
        {
            let Some(fields) = value.as_object() else {
                return false;
            };
            schema["required"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .all(|key| fields.contains_key(key))
                && fields
                    .iter()
                    .all(|(key, child)| match schema["properties"].get(key) {
                        Some(spec) => matches_schema(spec, child),
                        None if schema["additionalProperties"].is_object() => {
                            matches_schema(&schema["additionalProperties"], child)
                        }
                        None => schema["additionalProperties"] != false,
                    })
        }
        None => true,
        _ => false,
    }
}
