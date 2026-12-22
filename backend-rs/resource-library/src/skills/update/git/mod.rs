// SPDX-License-Identifier: Apache-2.0
mod archive;
mod batch;
mod provider;

use super::{
    BINARY_SELECT, FastApiError, KindRow, Package, ResourceLibraryState, SkillTarget, SkillUpdate,
    bad, manageable, owned, store,
};
use crate::http_compat::validation::{Rule, required, validate};
use crate::resource_library_listings::repository::quote_literal;
use crate::skills::{sanitize_source, saved_git_location};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use tokio::sync::{Semaphore, SemaphorePermit};
use wegent_identity::auth::SessionUser;
use wegent_python_compat::json_compat::python_str;

const UPDATE_DENIED: &str = "You don't have permission to update this skill";

#[brz_http_server::post("/api/v1/kinds/skills/:skill_id/update-from-git")]
async fn update_from_git(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current: SessionUser,
    skill_id: i64,
) -> Result<Value, FastApiError> {
    let skill = manageable(
        state,
        skill_id,
        i64::from(current.0.id),
        &current.0.role,
        UPDATE_DENIED,
    )
    .await?;
    let owner = skill.kinds_user_id;
    let document = owned(state, skill_id, owner).await?;
    let source = &document["spec"]["source"];
    if source["type"] != "git" {
        return Err(bad("Skill was not imported from Git repository"));
    }
    let (repo, path) =
        saved_git_location(source).ok_or_else(|| bad("Skill source information is incomplete"))?;
    update_one(state, &skill, owner, repo, path, false).await
}

static DOWNLOADS: ArchiveSlots = ArchiveSlots::new();

struct ArchiveSlots {
    archives: Semaphore,
    batches: Semaphore,
}

struct ArchiveAdmission<'a> {
    _archive: SemaphorePermit<'a>,
    _batch: Option<SemaphorePermit<'a>>,
}

impl ArchiveSlots {
    const fn new() -> Self {
        Self {
            archives: Semaphore::const_new(2),
            batches: Semaphore::const_new(1),
        }
    }

    fn reserve<'a>(
        &'a self,
        batch: Option<SemaphorePermit<'a>>,
    ) -> Result<ArchiveAdmission<'a>, FastApiError> {
        let archive = self.archives.try_acquire().map_err(|_| {
            FastApiError::detail(
                brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
                "Repository download capacity exhausted",
            )
        })?;
        Ok(ArchiveAdmission {
            _archive: archive,
            _batch: batch,
        })
    }

    async fn reserve_batch(&self) -> Result<ArchiveAdmission<'_>, FastApiError> {
        // Batch writes can retain the input ZIP. Leave one archive slot available
        // for a direct update without staging every packed skill in memory.
        let batch = self
            .batches
            .acquire()
            .await
            .map_err(|_| FastApiError::internal())?;
        self.reserve(Some(batch))
    }
}

#[brz_http_server::post("/api/v1/kinds/skills/git/update/:skill_id")]
async fn update_selected_git_source(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current: SessionUser,
    skill_id: i64,
    mut body: Value,
) -> Result<Value, FastApiError> {
    let (repo, path) = selected_request(&mut body)?;
    let actor = i64::from(current.0.id);
    let skill = manageable(state, skill_id, actor, &current.0.role, UPDATE_DENIED).await?;
    let document = owned(state, skill_id, skill.kinds_user_id).await?;
    let source = &document["spec"]["source"];
    update_one(
        state,
        &skill,
        actor,
        selected_repo(source, repo),
        path,
        true,
    )
    .await
}

fn selected_request(body: &mut Value) -> Result<(&str, &str), FastApiError> {
    validate(
        body,
        &[
            required("repo_url", Rule::Text),
            required("skill_path", Rule::Text),
        ],
    )?;
    Ok((
        body["repo_url"].as_str().unwrap(),
        body["skill_path"].as_str().unwrap(),
    ))
}

fn selected_repo<'a>(source: &'a Value, submitted: &'a str) -> &'a str {
    match saved_git_location(source) {
        Some((saved, _)) if sanitize_source(source.clone())["repo_url"] == submitted => saved,
        _ => submitted,
    }
}

