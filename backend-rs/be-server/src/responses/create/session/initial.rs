// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Values assigned separately by create_new_task and the initial message pair.
use super::SessionWrites;
use chrono::{DateTime, Local, NaiveDateTime};

pub(crate) struct InitialSession {
    pending: String,
    pub created: String,
    pub updated: String,
    workspace_created: String,
    workspace_updated: String,
    pub crd_created: String,
    pub crd_updated: String,
    renamed: String,
    pub user_completed: String,
    assistant_completed: String,
}

fn row(time: DateTime<Local>) -> String {
    time.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

fn iso(now: NaiveDateTime) -> String {
    if now.and_utc().timestamp_subsec_micros() == 0 {
        now.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

impl InitialSession {
    pub(crate) async fn new(assistant: bool) -> std::io::Result<Self> {
        let pending = crate::task_creation::pending_task_name();
        let created = row(Local::now());
        let updated = row(Local::now());
        let workspace_created = row(Local::now());
        let workspace_updated = row(Local::now());
        let crd_created = iso(Local::now().naive_local());
        let crd_updated = iso(Local::now().naive_local());
        // update_json assigns updated_at. The initial rename observes that same value.
        let json_updated = Local::now();
        let renamed = row(json_updated);
        let user_completed = row(Local::now());
        let assistant_completed = if assistant {
            row(Local::now())
        } else {
            String::new()
        };
        Ok(Self {
            pending,
            created,
            updated,
            workspace_created,
            workspace_updated,
            crd_created,
            crd_updated,
            renamed,
            user_completed,
            assistant_completed,
        })
    }

    pub(crate) fn writes(&self) -> SessionWrites<'_> {
        SessionWrites {
            reserved: None,
            pending_name: &self.pending,
            task_name: None,
            labels: &[],
            workspace_created: &self.workspace_created,
            workspace_updated: &self.workspace_updated,
            renamed: &self.renamed,
            assistant_completed: &self.assistant_completed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn initial_pair_uses_row_times_and_iso_crd_fields() {
        let session = InitialSession::new(true).await.unwrap();
        let writes = session.writes();
        assert!(!writes.pending_name.is_empty());
        for stamp in [
            writes.workspace_created,
            writes.workspace_updated,
            writes.renamed,
            &session.created,
            &session.updated,
            &session.user_completed,
            writes.assistant_completed,
        ] {
            assert!(NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S%.6f").is_ok());
        }
        assert!(session.crd_created.contains('T') && session.crd_updated.contains('T'));
        assert!(
            InitialSession::new(false)
                .await
                .unwrap()
                .writes()
                .assistant_completed
                .is_empty()
        );
    }
}
