//! A review destination is a single backend project chosen by the owner at creation.
//! Check membership with the same verified account before and after confirmation.
use super::*;

fn check_project(details: &Value, user: i64, project: &str) -> Result<(), AppIpcError> {
    // External boards are backend projects too. Only the native Issue provider
    // may receive a private review classification, including after setup.
    if details["project_store"] != "backend"
        || details["task_provider"] != "local"
        || details["id"] != project
        || details["status"] != "active"
        || details["current_user_id"] != user
        || !matches!(
            details["access_role"].as_str(),
            Some("Developer" | "Maintainer" | "Owner")
        )
    {
        return Err(AppIpcError::new(
            "permission_denied",
            "Choose an active backend project with native Issues and Developer access for the current account",
        ));
    }
    Ok(())
}

// Only this bounded label goes to the private confirmation. The ID always
// remains a separate canonical string and the name never enters the grant.
fn project_label(name: &str) -> Option<String> {
    const MAX_CHARS: usize = 80;
    let mut chars = name.chars();
    let display = chars
        .by_ref()
        .take(MAX_CHARS - 1)
        .map(|ch| {
            if ch.is_alphanumeric() || "-_.()（）·+&/#".contains(ch) {
                ch
            } else {
                ' '
            }
        })
        .collect::<String>();
    let mut label = display.split_whitespace().collect::<Vec<_>>().join(" ");
    if label.is_empty() {
        return None;
    }
    if chars.next().is_some() {
        label.push('…');
    }
    Some(label)
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn check_calendar_project(
        &self,
        user: i64,
        owner: &[u8; 32],
        entry: &Automation,
    ) -> Result<Option<String>, AppIpcError> {
        let Some(id) = personal_review_policy(entry)?.and_then(|grant| grant.project_id) else {
            return Ok(None);
        };
        if !entry.enabled {
            return Ok(None);
        }
        let connection = self
            .verified_grant_connection()
            .await?
            .filter(|connection| {
                connection.authenticated_user_id == Some(user)
                    && &connection_owner_key(connection) == owner
            })
            .ok_or_else(denied)?;
        Self::verified_review_project_label(&connection, user, id).await
    }

    pub(in crate::runtime_work::handler) async fn verify_review_project_access(
        connection: &ConnectionConfig,
        user: i64,
        project: &str,
    ) -> Result<(), AppIpcError> {
        Self::verified_review_project_label(connection, user, project)
            .await
            .map(|_| ())
    }

    async fn verified_review_project_label(
        connection: &ConnectionConfig,
        user: i64,
        project: &str,
    ) -> Result<Option<String>, AppIpcError> {
        if connection.authenticated_user_id != Some(user) {
            return Err(denied());
        }
        let project = review_project_id(project)?;
        let details = Self::runtime_http_on(
            connection,
            reqwest::Method::GET,
            &format!("/v1/cloud-projects/{project}"),
            None,
        )
        .await?;
        check_project(&details, user, project)?;
        Ok(details["name"].as_str().and_then(project_label))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_project_authorization_requires_the_exact_effective_identity() {
        let id = "1000000000000000001";
        let project = json!({
            "id":id,"project_store":"backend","task_provider":"local","status":"active",
            "access_role":"Maintainer","current_user_id":301,"workspace_access_role":"Owner"
        });
        assert!(check_project(&project, 301, id).is_ok());
        for (field, value) in [
            ("id", json!(1000000000000000001_i64)),
            ("current_user_id", json!(302)),
            ("access_role", json!("Reporter")),
            ("status", json!("archived")),
            ("project_store", json!("local")),
        ] {
            let mut changed = project.clone();
            changed[field] = value;
            assert!(check_project(&changed, 301, id).is_err());
        }
        let mut missing = project;
        missing.as_object_mut().unwrap().remove("task_provider");
        assert!(check_project(&missing, 301, id).is_err());
        assert!(project_label("\n\u{202e}\u{2067}\t").is_none());
        assert_eq!(
            project_label(&"界".repeat(300)).unwrap().chars().count(),
            80
        );
    }
}