async fn update_one(
    state: &ResourceLibraryState,
    skill: &KindRow,
    actor: i64,
    repo: &str,
    path: &str,
    require_same_name: bool,
) -> Result<Value, FastApiError> {
    if require_same_name
        && archive::directory(path)?.rsplit('/').next() != Some(skill.kinds_name.as_str())
    {
        return Err(bad(
            "Repository skill name does not match the current skill",
        ));
    }
    let permit = DOWNLOADS.reserve(None)?;
    let (content, user_name) = provider::download(state, actor, repo).await?;
    let repository = archive::open(content, permit, [path]).await?;
    let (filename, package) = repository.pack(path).await?;
    drop(repository);
    let owner_name = if actor == skill.kinds_user_id {
        user_name
    } else {
        // The credential lookup uses the actor, while invalidation targets the owner.
        state
            .user_reader
            .get_by_id(skill.kinds_user_id)
            .await
            .ok()
            .flatten()
            .map(|owner| owner.user_name)
            .unwrap_or_default()
    };
    persist_git_skill(
        state,
        skill.into(),
        repo,
        path,
        &filename,
        package,
        &owner_name,
    )
    .await
}

async fn persist_git_skill(
    state: &ResourceLibraryState,
    skill: SkillTarget<'_>,
    repo: &str,
    path: &str,
    filename: &str,
    package: Package<'static>,
    owner_name: &str,
) -> Result<Value, FastApiError> {
    let (skill_id, name) = (skill.id, skill.name);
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
        skill,
        filename,
        package,
        source.clone(),
        Some(owner_name),
    )
    .await?;
    Ok(git_update_response(
        skill_id,
        name,
        &doc["spec"]["version"],
        source,
    ))
}

fn git_update_response(skill_id: i64, name: &str, version: &Value, source: Value) -> Value {
    let version = (!version.is_null()).then(|| python_str(version));
    json!({"id":skill_id,"name":name,"version":version,"source":sanitize_source(source)})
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

    #[tokio::test]
    async fn batch_archives_leave_capacity_for_direct_updates() {
        let slots = ArchiveSlots::new();
        let first_batch = slots.reserve_batch().await.unwrap();
        let mut next_batch = std::pin::pin!(slots.reserve_batch());
        assert!(futures_util::poll!(&mut next_batch).is_pending());
        let direct = slots.reserve(None).unwrap();
        assert!(slots.reserve(None).is_err());
        drop(direct);
        drop(first_batch);
        drop(next_batch.await.unwrap());
        let _first_direct = slots.reserve(None).unwrap();
        let _second_direct = slots.reserve(None).unwrap();
    }

    #[test]
    fn selected_update_reuses_only_the_matching_saved_repository() {
        let saved = "https://example:placeholder@git.example.org/team/repo?ref=main";
        let source = json!({"type":"git","repo_url":saved,"skill_path":"old/demo"});
        let visible = "https://git.example.org/team/repo";
        assert_eq!(selected_repo(&source, visible), saved);
        let different = "https://git.example.org/team/other";
        assert_eq!(selected_repo(&source, different), different);
        let incomplete = json!({"type":"git","repo_url":saved,"skill_path":" "});
        assert_eq!(selected_repo(&incomplete, visible), visible);
    }

    #[test]
    fn git_update_result_preserves_python_version_and_source_fields() {
        let source = json!({"repo_url":"https://example:placeholder@git.example.org/a/b?ref=1"});
        let response = git_update_response(1, "demo", &json!(1), source);
        assert_eq!(response["version"], "1");
        assert_eq!(
            git_update_response(1, "demo", &json!(0.0000001), json!({}))["version"],
            "1e-07"
        );
        assert_eq!(
            git_update_response(1, "demo", &json!("1e-7"), json!({}))["version"],
            "1e-7"
        );
        assert_eq!(
            response["source"]["repo_url"],
            "https://git.example.org/a/b"
        );
        assert!(git_update_response(1, "demo", &Value::Null, json!({}))["version"].is_null());
    }

    #[test]
    fn selected_update_registers_and_validates_python_request_fields() {
        const POST: u16 = 1 << 5;
        assert!(
            crate::registered_routes()
                .iter()
                .any(
                    |(path, methods)| *path == "/api/v1/kinds/skills/git/update/:skill_id"
                        && methods & POST != 0
                )
        );
        let error = selected_request(&mut json!({"skill_path": 1})).unwrap_err();
        let detail = error.body_json();
        assert_eq!(detail["errors"][0]["loc"], json!(["body", "repo_url"]));
        assert_eq!(detail["errors"][1]["loc"], json!(["body", "skill_path"]));
    }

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
