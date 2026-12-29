// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Create or restore a Skill and its default binding in a single transaction.
use super::{
    BINARY_SELECT, FastApiError, KIND_COLUMNS, KindRow, Prepared, Publisher, ResourceLibraryState,
    bad, db,
    git::{self, binary_literal, literal},
    invalidate, skill_response, source,
};
use crate::skills::skill_bindings::upsert_personal;
use brz_http_server::{HttpResponse, Multipart, StatusCode};
use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_python_compat::json_compat::python_json_value;

#[brz_http_server::post("/api/v1/kinds/skills/upload")]
async fn upload_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] publisher: Publisher,
    form: Multipart,
) -> Result<HttpResponse<Value>, FastApiError> {
    let uid = i64::from(publisher.0.id);
    create(state, uid, form, None).await
}

pub(super) async fn create(
    state: &ResourceLibraryState,
    uid: i64,
    form: Multipart,
    admin: Option<crate::auth::SessionUser>,
) -> Result<HttpResponse<Value>, FastApiError> {
    let missing = |key: &str| {
        FastApiError::request_validation(
            json!([{"type":"missing","loc":["body",key],"msg":"Field required","input":null}]),
        )
    };
    let file = form.get("file").ok_or_else(|| missing("file"))?;
    let name = form
        .get("name")
        .and_then(|field| field.text().ok())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| missing("name"))?
        .trim();
    let ns = if admin.is_some() {
        "default"
    } else {
        form.get("namespace")
            .and_then(|field| field.text().ok())
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
    };
    let filename = file
        .filename
        .as_deref()
        .filter(|s| s.ends_with(".zip"))
        .ok_or_else(|| bad("File must be a ZIP package (.zip)"))?;
    let tags = if admin.is_some() {
        super::public::tags(state, &form).await?
    } else {
        vec![]
    };
    let origin = source(&form)?;
    let existing = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {uid} AND kinds.kind = 'Skill' AND kinds.name = {} AND kinds.namespace = {} LIMIT 1",
        literal(name),
        literal(ns)
    );
    let previous: Option<KindRow> = state.mysql.fetch_optional(existing, ()).await.map_err(db)?;
    if previous
        .as_ref()
        .is_some_and(|row| row.kinds_is_active != 0)
    {
        return Err(bad(format!(
            "Skill name '{name}' already exists in namespace '{ns}'"
        )));
    }
    // Bound CPU and expanded archive memory even if a request is cancelled.
    static UPLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = UPLOADS.try_acquire().map_err(|_| {
        FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Skill upload capacity exhausted",
        )
    })?;
    let bytes = file.bytes.clone();
    let zip_name = filename.to_owned();
    let mut package = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        Prepared::parse(&zip_name, &bytes)
    })
    .await
    .map_err(|_| FastApiError::internal())??;
    let doc = document(name, ns, &mut package, origin);
    let upload = Upload {
        uid,
        name,
        ns,
        filename,
        package,
        doc: &doc,
    };
    let id = state
        .mysql
        .with_transaction(async |tx| {
            upload
                .write(state, tx, previous.map(|row| row.kinds_id))
                .await
        })
        .await
        .map_err(db)?;
    if let Some(user) = admin {
        crate::resource_library_listings::service::update_publication::publish_uploaded_skill(
            state,
            id,
            user,
            json!({"tags":tags}),
        )
        .await?;
        return Ok(
            HttpResponse::new(super::public::detail(state, id).await?).status(StatusCode::CREATED)
        );
    }
    Ok(HttpResponse::new(skill_response(doc, name, ns, id, uid)).status(StatusCode::CREATED))
}

fn document(name: &str, ns: &str, package: &mut Prepared, origin: Value) -> Value {
    let mut spec = package.fields.take();
    spec["source"] = origin;
    json!({"apiVersion":"agent.wecode.io/v1","kind":"Skill",
        "metadata":{"name":name,"namespace":ns},"spec":spec,
        "status":{"state":"Available","fileSize":package.size,"fileHash":package.hash}})
}

