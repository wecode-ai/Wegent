use super::*;
use chrono::{Duration, Utc};

#[derive(FromMysqlRow)]
struct Launch {
    revision: i64,
    grant_revision: i64,
    config: Json<Value>,
    manifest: Json<Value>,
}
#[derive(FromMysqlRow)]
struct Session {
    project_id: i64,
    installation_id: String,
    issue_id: Option<String>,
    config: Json<Value>,
}

fn panel_allowed(manifest: &Value, config: &Value) -> bool {
    manifest["issuePanel"]["title"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
        && config["approved"].as_array().is_some_and(|caps| {
            ["ui.issuePanel", "issues.read"]
                .iter()
                .all(|cap| caps.iter().any(|v| v == *cap))
        })
}
pub(super) const INSERT_SESSION: &str = "INSERT INTO loop_items
         (resource_type,description,created_at,updated_at,id,parent_id,user_id,version,metadata,due_at,path,name)
         VALUES ('wb_session','',NOW(),NOW(),?,?,?,?,JSON_OBJECT('grant',CAST(? AS SIGNED)),
                 FROM_UNIXTIME(?),CONCAT('wb:expiry:',LPAD(UNIX_TIMESTAMP(due_at),12,'0')),COALESCE(?,DEFAULT(name)))";

fn expires() -> chrono::DateTime<Utc> {
    Utc::now() + Duration::minutes(5)
}
#[brz_http_server::post("/api/v1/cloud-projects/:project_id/workbenches/:installation_id/sessions",group=project_coordination)]
async fn launch_workbench(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    installation_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let m = member(state, parse_project_id(project_id)?, user.0.id).await?;
    let launch:Launch=state.mysql.fetch_optional(
        format!("SELECT CAST(i.version AS SIGNED) AS revision,CAST(g.version AS SIGNED) AS grant_revision,
                 i.metadata->'$.config' AS config,r.metadata->'$.manifest' AS manifest {ACTIVE}
                 WHERE i.id=? AND i.parent_id=CONCAT(?)"),
        (installation_id,m.project)).await.map_err(db)?.ok_or_else(missing)?;
    if launch.manifest.0["required"]
        .as_array()
        .is_none_or(|caps| caps.iter().any(|c| !c.as_str().is_some_and(supported)))
    {
        return Err(denied());
    }
    let issue_id = match body.get("issueId") {
        Some(_) if !panel_allowed(&launch.manifest.0, &launch.config.0) => return Err(denied()),
        Some(_) => {
            let id = field(&body, "issueId", 64)?;
            Some(operations::require_issue(state, &user, m.project, id, false).await?)
        }
        None => None,
    };
    let id = fresh_id();
    let expires = expires();
    state
        .mysql
        .execute(
            "DELETE expired FROM loop_items expired JOIN (
                SELECT id FROM loop_items FORCE INDEX(idx_loop_items_project_path)
                WHERE cloud_project_id <=> DEFAULT(cloud_project_id) AND resource_type='wb_session'
                  AND path BETWEEN 'wb:expiry:' AND CONCAT('wb:expiry:',LPAD(UNIX_TIMESTAMP(),12,'0'))
                ORDER BY path LIMIT 32
             ) batch ON batch.id=expired.id WHERE expired.due_at<=CURRENT_TIMESTAMP()",
            (),
        )
        .await
        .map_err(db)?;
    state
        .mysql
        .execute(
            INSERT_SESSION,
            (
                id.as_str(),
                installation_id,
                m.user,
                launch.revision,
                launch.grant_revision,
                expires.timestamp(),
                issue_id.as_deref(),
            ),
        )
        .await
        .map_err(db)?;
    let mut response = json!({
        "sessionId":id,"expiresAt":expires.to_rfc3339(),
        "context":{
            "project":{"id":project_id,"name":m.row.name.as_deref().unwrap_or_default()},
            "user":{"id":m.user.to_string(),"role":m.role},
            "installationId":installation_id,"version":launch.manifest.0["version"],
            "settings":launch.config.0["settings"],"capabilities":launch.config.0["approved"]
        }
    });
    // Device synchronizers use the same authorized session but never render a frame.
    if body["dataOnly"] != true {
        response["bundle"] = assets::live(state, &id, m.user).await?;
        if launch.manifest.0["projectFeed"].is_string() {
            response["context"]["modelGatewayConfigured"] =
                json!(operations::inference_configured());
        }
    }
    if let Some(issue) = issue_id {
        response["context"]["issueId"] = json!(issue);
        response["context"]["surface"] = json!("issuePanel");
    }
    Ok(response)
}

fn permission(method: &str) -> Option<&str> {
    Some(match method {
        "actions.run" | "actions.status" => "actions.run",
        "data.get" | "data.list" => "data.read",
        "data.put" | "data.delete" => "data.write",
        "issues.list" | "issues.get" => "issues.read",
        "issues.update" | "issues.transition" => "issues.write",
        "comments.list" => "comments.read",
        "files.list" => "files.read",
        "project.members" => "members.read",
        "project.statuses" => "project.context",
        "resources.unlink" | "resources.listIssues" | "resources.listByIssue" => "resources.link",
        "models.list" => "models.decide",
        "project.context"
        | "members.read"
        | "data.read"
        | "data.write"
        | "issues.read"
        | "issues.write"
        | "issues.create"
        | "comments.read"
        | "comments.create"
        | "files.read"
        | "files.pick"
        | "files.preview"
        | "agents.invoke"
        | "models.decide"
        | "connectors.invoke"
        | "resources.link"
        | "navigation.setLocation"
        | "ui.issuePanel"
        | "ui.setDirty"
        | "ui.openIssue"
        | "ui.selectMember"
        | "ui.openAssistant"
        | "events.subscribe"
        | "events.unsubscribe" => method,
        _ => return None,
    })
}
pub(super) fn supported(capability: &str) -> bool {
    permission(capability).is_some()
}
fn allows(method: &str, approved: &[String]) -> bool {
    permission(method).is_some_and(|key| approved.iter().any(|a| a == key || a == method))
}
#[brz_http_server::post("/api/v1/workbench-sessions/:session_id/operations",group=project_coordination)]
async fn workbench_operation(
    #[inject(state)] state: &ProjectState,
    session_id: &str,
    #[header("authorization")] authorization: Option<&str>,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    if !enabled() {
        return Err(missing());
    }
    let method = field(&body, "method", 80)?;
    let p = &body["params"];
    if !p.is_object() {
        return Err(invalid());
    }
    let mut s: Session = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT CAST(i.parent_id AS SIGNED) AS project_id,
            i.id COLLATE utf8mb4_unicode_ci AS installation_id,
            NULLIF(s.name,'') COLLATE utf8mb4_unicode_ci AS issue_id,i.metadata->'$.config' AS config
            {LIVE} WHERE s.id=? AND s.user_id=?"
            ),
            (session_id, user.0.id),
        )
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let m = member(state, s.project_id, user.0.id).await?;
    if method != "session.close"
        && let Some(issue) = s.issue_id.as_deref()
    {
        operations::require_issue(state, &user, m.project, issue, false).await?;
    }
    let approved: Vec<String> =
        serde_json::from_value(s.config.0["approved"].take()).map_err(|_| invalid())?;
    let result = match method {
        "session.close" => {
            state
                .mysql
                .execute(
                    "DELETE FROM loop_items WHERE resource_type='wb_session' AND id=? AND user_id=?",
                    (session_id, m.user),
                )
                .await
                .map_err(db)?;
            json!({})
        }
        "session.renew" => {
            let expires = expires();
            state
                .mysql
                .execute(
                    "UPDATE loop_items SET due_at=FROM_UNIXTIME(?),path=CONCAT('wb:expiry:',LPAD(?,12,'0')) WHERE resource_type='wb_session' AND id=? AND user_id=?",
                    (expires.timestamp(), expires.timestamp(), session_id, m.user),
                )
                .await
                .map_err(db)?;
            json!({"expiresAt":expires.to_rfc3339()})
        }
        _ if !allows(method, &approved) => return Err(denied()),
        "actions.run" | "actions.status" => {
            durable::from_session(state, &m, &s.installation_id, method, p).await?
        }
        _ if method.starts_with("data.") => {
            data::dispatch(state, &user, &m, &s.installation_id, method, p).await?
        }
        _ => {
            operations::dispatch(
                state,
                &user,
                &m,
                &s.installation_id,
                session_id,
                method,
                p,
                authorization,
                &s.config.0["settings"],
                &approved,
            )
            .await?
        }
    };
    if matches!(method, "data.put" | "data.delete")
        && p["scope"].as_str().unwrap_or("project") == "project"
    {
        invalidation::invalidate_data(state, &s.installation_id).await;
    }
    Ok(json!({"result":result}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn issue_panel_requires_declaration_and_approved_read() {
        let manifest = json!({"issuePanel":{"title":"Context"}});
        let config = json!({"approved":["ui.issuePanel","issues.read"]});
        assert!(panel_allowed(&manifest, &config));
        assert!(!panel_allowed(&json!({}), &config));
        assert!(!panel_allowed(
            &manifest,
            &json!({"approved":["ui.issuePanel"]})
        ));
        assert!(!panel_allowed(
            &manifest,
            &json!({"approved":["issues.read"]})
        ));
    }
    #[test]
    fn emergency_switch_preserves_native_access_by_default() {
        assert!(feature_enabled(None));
        assert!(feature_enabled(Some("TRUE")));
        for v in ["0", "false", "off", "unknown"] {
            assert!(!feature_enabled(Some(v)));
        }
    }
    #[test]
    fn readonly_does_not_grant_mutations() {
        let approved = vec!["data.read".to_string(), "issues.read".to_string()];
        for method in [
            "issues.update",
            "issues.create",
            "data.put",
            "data.delete",
            "connectors.invoke",
            "agents.invoke",
        ] {
            assert!(!allows(method, &approved))
        }
        assert!(allows("data.list", &approved));
    }
}
