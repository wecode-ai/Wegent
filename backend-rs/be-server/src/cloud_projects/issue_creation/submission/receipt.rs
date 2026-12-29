// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) const LEASE_SECONDS: i64 = 300;

// Persist only the selected rule and its immutable inputs until the file is
// visible. Nothing on the scheduler queue can claim the receipt itself.
#[derive(Serialize, Deserialize, Default)]
pub(super) struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    proof: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_until: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule: Option<automation::Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub with_bundle: Option<bool>,
}

#[derive(FromMysqlRow)]
pub(super) struct Receipt {
    pub id: String,
    pub item: String,
    pub status: String,
    pub version: i64,
    pub active: bool,
    pub metadata: Json<Metadata>,
}

impl Receipt {
    pub fn proof(&self) -> Option<&str> {
        self.metadata.0.proof.as_deref()
    }

    pub fn error(&self) -> Option<&str> {
        match self.status.as_str() {
            "submitted" | "attached" => None,
            "too_large" | "unsupported" => Some(&self.status),
            _ => Some("failed"),
        }
    }

    pub async fn find(
        tx: &mut Tx,
        dest: &Destination,
        id: &str,
        lock: bool,
    ) -> Result<Option<Self>, FastApiError> {
        let lock = if lock { "FOR UPDATE" } else { "" };
        let query=format!(
            "SELECT id,COALESCE(name,'') AS item,status,version,metadata,
                IF(status IN ('reserved','uploading','creating') AND metadata->>'$.upload_until'>UNIX_TIMESTAMP(),1,0) AS active
             FROM loop_items WHERE id=? AND resource_type='feedback_receipt'
             AND cloud_project_id=? AND user_id=? AND {LIVE} {lock}"
        );
        tx.fetch_optional(query, (id, dest.id.as_str(), dest.actor.id))
            .await
            .map_err(|e| HttpError::internal(e).into())
    }

    pub async fn reserve(
        tx: &mut Tx,
        dest: &Destination,
        form: &Form,
    ) -> Result<Self, FastApiError> {
        let id = dest.key(&form.report_id);
        let proof = form.proof();
        // Most retries have a receipt already. Under READ COMMITTED the
        // unique insert also serializes two first submissions racing on a miss.
        let existing = Self::find(tx, dest, &id, true).await?;
        let receipt = if let Some(found) = existing {
            found
        } else {
            store::insert_once(
                tx,
                "feedback_receipt",
                json!({
                    "id":id,"cloud_project_id":dest.id,"user_id":dest.actor.id,
                    "status":"reserved","metadata":{"proof":proof}
                }),
            )
            .await
            .map_err(HttpError::internal)?;
            Self::find(tx, dest, &id, true)
                .await?
                .ok_or_else(|| conflict("Feedback receipt unavailable"))?
        };
        if receipt.proof() != proof.as_deref() {
            return Err(conflict("Feedback receipt unavailable"));
        }
        if receipt.active {
            return Err(FastApiError::detail(
                StatusCode::SERVICE_UNAVAILABLE,
                "Feedback submission in progress",
            ));
        }
        Ok(receipt)
    }

    pub async fn lock_claim(&self, tx: &mut Tx, dest: &Destination) -> Result<Self, FastApiError> {
        Self::find(tx, dest, &self.id, true)
            .await?
            .filter(|r| r.version == self.version && r.status == self.status && r.item == self.item)
            .ok_or_else(super::upload::lost)
    }

    pub async fn replay(
        &mut self,
        tx: &mut Tx,
        dest: &Destination,
        bundle: bool,
    ) -> Result<(), FastApiError> {
        if self.item.is_empty() || (dest.report_only && self.metadata.0.rule.is_some()) {
            return Err(conflict("Feedback receipt unavailable"));
        }
        if dest.provider == "local" {
            let item: Option<(String,)> = tx
                .fetch_optional(
                    format!(
                        "SELECT id FROM loop_items WHERE id=? AND resource_type='task'
                    AND cloud_project_id=? AND created_by_user_id=? AND {LIVE}"
                    ),
                    (self.item.as_str(), dest.id.as_str(), dest.actor.id),
                )
                .await
                .map_err(HttpError::internal)?;
            if item.is_none() {
                return Err(conflict("Feedback Issue unavailable"));
            }
        }
        if bundle && self.error().is_some() && dest.provider != "github" {
            self.claim("uploading");
            self.save(tx, dest).await?;
        }
        Ok(())
    }

    pub async fn record(
        &mut self,
        tx: &mut Tx,
        dest: &Destination,
        created: &Created,
        bundle: bool,
        preview: bool,
    ) -> Result<Option<String>, FastApiError> {
        self.item = created.id()?.to_owned();
        self.metadata.0.upload_until = None;
        self.metadata.0.with_bundle = None;
        if self.metadata.0.rule.is_some() {
            self.metadata.0.payload = Some(created.event_payload());
        }
        let event = if !bundle {
            self.status = "submitted".into();
            self.release(tx, dest).await?
        } else if dest.provider == "github" {
            self.status = "unsupported".into();
            self.metadata.0.rule = None;
            self.metadata.0.payload = None;
            None
        } else if preview {
            self.status = "pending".into();
            None
        } else {
            self.claim("uploading");
            None
        };
        self.save(tx, dest).await?;
        Ok(event)
    }

    pub fn claim(&mut self, status: &str) {
        self.status = status.to_owned();
        self.metadata.0.upload_until = Some((Utc::now().timestamp() + LEASE_SECONDS) as f64);
    }

    pub async fn save(&mut self, tx: &mut Tx, dest: &Destination) -> Result<(), FastApiError> {
        self.version += 1;
        tx.execute(
            "UPDATE loop_items SET name=?,status=?,version=?,metadata=?,updated_at=NOW(6),
                parent_id=IF(?, ?, parent_id) WHERE id=? AND resource_type='feedback_receipt'",
            (
                self.item.as_str(),
                self.status.as_str(),
                self.version,
                Json(&self.metadata.0),
                dest.provider == "local",
                self.item.as_str(),
                self.id.as_str(),
            ),
        )
        .await
        .map_err(HttpError::internal)?;
        Ok(())
    }

    pub async fn release(
        &mut self,
        tx: &mut Tx,
        dest: &Destination,
    ) -> Result<Option<String>, FastApiError> {
        let Some(mut rule) = self.metadata.0.rule.take() else {
            return Ok(None);
        };
        let payload = self
            .metadata
            .0
            .payload
            .take()
            .ok_or_else(FastApiError::internal)?;
        // The same task.created event ID as board creation, with Rust recovery
        // even when the post-commit wake-up is dropped.
        rule.feedback
            .get_or_insert(automation::Feedback::Submission);
        automation::enqueue(tx, &dest.id, dest.actor.id, &self.item, payload, &rule)
            .await
            .map_err(|e| HttpError::internal(e).into())
    }
}
