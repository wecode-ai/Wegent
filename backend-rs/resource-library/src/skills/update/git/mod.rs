// SPDX-License-Identifier: Apache-2.0
mod archive;
mod batch;
mod provider;

use super::KindRow;
use std::sync::Arc;

use super::{
    BINARY_SELECT, FastApiError, ResourceLibraryState, SkillUpdate, bad, manageable, owned, store,
};
use crate::resource_library_listings::repository::quote_literal;
use crate::skills::{sanitize_source, saved_git_location};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_identity::auth::SessionUser;

#[brz_http_server::post("/api/v1/kinds/skills/:skill_id/update-from-git")]
async fn update_from_git(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current: SessionUser,
    skill_id: i64,
) -> Result<Value, FastApiError> {
    update_one(state, current, skill_id, None).await
}

#[derive(serde::Deserialize)]
struct Selected {
    repo_url: String,
    skill_path: String,
}

#[brz_http_server::post("/api/v1/kinds/skills/git/update/:skill_id")]
async fn update_selected(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current: SessionUser,
    skill_id: i64,
    body: Selected,
) -> Result<Value, FastApiError> {
    update_one(state, current, skill_id, Some(body)).await
}

fn location<'a>(
    source: &'a Value,
    selected: Option<&'a Selected>,
    name: &str,
) -> Result<(&'a str, &'a str), FastApiError> {
    if let Some(input) = selected {
        let dir = archive::directory(&input.skill_path)?;
        if dir.rsplit('/').next() != Some(name) {
            return Err(bad(
                "Repository skill name does not match the current skill",
            ));
        }
        // Only the exact sanitized URL of this skill can reuse stored credentials.
        let repo = saved_git_location(source)
            .filter(|_| {
                sanitize_source(source.clone())["repo_url"].as_str()
                    == Some(input.repo_url.as_str())
            })
            .map_or(input.repo_url.as_str(), |(repo, _)| repo);
        return Ok((repo, &input.skill_path));
    }
    if source["type"] != "git" {
        return Err(bad("Skill was not imported from Git repository"));
    }
    saved_git_location(source).ok_or_else(|| bad("Skill source information is incomplete"))
}

async fn update_one(
    state: &ResourceLibraryState,
    current: SessionUser,
    skill_id: i64,
    selected: Option<Selected>,
) -> Result<Value, FastApiError> {
    let skill = manageable(
        state,
        skill_id,
        i64::from(current.0.id),
        &current.0.role,
        "You don't have permission to update this skill",
    )
    .await?;
    let owner = skill.kinds_user_id;
    let document = owned(state, skill_id, owner).await?;
    let source = &document["spec"]["source"];
    let (repo, path) = location(source, selected.as_ref(), &skill.kinds_name)?;
    let auth_id = if selected.is_some() {
        i64::from(current.0.id)
    } else {
        owner
    };
    let download = download(state, auth_id, repo).await?;
    apply(state, &skill, repo, path, &download).await
}

struct Download {
    content: Arc<[u8]>,
    permit: Arc<tokio::sync::SemaphorePermit<'static>>,
    user: String,
    auth_id: i64,
}

async fn download(
    state: &ResourceLibraryState,
    owner: i64,
    repo: &str,
) -> Result<Download, FastApiError> {
    // Reserve admission before downloading a potentially large archive.
    static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = DOWNLOADS.try_acquire().map_err(|_| {
        FastApiError::detail(
            brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
            "Repository download capacity exhausted",
        )
    })?;
    let (content, user) = provider::download(state, owner, repo).await?;
    Ok(Download {
        content: content.into(),
        permit: Arc::new(permit),
        user,
        auth_id: owner,
    })
}