struct Upload<'a> {
    uid: i64,
    name: &'a str,
    ns: &'a str,
    filename: &'a str,
    package: Prepared,
    doc: &'a Value,
}

impl Upload<'_> {
    async fn write(
        &self,
        state: &ResourceLibraryState,
        tx: &mut impl MysqlTransaction,
        previous: Option<i64>,
    ) -> MysqlResult<i64> {
        let uid = self.uid;
        let payload = literal(&python_json_value(self.doc));
        let id = if let Some(id) = previous {
            let sql = format!(
                "UPDATE kinds SET json={payload}, is_active=1, updated_at=now() WHERE kinds.id = {id}"
            );
            tx.execute(sql, ()).await?;
            id
        } else {
            let sql = format!(
                "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({uid}, 'Skill', {}, {}, {payload}, 1, now(), now())",
                literal(self.name),
                literal(self.ns)
            );
            tx.execute(sql, ()).await?.last_insert_id as i64
        };
        invalidate(state, id, uid, self.ns, self.name).await;
        let old = if previous.is_some() {
            tx.fetch_optional(BINARY_SELECT.replace('?', &id.to_string()), ())
                .await?
        } else {
            None
        };
        if uid != 0 {
            let lookup = format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1"
            );
            let skill: KindRow = tx.fetch_one(lookup, ()).await?;
            if skill.kinds_user_id != uid {
                return Err(MysqlError::RowNotFound);
            }
            upsert_personal(tx, uid, &skill).await?;
        }
        let p = &self.package;
        if let Some(old) = old {
            if let Some(sql) =
                git::mutation(Some(old), id, &p.bytes, p.size, &p.hash, self.filename)
            {
                tx.execute(sql, ()).await?;
            }
        } else {
            let created = chrono::Local::now();
            tx.execute(self.insert_binary(id, created.naive_local()), ())
                .await?;
        }
        Ok(id)
    }

    fn insert_binary(&self, id: i64, created: chrono::NaiveDateTime) -> String {
        let stamp = if created.and_utc().timestamp_subsec_micros() == 0 {
            "%Y-%m-%d %H:%M:%S"
        } else {
            "%Y-%m-%d %H:%M:%S%.6f"
        };
        let p = &self.package;
        format!(
            "INSERT INTO skill_binaries (kind_id, binary_data, file_size, file_hash, type, file_name, created_at) VALUES ({id}, {}, {}, {}, '', {}, '{}')",
            binary_literal(&p.bytes),
            p.size,
            literal(&p.hash),
            literal(self.filename),
            created.format(stamp)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upload_is_a_static_post() {
        assert!(crate::registered_routes().contains(&("/api/v1/kinds/skills/upload", 32)));
    }
    #[test]
    fn storage_retains_preload_but_api_returns_labels_and_defaults() {
        let mut p = Prepared {
            fields: json!({"description":"d","preload":true}),
            bytes: vec![0, 255, 39],
            size: 3,
            hash: "hash".into(),
        };
        let doc = document("example", "default", &mut p, json!({"type":"upload"}));
        assert_eq!(doc["spec"]["preload"], true);
        let upload = Upload {
            uid: 4,
            name: "example",
            ns: "default",
            filename: "test's.zip",
            package: p,
            doc: &doc,
        };
        let sql = upload.insert_binary(2, "2026-05-04T03:02:01.000009".parse().unwrap());
        assert!(sql.ends_with(
            r"VALUES (2, X'00ff27', 3, 'hash', '', 'test\'s.zip', '2026-05-04 03:02:01.000009')"
        ));
        let response = skill_response(doc, "example", "default", 2, 4);
        assert!(response["spec"].get("preload").is_none());
        assert_eq!(response["spec"]["visible"], true);
        assert_eq!(
            response["metadata"]["labels"],
            json!({"id":"2","user_id":"4"})
        );
        assert_eq!(response["status"]["fileHash"], "hash");
        assert_eq!(
            response["spec"]["source"].get("repo_url"),
            Some(&Value::Null)
        );
    }
}
