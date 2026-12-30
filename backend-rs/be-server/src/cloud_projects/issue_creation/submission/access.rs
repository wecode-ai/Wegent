// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(FromMysqlRow)]
struct Board {
    created_by_user_id: Option<i32>,
    public_id: Option<String>,
    metadata: Option<Json<Value>>,
}

pub(super) struct Destination {
    pub id: String,
    pub project: i64,
    pub public_id: Option<String>,
    pub provider: String,
    pub actor: Arc<UserRow>,
    pub report_only: bool,
    pub security: &'static str,
}

impl Destination {
    pub async fn resolve(
        tx: &mut Tx,
        project: i64,
        reporter: Option<Arc<UserRow>>,
        form: &Form,
        public: bool,
    ) -> Result<Self, FastApiError> {
        let id = project.to_string();
        let board: Board = tx
            .fetch_optional(
                format!(
                    "SELECT public_id,created_by_user_id,metadata FROM loop_items
                    WHERE id=? AND resource_type='project' AND status='active' AND {LIVE}"
                ),
                (id.as_str(),),
            )
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(unavailable)?;
        if form.expected_project_id.as_deref().is_some_and(|s| s != id) {
            return Err(conflict("The feedback destination changed"));
        }
        let meta = board.metadata.map(|v| v.0).unwrap_or_default();
        let provider = meta["task_provider"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("local")
            .to_owned();
        if !matches!(provider.as_str(), "local" | "gitlab" | "github") {
            return Err(unavailable());
        }
        let authenticated = reporter.is_some();
        // Standalone external boards are configured owner-backed channels. An
        // embedded installation uses the signed-in reporter and their rights.
        let actor = match reporter {
            Some(user) if provider == "local" || !public => user,
            _ if public => Arc::new(
                crate::issue_assignment::repository::user_by_id(
                    tx,
                    board.created_by_user_id.ok_or_else(unavailable)?,
                )
                .await
                .map_err(HttpError::internal)?
                .filter(|u| u.is_active != 0)
                .ok_or_else(unavailable)?,
            ),
            _ => return Err(FastApiError::unauthorized("Invalid feedback credentials")),
        };
        let priority = project_priority_on(&mut &mut *tx, project, actor.id)
            .await
            .map_err(HttpError::internal)?;
        let report_only = !priority.is_some_and(|p| role_at_least(p, "Developer"));
        if report_only
            && !(authenticated
                && provider == "local"
                && allowed(tx, actor.id, &meta["feedback_reporters"]).await?)
        {
            return Err(FastApiError::forbidden("Feedback submission is restricted"));
        }
        let security = if meta["default_issue_security"] == "related" {
            "related"
        } else {
            "open"
        };
        Ok(Self {
            id,
            project,
            public_id: board.public_id,
            provider,
            actor,
            report_only,
            security,
        })
    }

    pub fn key(&self, report: &str) -> String {
        hex_sha256(
            format!(
                "feedback:{}:{}:{}:{report}",
                self.id, self.provider, self.actor.id
            )
            .as_bytes(),
        )
    }

    pub async fn lookup(&self, tx: &mut Tx, form: &Form) -> Result<Option<Receipt>, FastApiError> {
        if form.report_id.is_empty()
            || form.receipt_token.is_none()
            || form.expected_project_id.is_none()
        {
            return Ok(None);
        }
        let proof = form.proof();
        let found = Receipt::find(tx, self, &self.key(&form.report_id), false).await?;
        Ok(found.filter(|r| !r.active && r.proof() == proof.as_deref()))
    }

    pub fn preview(&self, receipt: Option<&Receipt>) -> Value {
        let mut body = json!({"state":"configured","project_id":self.id});
        if self.provider == "github" {
            body["accepts_bundle"] = json!(false);
        }
        if let Some(receipt) = receipt.filter(|r| !r.item.is_empty()) {
            body["item_id"] = json!(receipt.item);
            body["attached"] = json!(receipt.error().is_none());
            if let Some(error) = receipt.error() {
                body["attachment_error"] = json!(error);
            }
        }
        body
    }
}

async fn allowed(tx: &mut Tx, user: i32, scope: &Value) -> Result<bool, FastApiError> {
    match scope["mode"].as_str() {
        Some("authenticated") => return Ok(true),
        Some("selected") => {}
        _ => return Ok(false),
    }
    if scope["user_ids"]
        .as_array()
        .is_some_and(|users| users.iter().any(|id| id.as_i64() == Some(i64::from(user))))
    {
        return Ok(true);
    }
    let ids = scope["workspace_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str()?.parse::<i64>().ok())
        .filter(|id| *id > 0)
        .map(|id| id.to_string())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(false);
    }
    let visible = wegent_access::workspace_visibility::readable_workspace_ids_sql(user);
    let permitted: Option<(i64,)> = tx
        .fetch_optional(
            format!(
                "SELECT id FROM ({visible}) AS visible WHERE id IN ({}) LIMIT 1",
                ids.join(",")
            ),
            (),
        )
        .await
        .map_err(HttpError::internal)?;
    Ok(permitted.is_some())
}
