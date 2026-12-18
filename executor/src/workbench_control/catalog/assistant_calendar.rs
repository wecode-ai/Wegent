//! Device-local calendar arrangements are bound to a confirmed personal assistant.
use super::*;

pub(super) fn operations() -> Vec<Value> {
    let mut fields = json!({
        "role_id":text(), "title":text(), "message":text(),
        "at":{"type":"string","format":"date-time"},
        "cron":{"type":"string","minLength":1,"description":"Five-field cron in timezone. For example, 0 8,20 * * * runs every 12 hours at 08:00 and 20:00."},
        "timezone":{"type":"string","minLength":1,"description":"IANA time zone, for example Asia/Shanghai."},
        "workday_only":{"type":"boolean","description":"Restrict a recurring cron to China statutory workdays, including adjusted weekends. Defaults to false."}
    });
    let mut create = fields.clone();
    create["request_key"] = text();
    create["history_conversation_ids"] = json!({
        "type":"array","minItems":1,"maxItems":50,"items":text(),
        "description":"Only when explicitly authorized, select exact local, personal conversation IDs for read-only review. Does not grant future, cloud, project or external source history."
    });
    create["history_window_hours"] = json!({
        "type":"integer","enum":[12],
        "description":"Explicit, read-only rolling personal review. At each trigger, sample this owner's ordinary local conversations from the previous 12 hours. Excludes project and connected-source work. Mutually exclusive with history_conversation_ids. Omit both to grant no history."
    });
    create["review_project_id"] = json!({
        "type":"string","pattern":"^[1-9][0-9]{0,18}$",
        "description":"Only with history_window_hours=12. Optionally authorize one backend project to receive at most one evidence-based, fixed-category conclusion per run. This may trigger an Issue rule. No transcript, links or free-form text are shared. Omit for a private review. The destination cannot be edited."
    });
    fields["schedule_id"] = text();
    fields["version"] = integer(1, u64::MAX);
    fields["enabled"] = boolean();
    vec![
        operation(
            "list_assistant_schedules",
            "List this device's calendar arrangements for an independent role_id from list_assistants. Check for duplicates before creation. Pass schedule_id to verify one arrangement including its message. Inherited calendar policy and enabled state still apply at execution.",
            json!({"role_id":text(),"schedule_id":text()}),
            &["role_id"],true,
        ),
        operation(
            "create_assistant_schedule",
            "Create a native calendar arrangement for a confirmed, enabled local assistant. Requires native approval. Use a stable request_key per role, supply exactly one future RFC3339 at or recurring cron, and verify the result. Device must remain running. No additional source or execution permissions are granted.",
            create,&["role_id","request_key","title","message","timezone"],false,
        ),
        operation(
            "update_assistant_schedule",
            "Update this assistant's native calendar entry under native approval. Use the current version from list_assistant_schedules. Set enabled=false to pause or true to resume. Change only supplied fields. The assistant and any authorized history selection are immutable.",
            fields,&["role_id","schedule_id","version"],false,
        ),
        operation(
            "list_assistant_schedule_runs",
            "Read recent execution status for one calendar entry on this device. Returns newest first, without conversation text, prompts or raw failure details.",
            json!({"role_id":text(),"schedule_id":text(),"count":integer(1,100)}),
            &["role_id","schedule_id"],true,
        ),
    ]
}

fn arrangement() -> Value {
    let string = json!({"type":"string"});
    let when = json!({"type":["string","null"]});
    json!({
        "type":"object","additionalProperties":false,
        "properties":{
            "schedule_id":string,"version":integer(1,u64::MAX),"role_id":string,
            "title":string,"message":string,"enabled":boolean(),"schedule":schedule(),
            "timezone":string,"next_run_at":when,"last_run_at":when,
            "history_conversation_count":integer(0,50),"history_window_hours":{"enum":[null,12]},
            "review_project_id":{"type":["string","null"]}
        },
        "required":["schedule_id","version","role_id","title","enabled","schedule","timezone","next_run_at","last_run_at","history_conversation_count","history_window_hours","review_project_id"]
    })
}

pub(crate) fn output(name: &str) -> Option<Value> {
    Some(match name {
        "list_assistant_schedules" => json!({
            "type":"object","additionalProperties":false,
            "properties":{"assistant_enabled":boolean(),"automatic":boolean(),"ask_before_act":boolean(),
                "items":{"type":"array","items":arrangement()}},
            "required":["assistant_enabled","automatic","ask_before_act","items"]
        }),
        "create_assistant_schedule" | "update_assistant_schedule" => json!({
            "type":"object","additionalProperties":false,
            "properties":{"arrangement":arrangement(),"already_exists":boolean()},
            "required":["arrangement","already_exists"]
        }),
        "list_assistant_schedule_runs" => json!({
            "type":"object","additionalProperties":false,
            "properties":{"items":{"type":"array","items":{
                "type":"object","additionalProperties":false,
                "properties":{
                    "run_id":text(),"scheduled_for":text(),"updated_at":text(),
                    "status":{"enum":["pending","running","succeeded","failed","skipped","needs_attention","cancelled"]}
                },
                "required":["run_id","scheduled_for","updated_at","status"]
            }}},
            "required":["items"]
        }),
        _ => return None,
    })
}
