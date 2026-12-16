use super::*;
use chrono::{Duration, Utc};
pub(super) const LIVE: &str = " FROM project_workbench_sessions s JOIN project_workbench_installations i ON i.id=s.installation_id AND i.enabled=1 AND i.archived=0 AND i.revision=s.revision JOIN project_workbench_grants g ON g.project_id=i.project_id AND g.app_id=i.app_id AND g.enabled=1 AND g.revision=s.grant_revision JOIN project_workbench_releases r ON r.id=i.release_id AND r.withdrawn=0 AND r.scan_status='passed' ";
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
    let launch:Launch=state.mysql.fetch_optional("SELECT i.revision,g.revision AS grant_revision,i.config,r.manifest FROM project_workbench_installations i JOIN project_workbench_grants g ON g.project_id=i.project_id AND g.app_id=i.app_id JOIN project_workbench_releases r ON r.id=i.release_id WHERE i.id=? AND i.project_id=? AND i.archived=0 AND i.enabled=1 AND g.enabled=1 AND r.withdrawn=0 AND r.scan_status='passed'",(installation_id,m.project)).await.map_err(db)?.ok_or_else(missing)?;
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
            operations::require_issue(state, &user, m.project, id, false).await?;
            Some(id)
        }
        None => None,
    };
    let id = fresh_id();
    let ticket = fresh_id();
    let origin = assets::origin(&ticket)?;
    let entry = field(&launch.manifest.0, "entry", 255)?;
    let expires = expires();
    state.mysql.execute("DELETE FROM project_workbench_sessions WHERE expires_at<=UNIX_TIMESTAMP() ORDER BY expires_at LIMIT 32",()).await.map_err(db)?;
    state.mysql.execute("INSERT INTO project_workbench_sessions(id,ticket,installation_id,user_id,revision,grant_revision,expires_at,issue_id) VALUES (?,?,?,?,?,?,?,?)",(id.as_str(),ticket.as_str(),installation_id,m.user,launch.revision,launch.grant_revision,expires.timestamp(),issue_id)).await.map_err(db)?;
    let mut response = json!({"sessionId":id,"expiresAt":expires.to_rfc3339(),"entryUrl":format!("{origin}/api/v1/workbench-assets/{ticket}/{entry}"),"context":{"project":{"id":project_id,"name":m.row.name.as_deref().unwrap_or_default()},"user":{"id":m.user.to_string(),"role":m.role},"installationId":installation_id,"version":launch.manifest.0["version"],"settings":launch.config.0["settings"],"capabilities":launch.config.0["approved"]}});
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
    let mut s:Session=state.mysql.fetch_optional(format!("SELECT i.project_id,i.id COLLATE utf8mb4_unicode_ci AS installation_id,s.issue_id COLLATE utf8mb4_unicode_ci AS issue_id,i.config {LIVE} WHERE s.id=? AND s.user_id=? AND s.expires_at>UNIX_TIMESTAMP()"),(session_id,user.0.id)).await.map_err(db)?.ok_or_else(missing)?;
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
                    "DELETE FROM project_workbench_sessions WHERE id=? AND user_id=?",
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
                    "UPDATE project_workbench_sessions SET expires_at=? WHERE id=? AND user_id=?",
                    (expires.timestamp(), session_id, m.user),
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