async fn apply(
    state: &ResourceLibraryState,
    skill: &KindRow,
    repo: &str,
    path: &str,
    download: &Download,
) -> Result<Value, FastApiError> {
    let skill_id = skill.kinds_id;
    let (filename, package) =
        archive::pack(download.content.clone(), path, download.permit.clone()).await?;
    let now = chrono::Utc::now();
    let imported = now.to_rfc3339_opts(
        if now.timestamp_subsec_micros() == 0 {
            chrono::SecondsFormat::Secs
        } else {
            chrono::SecondsFormat::Micros
        },
        true,
    );
    let source = json!({"type":"git","repo_url":repo,"skill_path":path,"imported_at":imported});
    let doc = store(
        state,
        skill_id,
        skill,
        &filename,
        package,
        source.clone(),
        Some(if download.auth_id == skill.kinds_user_id {
            &download.user
        } else {
            ""
        }),
    )
    .await?;
    Ok(
        json!({"id":skill_id,"name":skill.kinds_name,"version":doc["spec"]["version"],"source":sanitize_source(source)}),
    )
}

#[derive(FromMysqlRow)]
pub(super) struct Previous {
    skill_binaries_id: i64,
    skill_binaries_binary_data: Option<Vec<u8>>,
    skill_binaries_file_size: i64,
    skill_binaries_file_hash: String,
    skill_binaries_type: String,
    skill_binaries_file_name: String,
}

pub(super) fn literal(value: &str) -> String {
    quote_literal(value).replace('"', "\\\"")
}

// MySQL's binary string literal preserves arbitrary bytes on the text protocol. The original ZIP
// remains the source of the size, SHA-256 and dirty-column comparison.
pub(super) fn binary_literal(content: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(content.len() * 2 + 3);
    text.push_str("X'");
    for &byte in content {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 15) as usize] as char);
    }
    text.push('\'');
    text
}

// SQLAlchemy flushes only changed columns, in declaration order.
pub(super) fn mutation(
    old: Option<Previous>,
    skill_id: i64,
    bytes: &[u8],
    size: i64,
    hash: &str,
    filename: &str,
) -> Option<String> {
    let Some(old) = old else {
        return Some(format!(
            "INSERT INTO skill_binaries (kind_id, binary_data, file_size, file_hash, type, file_name, created_at) VALUES ({skill_id}, {}, {size}, {}, '', {}, now())",
            binary_literal(bytes),
            literal(hash),
            literal(filename)
        ));
    };
    let mut updates = Vec::new();
    let changed = old.skill_binaries_binary_data.as_deref() != Some(bytes);
    if changed {
        updates.push(format!("binary_data={}", binary_literal(bytes)))
    }
    if old.skill_binaries_file_size != size {
        updates.push(format!("file_size={size}"))
    }
    if old.skill_binaries_file_hash != hash {
        updates.push(format!("file_hash={}", literal(hash)))
    }
    if !old.skill_binaries_type.is_empty() {
        updates.push("type=''".to_owned())
    }
    if old.skill_binaries_file_name != filename {
        updates.push(format!("file_name={}", literal(filename)))
    }
    (!updates.is_empty()).then(|| {
        format!(
            "UPDATE skill_binaries SET {} WHERE skill_binaries.id = {}",
            updates.join(", "),
            old.skill_binaries_id
        )
    })
}

/// Persist the uploaded archive exactly like SQLAlchemy's unit of work: an
/// identical archive leaves the row untouched instead of rewriting it.
pub(super) async fn write_binary(
    tx: &mut impl MysqlTransaction,
    old: Option<Previous>,
    skill_id: i64,
    bytes: &[u8],
    size: i64,
    hash: &str,
    filename: &str,
) -> brz_mysql::MysqlResult<()> {
    if let Some(sql) = mutation(old, skill_id, bytes, size, hash, filename) {
        tx.execute(sql, ()).await?;
    }
    Ok(())
}

