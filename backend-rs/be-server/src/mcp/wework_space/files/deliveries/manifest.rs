// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Upload an immutable attempt before taking the issue and draft write locks.
use super::*;
use brz_mysql::MysqlService;

pub(super) enum StageError {
    Invalid(&'static str),
    Write(MysqlError),
}

impl From<MysqlError> for StageError {
    fn from(error: MysqlError) -> Self {
        Self::Write(error)
    }
}

pub(super) struct StagedManifest {
    pub key: String,
    draft: Delivery,
    assets: Vec<Asset>,
    pub results: Vec<Value>,
}

fn attempt_key(prefix: &str) -> String {
    format!("{prefix}/manifest-{}.json", new_uuid())
}

impl StagedManifest {
    pub fn verify(&self, row: &Delivery, assets: &[Asset]) -> MysqlResult<()> {
        let before = &self.draft;
        if row.status != "draft"
            || row.id != before.id
            || row.version != before.version
            || row.source_task_binding_id != before.source_task_binding_id
            || row.source_task_snapshot.as_ref().map(|v| &v.0)
                != before.source_task_snapshot.as_ref().map(|v| &v.0)
            || row.markdown_object_key != before.markdown_object_key
            || row.chat() != before.chat()
            || self.assets != assets
        {
            return Err(denied("Delivery draft changed"));
        }
        Ok(())
    }

    // A lost commit acknowledgement can still mean success. A locking read
    // waits for the writer and a failed lookup must leave the object intact.
    pub async fn cleanup(&self, mysql: &MysqlService, attachment_http: &brz_http::Client) {
        let live: MysqlResult<Option<(Option<String>,)>> = mysql.fetch_optional(
            "SELECT manifest_object_key FROM loop_items WHERE id=? AND resource_type='delivery' FOR UPDATE",
            (self.draft.id.as_str(),),
        ).await;
        if let Ok(row) = live
            && self.unreferenced(row.and_then(|(key,)| key).as_deref())
        {
            delivery_update::cleanup(attachment_http, &[&self.key]).await;
        }
    }

    fn unreferenced(&self, current: Option<&str>) -> bool {
        current != Some(&self.key)
    }
}

impl Board<'_> {
    pub(super) async fn stage_manifest(
        &self,
        http: &brz_http::Client,
        id: &str,
        args: &Value,
    ) -> Result<StagedManifest, StageError> {
        let mysql = self.mysql;
        let draft: Delivery = mysql
            .fetch_optional(format!("{DELIVERY} AND id=?"), (self.item, id))
            .await?
            .ok_or_else(|| denied(MISMATCH))?;
        if draft.status != "draft" {
            return Err(denied("Delivery is immutable").into());
        }
        if let Some(task) = self.task {
            let binding: Binding = mysql
                .fetch_optional(
                    BINDING.trim_end_matches(" FOR UPDATE"),
                    (self.item, self.user, task),
                )
                .await?
                .ok_or_else(|| denied(UNBOUND))?;
            if draft.source_task_binding_id.as_deref() != Some(&binding.id) {
                return Err(denied(DRAFT).into());
            }
        }
        let assets: Vec<Asset> = mysql
            .fetch_all(
                format!("{ASSETS} AND delivery_id=? ORDER BY relative_path,id"),
                (id,),
            )
            .await?;
        let results = snapshots::fulfillments(args, &assets).map_err(StageError::Invalid)?;
        let files = assets
            .iter()
            .map(|a| {
                json!({
                    "path":a.relative_path, "name":a.display_name, "size":a.size_bytes,
                    "sha256":a.sha256, "contentType":a.content_type
                })
            })
            .collect::<Vec<_>>();
        let data = json!({
            "version":2, "deliveryId":draft.id, "cloudProjectId":self.project, "loopItemId":self.item,
            "sourceTask":metadata(&draft.source_task_snapshot), "markdown":"markdown.md",
            "chat":draft.chat().map(|_|"chat.json"), "files":files, "fulfillments":results
        }).to_string();
        let key = attempt_key(&self.prefix(&draft.id));
        if delivery_storage::write_object(http, &key, data.as_bytes())
            .await
            .is_err()
        {
            delivery_update::cleanup(http, &[&key]).await;
            return Err(denied(STORE).into());
        }
        Ok(StagedManifest {
            key,
            draft,
            assets,
            results,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attempt() -> StagedManifest {
        let draft = Delivery {
            id: "d".into(),
            title: None,
            version: 1,
            loop_item_id: "i".into(),
            created_by_user_id: 1,
            source_task_binding_id: None,
            source_task_snapshot: None,
            status: "draft".into(),
            created_at: NaiveDateTime::default(),
            delivered_at: None,
            metadata: None,
            markdown_object_key: "markdown.md".into(),
            chat_object_key: None,
        };
        StagedManifest {
            key: attempt_key("project/d"),
            draft,
            assets: vec![],
            results: vec![],
        }
    }

    #[test]
    fn delayed_failure_cleanup_preserves_the_committed_retry() {
        let first = attempt();
        let retry = attempt();
        let mut objects =
            std::collections::HashMap::from([(&first.key, "obsolete"), (&retry.key, "published")]);
        for attempt in [&first, &retry] {
            if attempt.unreferenced(Some(&retry.key)) {
                objects.remove(&attempt.key);
            }
        }
        assert_eq!(objects.len(), 1);
        assert_eq!(objects[&retry.key], "published");
    }

    #[test]
    fn only_the_staged_draft_and_attachment_snapshot_can_be_published() {
        let staged = attempt();
        let mut live = attempt().draft;
        staged.verify(&live, &[]).unwrap();
        let extra = Asset {
            delivery_id: "d".into(),
            id: "a".into(),
            kind: "file".into(),
            display_name: "a".into(),
            relative_path: "a".into(),
            content_type: None,
            size_bytes: 1,
            sha256: "hash".into(),
            object_key: "new".into(),
        };
        assert!(staged.verify(&live, &[extra]).is_err());
        live.version += 1;
        assert!(staged.verify(&live, &[]).is_err());
    }
}
