//! Connection configuration validation and current intake membership.
use super::*;

pub(super) fn action_key(source: &Value) -> (&str, &str, &str) {
    (
        source_provider(source),
        source["profile"].as_str().unwrap_or_default(),
        source["kind"].as_str().unwrap_or_default(),
    )
}

pub(super) fn source_key(source: &Value) -> ((&str, &str, &str), &str) {
    (
        action_key(source),
        source["id"].as_str().unwrap_or_default(),
    )
}

impl LocalTaskStore {
    /// Personal watches are always saved by write_personal. Compare its
    /// atomically projected version without loading the full settings document.
    pub fn assistant_watch_version_matches(
        &self,
        user: i64,
        version: i64,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items WHERE id=?1 AND resource_type='personal_stand_in' AND version=?2)",
            params![personal_key(user),version], |row| row.get(0),
        )?)
    }
}

/// Validate source identities, handling policies and project scopes before persistence.
pub(super) fn validate_connections(role: &Value) -> Result<(), TaskRuntimeError> {
    if role
        .get("calendar")
        .is_some_and(|calendar| !validate_policy(&calendar["policy"]))
    {
        return Err(TaskRuntimeError::Invalid(
            "invalid stand-in calendar policy".into(),
        ));
    }
    if role.get("dingtalk").is_some() {
        return Err(TaskRuntimeError::Invalid(
            "conflicting connection formats".into(),
        ));
    }
    let source = &role["collaboration"];
    let valid = role.get("collaboration").is_none_or(valid_collaboration)
        && source.get("policy").is_none_or(validate_policy)
        && source.get("projectPolicies").is_none_or(|rows| {
            rows.as_array().is_some_and(|rows| {
                let mut ids = HashSet::new();
                rows.len() <= 1000
                    && rows.iter().all(|row| {
                        validate_projects(&json!([row]))
                            && validate_policy(&row["policy"])
                            && ids.insert((row["store"].to_string(), row["id"].to_string()))
                    })
            })
        })
        && role.get("connections").is_none_or(|rows| {
            rows.as_array().is_some_and(|rows| {
                let mut ids = HashSet::new();
                let mut scopes = HashMap::new();
                rows.len() <= 1000
                    && rows.iter().all(|row| {
                        let all = row["scope"] == "all";
                        row["id"]
                            .as_str()
                            .is_some_and(|id| !id.trim().is_empty() && id.len() <= 512)
                            && row["name"]
                                .as_str()
                                .is_some_and(|name| !name.trim().is_empty() && name.len() <= 512)
                            && row["profile"].as_str().is_some_and(|profile| {
                                !profile.trim().is_empty() && profile.len() <= 512
                            })
                            && row["providerId"]
                                .as_str()
                                .is_some_and(|id| !id.is_empty() && id.len() <= 256)
                            && row["kind"]
                                .as_str()
                                .is_some_and(|kind| !kind.is_empty() && kind.len() <= 128)
                            && row.get("collectionKey").is_none_or(|key| {
                                key.as_str().is_some_and(|key| {
                                    !key.is_empty() && key.trim() == key && key.len() <= 256
                                })
                            })
                            && row.get("configurationSummary").is_none_or(|summary| {
                                summary.as_str().is_some_and(|text| {
                                    !text.trim().is_empty() && text.len() <= 4096
                                })
                            })
                            && (all || row.get("scope").is_none())
                            && (all == (row["id"] == "*"))
                            && *scopes.entry(action_key(row)).or_insert(all) == all
                            && valid_exclusions(row)
                            && validate_policy(&row["policy"])
                            && (source_provider(row) != CONNECTOR_MARKET_PROVIDER
                                || valid_connector_watch(row))
                            && (!source_provider(row).starts_with("@wegent/dsh-connection-git/")
                                || row["policy"]["askBeforeAct"] == true)
                            && ids.insert(source_key(row))
                    })
            })
        });
    if !valid {
        return Err(TaskRuntimeError::Invalid(
            "invalid stand-in connections".into(),
        ));
    }
    Ok(())
}