pub(super) async fn write(
    update: SkillUpdate<'_>,
    tx: &mut impl MysqlTransaction,
    user: &str,
) -> brz_mysql::MysqlResult<()> {
    let SkillUpdate {
        state,
        skill_id,
        owner,
        payload,
        bytes,
        size,
        hash,
        filename,
        ns,
        name,
    } = update;
    let old = tx
        .fetch_optional(BINARY_SELECT.replace('?', &skill_id.to_string()), ())
        .await?;
    tx.execute(
        format!(
            "UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = {skill_id}",
            literal(payload)
        ),
        (),
    )
    .await?;
    super::invalidate(state, skill_id, owner, ns, name).await;
    write_binary(tx, old, skill_id, bytes, size, hash, filename).await?;
    if !user.is_empty()
        && state
            .user_reader
            .invalidate_user_cache(owner, user)
            .await
            .is_err()
    {
        tracing::warn!("Skill owner cache invalidation failed")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_mysql::{MysqlArgs, MysqlExecution};
    fn old() -> Option<Previous> {
        Some(Previous {
            skill_binaries_id: 7,
            skill_binaries_binary_data: Some(vec![1]),
            skill_binaries_file_size: 1,
            skill_binaries_file_hash: "a".into(),
            skill_binaries_type: String::new(),
            skill_binaries_file_name: "s.zip".into(),
        })
    }
    #[test]
    fn binary_literals_contain_only_lowercase_hex() {
        assert_eq!(
            binary_literal(&[0, 10, 26, 39, 92, 128, 255]),
            "X'000a1a275c80ff'"
        );
        assert_eq!(binary_literal(&[]), "X''");
        assert!(
            mutation(None, 1, &[255], 1, "a", "s.zip")
                .unwrap()
                .contains("VALUES (1, X'ff', 1, 'a', '', 's.zip', now())")
        );
    }
    #[test]
    fn changed_columns() {
        assert!(mutation(old(), 1, &[1], 1, "a", "s.zip").is_none());
        assert_eq!(
            mutation(old(), 1, &[2], 1, "b", "s.zip").unwrap(),
            "UPDATE skill_binaries SET binary_data=X'02', file_hash='b' WHERE skill_binaries.id = 7"
        );
        assert_eq!(
            mutation(old(), 1, &[2, 3], 2, "c", "s.zip").unwrap(),
            "UPDATE skill_binaries SET binary_data=X'0203', file_size=2, file_hash='c' WHERE skill_binaries.id = 7"
        );
    }

    #[derive(Default)]
    struct Writes(Vec<String>);

    impl MysqlTransaction for Writes {
        async fn execute<S, A>(&mut self, sql: S, _: A) -> brz_mysql::MysqlResult<MysqlExecution>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
        {
            self.0.push(sql.as_ref().to_owned());
            Ok(MysqlExecution {
                rows_affected: 1,
                last_insert_id: 0,
            })
        }

        async fn fetch_optional<S, A, T>(&mut self, _: S, _: A) -> brz_mysql::MysqlResult<Option<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            panic!("binary persistence reads no row")
        }

        async fn fetch_one<S, A, T>(&mut self, _: S, _: A) -> brz_mysql::MysqlResult<T>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            panic!("binary persistence fetches no single row")
        }

        fn fetch<'transaction, S, A, T>(
            &'transaction mut self,
            _: S,
            _: A,
        ) -> impl futures_util::Stream<Item = brz_mysql::MysqlResult<T>> + Send + 'transaction
        where
            S: AsRef<str> + Send + 'transaction,
            A: MysqlArgs + Send + 'transaction,
            T: FromMysqlRow + Send + 'transaction,
        {
            futures_util::stream::empty()
        }

        async fn fetch_all<S, A, T>(&mut self, _: S, _: A) -> brz_mysql::MysqlResult<Vec<T>>
        where
            S: AsRef<str> + Send,
            A: MysqlArgs + Send,
            T: FromMysqlRow + Send,
        {
            panic!("binary persistence fetches no rows")
        }
    }

    #[tokio::test]
    async fn identical_archive_writes_no_binary_statement() {
        let mut tx = Writes::default();
        write_binary(&mut tx, old(), 1, &[1], 1, "a", "s.zip")
            .await
            .unwrap();
        assert!(tx.0.is_empty(), "{:?}", tx.0);
        write_binary(&mut tx, old(), 1, &[2], 2, "b", "s.zip")
            .await
            .unwrap();
        assert_eq!(
            tx.0,
            [
                "UPDATE skill_binaries SET binary_data=X'02', file_size=2, file_hash='b' WHERE skill_binaries.id = 7"
            ]
        );
    }
}
