// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Kind-resolution helpers reproducing the source's recorded kind-cache
//! read sequences for the task-detail flow
//! (`team_kinds_service._convert_to_team_dict`,
//! `team_kinds_service._get_bot_summary`, and
//! `task_detail_helpers.get_bots_for_subtasks`'s per-bot tail).
use super::error::ApiError;
use super::kinds::KindStore;
use crate::crd::{CrdDocument, reference_parts};
use wegent_capabilities::user_cache;

/// `team_kinds_service._convert_to_team_dict`: per member, resolve the bot
/// through the reader the Team resolution uses — the member bot of a
/// non-group team is looked up with the resolved Team row's owner
/// (`team.user_id`, so a personal Bot of the team owner wins and the public
/// fallback follows), a group team resolves by name and namespace
/// (`get_group`), then `_get_bot_summary` for the member's bot (shell +
/// model reads). `user_id` is the task owner, used as the summary user for a
/// non-group team.
///
/// The outcome feeds only fields the tree and status responses discard; the
/// function is shared by both flows for its recorded kind-cache read
/// sequence.
pub(crate) async fn convert_team_dict<M>(
    kinds: &KindStore<'_, M, impl brz_redis::Redis>,
    team: &super::kinds::KindRecord,
    _user_id: i64,
) -> Result<(), ApiError>
where
    M: brz_mysql::Mysql,
{
    let team_crd = CrdDocument::project(&team.json.0);
    let members = team_crd
        .spec
        .as_ref()
        .and_then(|spec| spec.members.as_ref());
    let is_group_resource = team.namespace != "default";

    for member in members
        .into_iter()
        .flatten()
        .filter_map(|member| member.as_ref())
    {
        let Some((name, namespace)) = reference_parts(&member.bot_ref) else {
            continue;
        };
        let bot = if is_group_resource {
            kinds.get_group_text("Bot", &namespace, &name).await?
        } else {
            kinds
                .get_by_name_and_namespace(team.user_id, "Bot", &namespace, &name)
                .await?
        };
        let Some(bot) = bot else { continue };
        let summary_user_id = bot.user_id;
        get_bot_summary(kinds, &bot, summary_user_id).await?;
    }
    Ok(())
}

/// `team_kinds_service._get_bot_summary`: shell then model lookups through
/// the cached kind reader, mirroring the recorded read order. The built
/// summary is discarded by the tree response.
async fn get_bot_summary<M>(
    kinds: &KindStore<'_, M, impl brz_redis::Redis>,
    bot: &super::kinds::KindRecord,
    user_id: i64,
) -> Result<(), ApiError>
where
    M: brz_mysql::Mysql,
{
    let crd = CrdDocument::project(&bot.json.0);
    let spec = crd.spec.as_ref();
    if let Some((name, namespace)) = spec.and_then(|spec| reference_parts(&spec.shell_ref)) {
        if namespace == "default" && user_id != 0 {
            wegent_capabilities::shell_lookup::resolve_default_shell(kinds.mysql, user_id, &name)
                .await
                .map_err(super::error::database_query_failed)?;
        } else if user_id == 0 && namespace == "default" {
            let sql = wegent_capabilities::shell_lookup::shell_named_public_statement(&[name]);
            let _: Vec<brz_mysql::MysqlRow> = kinds
                .mysql
                .fetch_all(sql, ())
                .await
                .map_err(super::error::database_query_failed)?;
        } else {
            kinds
                .get_by_name_and_namespace_text(user_id, "Shell", &namespace, &name)
                .await?;
        }
    }
    if let Some((name, namespace)) = spec.and_then(|spec| reference_parts(&spec.model_ref)) {
        let model = kinds
            .get_by_name_and_namespace_text(user_id, "Model", &namespace, &name)
            .await?;
        // `is_public_model_allowed_for_user_id`
        // (`app.services.adapters/public_model.py`): a public row (owner user
        // 0) consults the model's `spec.allowedUsersEnabled` /
        // `spec.allowedUsers` whitelist, which the source resolves by reading
        // the user row directly (`db.query(User)`, no `user:v2:data` read). A
        // restricted model is dropped from the summary as if unselected; the
        // summary is discarded by both remote-workspace flows, so the direct
        // lookup is the gate's observable effect.
        if model.as_ref().is_some_and(|model| model.user_id == 0) {
            let _user_name = user_cache::user_name_by_id(kinds.mysql, user_id).await?;
        }
    }
    Ok(())
}