// A personal watch references an installed action, never an arbitrary target
// or a credential. The backend additionally validates the exact input schema.
fn valid_connector_watch(source: &Value) -> bool {
    let identifier = |value: &str| {
        (1..=80).contains(&value.len())
            && !matches!(value, "__proto__" | "prototype" | "constructor")
            && value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    };
    source["policy"]["askBeforeAct"] == true
        && source.get("scope").is_none()
        && source.get("transport").is_none()
        && source.get("collectionKey").is_none()
        && source["id"]
            .as_str()
            .is_some_and(|id| uuid::Uuid::try_parse(id).is_ok())
        && source["profile"]
            .as_str()
            .and_then(|slug| slug.strip_prefix("ap-self-"))
            .is_some_and(|key| {
                key.len() == 32
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        && source["kind"].as_str().is_some_and(identifier)
        && source["arguments"].as_object().is_some_and(|fields| {
            fields.len() <= 128
                && fields.iter().all(|(key, value)| {
                    identifier(key)
                        && match value {
                            Value::Bool(_) | Value::Number(_) => true,
                            Value::String(text) => text.len() <= 4096,
                            _ => false,
                        }
                })
        })
}

pub fn stand_in_connection<'a>(identity: &'a Value, source: &Value) -> Option<&'a Value> {
    identity["connections"].as_array()?.iter().find(|row| {
        (row["id"] == source["id"]
            || (row["scope"] == "all"
                && row["id"] == "*"
                && source["id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && id != "*")))
            && source_provider(row) == source_provider(source)
            && (source_provider(source) != CONNECTOR_MARKET_PROVIDER
                || row.get("arguments") == source.get("arguments"))
            && row["profile"] == source["profile"]
            && row["kind"] == source["kind"]
            && row["transport"] == source["transport"]
    })
}

pub fn connection_excludes_resource(connection: &Value, source_id: &Value) -> bool {
    connection["excludedResources"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|row| &row["id"] == source_id))
}

/// Intake must still belong to the currently configured collection partition.
pub fn stand_in_collection_connection<'a>(
    identity: &'a Value,
    source: &Value,
) -> Option<&'a Value> {
    stand_in_connection(identity, source).filter(|connection| {
        connection.get("collectionKey") == source.get("collectionKey")
            && !connection_excludes_resource(connection, &source["id"])
    })
}

fn valid_exclusions(source: &Value) -> bool {
    source.get("excludedResources").is_none_or(|value| {
        source_provider(source) == DINGTALK_PROVIDER
            && source["scope"] == "all"
            && ["group", "direct"].contains(&source["kind"].as_str().unwrap_or_default())
            && value.as_array().is_some_and(|rows| {
                let mut ids = HashSet::new();
                rows.iter().all(|row| {
                    ["id", "name"].iter().all(|key| {
                        row[*key]
                            .as_str()
                            .is_some_and(|text| !text.trim().is_empty() && text.len() <= 512)
                    }) && row["id"] != "*"
                        && ids.insert(row["id"].to_string())
                })
            })
    })
}

pub fn source_work_title(source: &Value) -> String {
    source["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.chars().take(80).collect())
        .unwrap_or_else(|| "Connected work".into())
}

pub fn source_provider(source: &Value) -> &str {
    // Historical work/source records retain their identity and are read without re-keying.
    source["providerId"].as_str().unwrap_or(DINGTALK_PROVIDER)
}

pub fn source_namespace(source: &Value) -> Value {
    if source_provider(source) == DINGTALK_PROVIDER {
        if source["delegated"] == true {
            json!({"providerId":DINGTALK_PROVIDER,"profile":source["profile"],"accountId":source["accountId"]})
        } else {
            source["profile"].clone()
        }
    } else {
        let mut namespace =
            json!({"providerId":source_provider(source),"profile":source["profile"]});
        if let Some(transport) = source.get("transport") {
            namespace["transport"] = transport.clone();
        }
        namespace
    }
}

/// Collection partitions are provider-owned cursors, never resource permissions.
pub fn source_collection_namespace(source: &Value) -> Value {
    let namespace = source_namespace(source);
    match source.get("collectionKey") {
        Some(key) => json!({"source":namespace,"collectionKey":key}),
        None => namespace,
    }
}

pub fn connection_memory_scope(source: &Value) -> Value {
    if source_provider(source) == DINGTALK_PROVIDER {
        let mut scope = json!({"kind":"dingtalk","id":source["id"],"profile":source["profile"],"conversationKind":source["kind"]});
        if source["delegated"] == true {
            scope["accountId"] = source["accountId"].clone();
        }
        scope
    } else {
        json!({"kind":"connection","providerId":source_provider(source),"id":source["id"],"profile":source["profile"],"resourceKind":source["kind"]})
    }
}

/// Identify the project intake grant independently of the Issue's comment stream.
pub fn issue_training_source(
    role: &Value,
    project: &str,
    store: &str,
    issue: &str,
) -> Option<Value> {
    if project.is_empty()
        || issue.is_empty()
        || !matches!(store, "local" | "cloud")
        || !role_project_matches(role, project, store)
    {
        return None;
    }
    let config = project_role(role, 0, project, store);
    let since = config["enabledAfter"].as_str()?;
    Some(
        json!({"providerId":ISSUE_COMMENTS_PROVIDER, "profile":store, "projectId":project,
        "kind":"issue","id":issue,"enabledAfter":since}),
    )
}

pub fn training_source_granted(role: &Value, source: &Value) -> bool {
    if source["providerId"] == ISSUE_COMMENTS_PROVIDER {
        return source["projectId"]
            .as_str()
            .zip(source["profile"].as_str())
            .zip(source["id"].as_str())
            .and_then(|((project, storage), issue)| {
                issue_training_source(role, project, storage, issue)
            })
            .is_some_and(|current| current == *source);
    }
    source["enabledAfter"].is_string()
        && stand_in_collection_connection(role, source)
            .is_some_and(|grant| source["enabledAfter"] == grant["enabledAfter"])
}

pub fn training_memory_scope(source: &Value) -> Value {
    if source["providerId"] == ISSUE_COMMENTS_PROVIDER {
        json!({"kind":"project","id":source["projectId"],"store":source["profile"]})
    } else {
        connection_memory_scope(source)
    }
}