/// `task_detail_helpers.get_bots_for_subtasks` per-bot tail (statement
/// order): the model lookup first (`spec.modelRef`, by `bot.user_id`),
/// then the shell lookup (`spec.shellRef`, by `bot.user_id`), both through
/// the cached reader (`get_by_name_and_namespace`). For a public bot
/// (`user_id = 0`) only the public index is read; for a user bot the
/// personal index comes first and the public fallback follows. The built
/// summary is discarded by the tree response.
///
/// The source helper deduplicates the model and shell lookups per
/// `(bot.user_id, namespace, name)` through `model_cache` /
/// `shell_type_cache` local to ONE `get_bots_for_subtasks` call, so two
/// public bots sharing the same model/shell refs produce only one read
/// sequence (the recorded case: developer-bot and spec-bot both reference
/// `application-moonshot-kimi-k2.6(公网)` and `ClaudeCode`). Callers pass the
/// caches across the whole bot loop; `SummaryCaches` is created once per
/// `get_bots_for_subtasks` invocation and dropped afterwards.
#[derive(Default)]
pub(crate) struct SummaryCaches {
    models: Vec<(i64, String, String)>,
}

impl SummaryCaches {
    fn seen(cache: &mut Vec<(i64, String, String)>, key: (i64, String, String)) -> bool {
        if cache.contains(&key) {
            return true;
        }
        cache.push(key);
        false
    }
}

pub(crate) async fn get_bot_summary_for_subtask<M>(
    kinds: &KindStore<'_, M, impl brz_redis::Redis>,
    bot: &super::kinds::KindRecord,
    caches: &mut SummaryCaches,
) -> Result<(), ApiError>
where
    M: brz_mysql::Mysql,
{
    let crd = CrdDocument::project(&bot.json.0);
    let spec = crd.spec.as_ref();
    if let Some((name, namespace)) = spec.and_then(|spec| reference_parts(&spec.model_ref)) {
        let key = (bot.user_id, namespace.clone(), name.clone());
        if !SummaryCaches::seen(&mut caches.models, key) {
            let _model = kinds
                .get_by_name_and_namespace_text(bot.user_id, "Model", &namespace, &name)
                .await?;
        }
    }
    Ok(())
}

/// Resolve direct shells, then approved personal references and public defaults before model reads.
pub(super) async fn subtask_shells(
    mysql: &impl brz_mysql::Mysql,
    bots: &[super::kinds::KindRecord],
) -> Result<(), ApiError> {
    use wegent_resource_store::kind_rows::KIND_COLUMNS;
    use wegent_task_store::sql_support::quote_sql_literal;
    let refs = bots
        .iter()
        .filter_map(|bot| {
            let crd = CrdDocument::project(&bot.json.0);
            let (name, namespace) = reference_parts(&crd.spec.as_ref()?.shell_ref)?;
            Some((bot.user_id, name, namespace))
        })
        .collect::<std::collections::BTreeSet<_>>();
    if refs.is_empty() {
        return Ok(());
    }
    let relation = refs
        .iter()
        .map(|(owner, name, namespace)| {
            format!(
                "SELECT {owner} AS owner_id, {} AS name, {} AS namespace",
                quote_sql_literal(name),
                quote_sql_literal(namespace)
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let sql = format!(
        "SELECT anon_1.owner_id AS anon_1_owner_id, anon_1.name AS anon_1_name, anon_1.namespace AS anon_1_namespace, {KIND_COLUMNS} FROM ({relation}) AS anon_1 INNER JOIN kinds ON kinds.name = anon_1.name AND kinds.namespace = anon_1.namespace AND kinds.user_id = anon_1.owner_id WHERE kinds.kind = 'Shell' AND kinds.is_active IS true ORDER BY kinds.id"
    );
    let direct: Vec<brz_mysql::MysqlRow> = mysql
        .fetch_all(sql, ())
        .await
        .map_err(super::error::database_query_failed)?;
    let mut missing = refs;
    for row in direct {
        let key = (
            row.get_at(0).map_err(super::error::database_query_failed)?,
            row.get_at(1).map_err(super::error::database_query_failed)?,
            row.get_at(2).map_err(super::error::database_query_failed)?,
        );
        missing.remove(&key);
    }
    let owners = missing
        .iter()
        .filter(|(_, _, ns)| ns == "default")
        .map(|(owner, _, _)| *owner)
        .collect::<std::collections::BTreeSet<_>>();
    if owners.is_empty() {
        return Ok(());
    }
    let requested = owners
        .iter()
        .map(|owner| format!("SELECT {owner} AS owner_id, '{owner}' AS entity_id"))
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let referenced: Vec<brz_mysql::MysqlRow> = mysql.fetch_all(format!(
        "SELECT anon_1.owner_id AS anon_1_owner_id, {KIND_COLUMNS} \
         FROM ({requested}) AS anon_1 INNER JOIN resource_members ON resource_members.entity_id = anon_1.entity_id \
         INNER JOIN kinds ON kinds.id = resource_members.resource_id \
         WHERE resource_members.resource_type = 'Shell' AND resource_members.entity_type = 'user' \
         AND resource_members.status = 'approved' AND kinds.kind = 'Shell' AND kinds.user_id != 0 \
         AND kinds.is_active IS true ORDER BY kinds.id"
    ), ()).await.map_err(super::error::database_query_failed)?;
    for row in referenced {
        let owner = row.get_at(0).map_err(super::error::database_query_failed)?;
        let name = row.get_at(4).map_err(super::error::database_query_failed)?;
        missing.remove(&(owner, name, "default".to_string()));
    }
    let names = missing
        .into_iter()
        .filter(|(_, _, ns)| ns == "default")
        .map(|(_, name, _)| name)
        .collect::<std::collections::BTreeSet<_>>();
    if !names.is_empty() {
        let sql = wegent_capabilities::shell_lookup::shell_named_public_statement(
            &names.into_iter().collect::<Vec<_>>(),
        );
        let _: Vec<brz_mysql::MysqlRow> = mysql
            .fetch_all(sql, ())
            .await
            .map_err(super::error::database_query_failed)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_workspace_tree::kinds::KindRecord;

    #[tokio::test]
    async fn missing_default_shell_checks_approved_references_before_public_once() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let bot = || {
            let mut bot = team_record(17, "default", "bot", "default");
            bot.kind = "Bot".to_owned();
            bot.json.0 = serde_json::json!({
                "kind":"Bot", "spec":{"shellRef":{"name":"Chat","namespace":"default"}}
            });
            bot
        };
        subtask_shells(&mysql, &[bot(), bot()]).await.unwrap();
        let queries = mysql.queries();
        assert_eq!(queries.len(), 3);
        assert!(queries[0].sql.contains("kinds.user_id = anon_1.owner_id"));
        assert!(
            queries[1]
                .sql
                .contains("SELECT 17 AS owner_id, '17' AS entity_id")
        );
        assert!(
            queries[1]
                .sql
                .contains("resource_members.status = 'approved'")
        );
        assert!(queries[2].sql.contains("kinds.user_id = 0"));
        assert!(queries.iter().all(|q| !q.sql.contains("UNION ALL")));
    }

    fn team_record(
        user_id: i64,
        namespace: &str,
        bot_name: &str,
        bot_namespace: &str,
    ) -> KindRecord {
        KindRecord {
            id: 19709,
            user_id,
            kind: "Team".to_owned(),
            name: "AI助理".to_owned(),
            namespace: namespace.to_owned(),
            json: brz_mysql::Json(serde_json::json!({
                "kind": "Team",
                "spec": {
                    "members": [{
                        "role": "leader",
                        "botRef": {"name": bot_name, "namespace": bot_namespace},
                        "prompt": ""
                    }],
                    "collaborationModel": "solo"
                },
                "metadata": {"name": "AI助理", "namespace": namespace},
                "apiVersion": "agent.wecode.io/v1"
            })),
            is_active: 1,
            created_at: chrono::NaiveDateTime::default(),
            updated_at: chrono::NaiveDateTime::default(),
        }
    }

    /// `_convert_to_team_dict` resolves a member bot of a personal team with
    /// the resolved Team row's owner (`team.user_id`), not with the task
    /// CRD's teamRef: the source passes `team.user_id` to
    /// `get_by_name_and_namespace`, so the personal index/SQL of the team
    /// owner is the one that serves the lookup. The recorded
    /// `remote-workspace/status` case for task 19712 proves the lookup:
    /// `kind:v2:idx:personal:Bot:457:default:AI助理` followed by
    /// `kinds.user_id = 457 ... kind = 'Bot' ...`.
    #[tokio::test]
    async fn personal_team_member_bot_lookup_uses_the_team_owner() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let kinds: KindStore<'_, _, brz_redis::RedisService> = KindStore {
            mysql: &mysql,
            redis: None,
        };
        convert_team_dict(
            &kinds,
            &team_record(457, "default", "AI助理", "default"),
            457,
        )
        .await
        .expect("conversion succeeds");
        let queries = mysql.queries();
        assert_eq!(queries.len(), 2, "{queries:?}");
        assert_eq!(queries[0].first_integer, Some(457), "{queries:?}");
        assert!(
            queries[0]
                .sql
                .contains("WHERE kinds.user_id = ? AND kinds.kind = ? AND kinds.namespace = ?"),
            "{}",
            queries[0].sql
        );
        // The personal miss falls through to the public Bot index, exactly
        // like the recorded lane (`idx:personal` then `idx:public`).
        assert!(
            queries[1]
                .sql
                .contains("WHERE kinds.user_id = 0 AND kinds.kind = ?"),
            "{}",
            queries[1].sql
        );
    }

    /// A public team (`team.user_id == 0`) skips the personal index and
    /// resolves the member bot through the public fallback, exactly like the
    /// recorded `kind:v2:idx:public:Bot:default:wegent-chat` lane of the
    /// public-team status cases.
    #[tokio::test]
    async fn public_team_member_bot_lookup_falls_back_to_the_public_index() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let kinds: KindStore<'_, _, brz_redis::RedisService> = KindStore {
            mysql: &mysql,
            redis: None,
        };
        convert_team_dict(
            &kinds,
            &team_record(0, "default", "wegent-chat", "default"),
            457,
        )
        .await
        .expect("conversion succeeds");
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1, "{queries:?}");
        assert!(
            queries[0]
                .sql
                .contains("WHERE kinds.user_id = 0 AND kinds.kind = ? AND kinds.namespace = ?"),
            "{}",
            queries[0].sql
        );
    }

    /// A group team resolves its member bot by name and namespace
    /// (`kindReader.get_group`) regardless of the group owner.
    #[tokio::test]
    async fn group_team_member_bot_lookup_is_namespace_scoped() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let kinds: KindStore<'_, _, brz_redis::RedisService> = KindStore {
            mysql: &mysql,
            redis: None,
        };
        convert_team_dict(
            &kinds,
            &team_record(0, "Feed-Monitor", "接口请求分析助手-bot", "Feed-Monitor"),
            457,
        )
        .await
        .expect("conversion succeeds");
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1, "{queries:?}");
        assert!(
            !queries[0].sql.contains("WHERE kinds.user_id"),
            "{}",
            queries[0].sql
        );
        assert!(
            queries[0]
                .sql
                .contains("WHERE kinds.kind = 'Bot' AND kinds.namespace = 'Feed-Monitor'"),
            "{}",
            queries[0].sql
        );
    }
}
