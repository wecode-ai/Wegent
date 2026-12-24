// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! One validation and persistence policy for submissions and access edits.
use super::{FastApiError, MysqlTransaction, StatusCode, db_error, invalid};
use crate::permissions::EntityResolvers;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use wegent_backend_persistence::sql_support::{
    StatementArg::{Int, Str},
    id_in_clause,
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub entity_type: String,
    pub entity_id: String,
    #[serde(default)]
    pub(crate) display_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    targets: Vec<Target>,
    pub allow_copy: bool,
    #[serde(skip)]
    namespace_names: HashSet<String>,
}

/// The plugin lock serializes edits. A per-owner Kind keeps the generation even
/// when the last grant is removed. Publishing a release does not edit this state.
pub struct Snapshot {
    pub namespace: String,
    pub slug: String,
    pub copy: bool,
    pub targets: Vec<Target>,
    pub revision: String,
    pub broad: bool,
    needs_sweep: bool,
    fingerprint: String,
    state_id: Option<i64>,
    generation: i64,
}

#[derive(brz_mysql::FromMysqlRow)]
struct AccessRow {
    status: String,
    visibility: String,
    catalog_namespace: String,
    slug: String,
    allow_copy: bool,
    state_id: Option<i64>,
    generation: i64,
    recorded: String,
    entity_type: Option<String>,
    entity_id: Option<String>,
    entity_display_name: Option<String>,
}

/// Fetch the generation, copy flag and audience in one consistent read.
pub async fn snapshot<Q: brz_mysql::MysqlExecutor>(
    query: &mut Q,
    owner: i64,
    plugin: i64,
) -> Result<Snapshot, FastApiError> {
    let rows: Vec<AccessRow> = query.fetch_all(
        "SELECT p.status,p.visibility,p.catalog_namespace,p.slug,p.allow_copy,k.id AS state_id, \
         CAST(COALESCE(k.json->>'$.spec.generation','0') AS SIGNED) AS generation, \
         CAST(COALESCE(k.json->>'$.spec.revision','') AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS recorded, \
         m.entity_type,m.entity_id,m.entity_display_name FROM plugins p \
         LEFT JOIN kinds k ON k.user_id=p.owner_user_id AND k.kind='PluginAccessState' \
         AND k.namespace='plugin-access' AND k.name=? AND k.is_active=true \
         LEFT JOIN resource_members m ON m.resource_id=p.id AND m.resource_type IN ('Plugin','PLUGIN') \
         AND m.status IN ('approved','APPROVED') WHERE p.id=? AND p.owner_user_id=? \
         ORDER BY m.entity_type,m.entity_display_name",
        (plugin.to_string(),plugin,owner)).await.map_err(db_error)?;
    let row = rows
        .first()
        .ok_or_else(|| FastApiError::not_found("Owned plugin not found"))?;
    if row.status != "published" || row.visibility != "personal" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Plugin is not shareable",
        ));
    }
    let mut targets = Vec::with_capacity(rows.len());
    let mut broad = false;
    for grant in &rows {
        if grant.state_id != row.state_id {
            return Err(FastApiError::unhandled());
        }
        if let (Some(kind), Some(id)) = (&grant.entity_type, &grant.entity_id) {
            broad |= kind != "user"
                || !id
                    .parse::<i32>()
                    .is_ok_and(|n| n > 0 && n.to_string() == *id);
            targets.push(Target {
                entity_type: kind.clone(),
                entity_id: id.clone(),
                display_name: grant.entity_display_name.clone().unwrap_or_default(),
            });
        }
    }
    let fingerprint = fingerprint(plugin, row.allow_copy, &targets);
    // Until a successful sweep, and after out-of-band grant replacements,
    // prior direct grants cannot account for all historical installation aliases.
    let needs_sweep = row.recorded != fingerprint;
    Ok(Snapshot {
        namespace: row.catalog_namespace.clone(),
        slug: row.slug.clone(),
        copy: row.allow_copy,
        targets,
        revision: format!("{}:{fingerprint}", row.generation),
        fingerprint,
        broad: broad || needs_sweep,
        needs_sweep,
        state_id: row.state_id,
        generation: row.generation,
    })
}

pub(crate) fn fingerprint(plugin: i64, copy: bool, targets: &[Target]) -> String {
    let mut ids: Vec<_> = targets
        .iter()
        .map(|t| (t.entity_type.as_str(), t.entity_id.as_str()))
        .collect();
    ids.sort_unstable();
    let mut digest = Sha256::new();
    digest.update(plugin.to_be_bytes());
    digest.update([u8::from(copy && !ids.is_empty())]);
    for (kind, id) in ids {
        for field in [kind, id] {
            digest.update((field.len() as u64).to_be_bytes());
            digest.update(field.as_bytes());
        }
    }
    format!("{:x}", digest.finalize())
}

async fn insert_state<T: MysqlTransaction>(
    tx: &mut T,
    plugin: i64,
    owner: i64,
    generation: i64,
    token: String,
) -> Result<(), FastApiError> {
    tx.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES \
        (?,'PluginAccessState','plugin-access',?,JSON_OBJECT('spec',JSON_OBJECT('generation',?,'revision',?)),1,NOW(),NOW())",
        (owner,plugin.to_string(),generation,token)).await.map_err(db_error)?;
    Ok(())
}

pub(super) async fn initialize<T: MysqlTransaction>(
    tx: &mut T,
    plugin: i64,
    owner: i64,
    access: Option<&Access>,
) -> Result<(), FastApiError> {
    let token = match access {
        Some(a) => fingerprint(plugin, a.allow_copy, &a.targets),
        None => fingerprint(plugin, false, &[]),
    };
    insert_state(tx, plugin, owner, 0, token).await
}

impl Access {
    pub fn is_empty(&self) -> bool {
        self.targets.is_empty()
    }

    pub fn ids(&self, kind: &str) -> impl Iterator<Item = &str> {
        self.targets
            .iter()
            .filter(move |t| t.entity_type == kind)
            .map(|t| t.entity_id.as_str())
    }

    pub fn includes_namespace(&self, name: &str) -> bool {
        self.namespace_names.contains(name)
            || name
                .match_indices('/')
                .any(|(i, _)| self.namespace_names.contains(&name[..i]))
    }

    pub fn has_namespaces(&self) -> bool {
        !self.namespace_names.is_empty()
    }

    pub async fn save<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        plugin: i64,
        owner: i64,
        before: &Snapshot,
    ) -> Result<(), FastApiError> {
        let token = fingerprint(plugin, self.allow_copy, &self.targets);
        let changed = before.fingerprint != token;
        if changed {
            self.replace(tx, plugin, owner).await?;
        }
        if before.copy != self.allow_copy {
            tx.execute(
                "UPDATE plugins SET allow_copy=?,updated_at=NOW(6) WHERE id=?",
                (self.allow_copy, plugin),
            )
            .await
            .map_err(db_error)?;
        }
        if !changed && !before.needs_sweep {
            return Ok(());
        }
        let generation = before.generation + i64::from(changed);

        if let Some(id) = before.state_id {
            let result=tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.generation',?,'$.spec.revision',?),updated_at=NOW() \
                WHERE id=? AND user_id=? AND kind='PluginAccessState' AND namespace='plugin-access' AND name=? AND is_active=true",
                (generation,token,id,owner,plugin.to_string())).await.map_err(db_error)?;
            if result.rows_affected != 1 {
                return Err(FastApiError::unhandled());
            }
        } else {
            insert_state(tx, plugin, owner, generation, token).await?;
        }
        Ok(())
    }

    async fn replace<T: MysqlTransaction>(
        &self,
        tx: &mut T,
        plugin: i64,
        owner: i64,
    ) -> Result<(), FastApiError> {
        tx.execute(
            "DELETE FROM resource_members WHERE resource_type IN ('Plugin','PLUGIN') AND resource_id=?",
            (plugin,),
        ).await.map_err(db_error)?;
        // Keep the number of bound parameters below MySQL's statement limit.
        for batch in self.targets.chunks(1000) {
            let values = vec![
                "('Plugin',?,?,?,?,?,'Reporter','approved',?,0,?,NOW(),0,UTC_TIMESTAMP(),NOW(),NOW())";
                batch.len()
            ]
            .join(",");
            let mut args = Vec::with_capacity(batch.len() * 7);
            for t in batch {
                let uid = if t.entity_type == "user" {
                    t.entity_id
                        .parse::<i64>()
                        .map_err(|_| invalid("Invalid plugin share user"))?
                } else {
                    0
                };
                args.extend([
                    Int(plugin),
                    Str(t.entity_type.clone()),
                    Str(t.entity_id.clone()),
                    Str(t.display_name.clone()),
                    Int(uid),
                    Int(owner),
                    Int(owner),
                ]);
            }
            tx.execute(format!(
                "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
                 entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
                 reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) \
                 VALUES {values}"),args).await.map_err(db_error)?;
        }
        Ok(())
    }
}

fn numeric_id(value: &str, error: &'static str) -> Result<i64, FastApiError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| invalid(error))
}

const BAD_USER: &str = "Invalid plugin share user";
const BAD_GROUP: &str = "Invalid plugin share department";

pub async fn validate<T: MysqlTransaction>(
    tx: &mut T,
    resolvers: &EntityResolvers,
    owner: i64,
    raw: &[Target],
    copy: bool,
) -> Result<Access, FastApiError> {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    let mut users = Vec::new();
    let mut groups = Vec::new();
    for mut t in raw.iter().cloned() {
        if t.entity_id.is_empty() || t.entity_id.chars().count() > 100 {
            return Err(invalid("Invalid plugin share target"));
        }
        let id = match t.entity_type.as_str() {
            "user" => {
                let id = numeric_id(&t.entity_id, BAD_USER)?;
                if id == owner {
                    continue;
                }
                Some(id)
            }
            "namespace" => Some(numeric_id(&t.entity_id, BAD_GROUP)?),
            "org_department" if resolvers.contains("org_department") => {
                t.entity_id = t.entity_id.trim().to_owned();
                t.display_name = t.display_name.trim().to_owned();
                if t.entity_id.is_empty()
                    || t.display_name.is_empty()
                    || t.display_name.chars().count() > 100
                {
                    return Err(invalid(BAD_GROUP));
                }
                None
            }
            _ => return Err(invalid("Invalid plugin share target")),
        };
        if let Some(id) = id {
            t.entity_id = id.to_string();
        }
        if !seen.insert((t.entity_type.clone(), t.entity_id.clone())) {
            continue;
        }
        if let Some(id) = id {
            if t.entity_type == "user" {
                users.push(id);
            } else {
                groups.push(id);
            }
        }
        targets.push(t);
    }
    let mut access = Access {
        allow_copy: copy && !targets.is_empty(),
        targets,
        namespace_names: HashSet::new(),
    };
    resolve_names(tx, owner, &mut access, &users, &groups).await?;
    Ok(access)
}

async fn resolve_names<T: MysqlTransaction>(
    tx: &mut T,
    owner: i64,
    access: &mut Access,
    users: &[i64],
    groups: &[i64],
) -> Result<(), FastApiError> {
    let mut names = HashMap::new();
    for ids in users.chunks(1000) {
        let (filter, args) = id_in_clause("id", ids);
        let rows: Vec<(i64, String)> = tx
            .fetch_all(
                format!("SELECT id,user_name FROM users WHERE is_active=true AND {filter}"),
                args,
            )
            .await
            .map_err(db_error)?;
        if rows.len() != ids.len() {
            return Err(invalid(BAD_USER));
        }
        names.extend(
            rows.into_iter()
                .map(|(id, name)| ((true, id.to_string()), name)),
        );
    }
    for ids in groups.chunks(1000) {
        let (filter, mut args) = id_in_clause("n.id", ids);
        args.splice(..0, [Int(owner), Str(owner.to_string())]);
        let rows: Vec<(i64, String, String, bool)> = tx
            .fetch_all(
                format!(
                    "SELECT n.id,n.name,COALESCE(NULLIF(n.display_name,''),n.name), \
             (n.owner_user_id=? OR EXISTS(SELECT 1 FROM resource_members m \
              WHERE m.resource_type IN ('Namespace','NAMESPACE') AND m.resource_id=n.id \
              AND m.entity_type='user' AND m.entity_id=? AND m.status IN ('approved','APPROVED'))) \
             FROM namespace n WHERE n.is_active=true AND {filter}"
                ),
                args,
            )
            .await
            .map_err(db_error)?;
        if rows.len() != ids.len() {
            return Err(invalid(BAD_GROUP));
        }
        for (id, path, name, allowed) in rows {
            if !allowed {
                return Err(FastApiError::detail(
                    StatusCode::FORBIDDEN,
                    "Department is not accessible",
                ));
            }
            access.namespace_names.insert(path);
            names.insert((false, id.to_string()), name);
        }
    }
    for target in &mut access.targets {
        if target.entity_type != "org_department" {
            target.display_name = names
                .remove(&(target.entity_type == "user", target.entity_id.clone()))
                .ok_or_else(|| invalid("Invalid plugin share target"))?;
        }
    }
    Ok(())
}

// Revalidate after package scanning, before replacing any grants in the publishing transaction.
pub(super) async fn apply<T: MysqlTransaction>(
    tx: &mut T,
    resolvers: &EntityResolvers,
    plugin: i64,
    owner: i64,
    pending: &serde_json::Value,
) -> Result<Access, FastApiError> {
    let access: Access = serde_json::from_value(pending.clone())
        .map_err(|_| invalid("Invalid pending plugin access"))?;
    if access.targets.is_empty() {
        tx.execute("UPDATE plugins SET allow_copy=false WHERE id=?", (plugin,))
            .await
            .map_err(db_error)?;
        return Ok(access);
    }
    let access = validate(tx, resolvers, owner, &access.targets, access.allow_copy).await?;
    access.replace(tx, plugin, owner).await?;
    tx.execute(
        "UPDATE plugins SET visibility='personal',allow_copy=?,updated_at=NOW() WHERE id=?",
        (access.allow_copy, plugin),
    )
    .await
    .map_err(db_error)?;
    Ok(access)
}

#[cfg(test)]
mod tests {
    use super::super::private_install::{check_access, reclaim};
    use super::*;
    use crate::transaction_outcome::{Completion, run};
    use serde_json::json;

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL"]
    async fn personal_share_revalidates_before_replacing_grants() {
        let addr: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .unwrap()
            .parse()
            .unwrap();
        assert!(addr.ip().is_loopback());
        let db = brz_mysql::MysqlService::connect(&format!(
            "mysql://root@{addr}/mysql?ssl-mode=disabled"
        ))
        .await
        .unwrap();
        let resolvers = EntityResolvers::public(db.clone());
        run(
            &db,
            async |tx| verify(tx, &resolvers).await,
            FastApiError::internal,
        )
        .await
        .unwrap();
    }

    async fn verify(
        tx: &mut brz_mysql::MysqlTransactionService,
        resolvers: &EntityResolvers,
    ) -> Result<Completion<()>, FastApiError> {
        for sql in [
            "CREATE TEMPORARY TABLE plugin_releases(id BIGINT PRIMARY KEY,plugin_id BIGINT,created_by_user_id BIGINT,status TEXT,scan_report_json JSON,storage_key VARCHAR(250))",
            "CREATE TEMPORARY TABLE plugin_submissions(release_id BIGINT PRIMARY KEY,plugin_id BIGINT,submitter_user_id BIGINT,purpose TEXT,status TEXT,submitted_at DATETIME)",
            "INSERT INTO plugin_submissions VALUES(20,9,1,'restricted_share','uploading',NOW())",
            "CREATE TEMPORARY TABLE users(id BIGINT,user_name TEXT,is_active BOOL)",
            "CREATE TEMPORARY TABLE namespace(id BIGINT,name TEXT,display_name TEXT,owner_user_id BIGINT,is_active BOOL)",
            "CREATE TEMPORARY TABLE plugins(id BIGINT,allow_copy BOOL,visibility TEXT,updated_at DATETIME,status TEXT,slug TEXT,catalog_namespace TEXT,owner_user_id INT)",
            "CREATE TEMPORARY TABLE kinds(id INT AUTO_INCREMENT PRIMARY KEY,user_id INT,kind TEXT,name TEXT,namespace TEXT,json JSON,is_active BOOL,created_at DATETIME,updated_at DATETIME)",
            "CREATE TEMPORARY TABLE resource_members(id BIGINT AUTO_INCREMENT PRIMARY KEY,resource_type TEXT,resource_id BIGINT,entity_type TEXT,entity_id TEXT,entity_display_name TEXT,user_id BIGINT,`role` TEXT,status TEXT,invited_by_user_id BIGINT,share_link_id BIGINT,reviewed_by_user_id BIGINT,reviewed_at DATETIME,copied_resource_id BIGINT,requested_at DATETIME,created_at DATETIME,updated_at DATETIME)",
            "INSERT INTO users VALUES(2,'recipient',true)",
            "INSERT INTO namespace VALUES(10,'group','',1,true),(11,'private','',3,true)",
            "INSERT INTO plugins VALUES(9,false,'personal',NOW(),'published','one','personal/1',1)",
        ] {
            tx.execute(sql, ()).await.unwrap();
        }
        let legacy = snapshot(&mut &mut *tx, 1, 9).await?;
        assert!(legacy.needs_sweep && legacy.targets.is_empty());
        check_access(tx, 9, 1).await?;
        tx.execute("INSERT INTO plugin_releases VALUES (20,9,1,'processing',JSON_OBJECT('pendingAccess',JSON_OBJECT('allowCopy',true)),'plugins/staging/20/fixture.zip')",()).await.unwrap();
        assert!(check_access(tx, 9, 1).await.is_err());
        assert!(!reclaim(tx, 9, 20, 1).await?);
        tx.execute("UPDATE plugin_submissions SET status='rejected'", ())
            .await
            .unwrap();
        assert!(!reclaim(tx, 9, 20, 2).await?);
        assert!(reclaim(tx, 9, 20, 1).await?);
        check_access(tx, 9, 1).await?;
        tx.execute("INSERT INTO plugin_releases VALUES (21,9,1,'processing',JSON_OBJECT('pendingAccess',JSON_OBJECT()),'plugins/staging/21/upload.zip')",()).await.unwrap();
        tx.execute("INSERT INTO plugin_submissions VALUES(21,9,1,'restricted_share','uploading',NOW()-INTERVAL 1 DAY)",()).await.unwrap();
        assert!(check_access(tx, 9, 2).await.is_err());
        assert_eq!(
            check_access(tx, 9, 1).await?,
            ["plugins/staging/21/upload.zip"]
        );
        assert!(check_access(tx, 9, 1).await?.is_empty());
        let raw: Vec<Target> = serde_json::from_value(json!([
          {"entityType":"user","entityId":"1"},
          {"entityType":"user","entityId":"2","displayName":"spoof"},
          {"entityType":"user","entityId":"2"},
          {"entityType":"namespace","entityId":"10"},
        ]))
        .unwrap();
        let single = json!(validate(tx, resolvers, 1, &raw[1..2], false).await?);
        let shared = apply(tx, resolvers, 9, 1, &single).await?;
        initialize(tx, 9, 1, Some(&shared)).await?;
        let fresh = snapshot(&mut &mut *tx, 1, 9).await?;
        assert!(!fresh.broad);
        assert_eq!(fresh.targets.len(), 1);
        assert!(check_access(tx, 9, 1).await.is_err());
        let result: (String, bool) = tx.fetch_one("SELECT m.entity_display_name,p.allow_copy FROM plugins p JOIN resource_members m ON m.resource_id=p.id WHERE p.id=9",()).await.unwrap();
        assert_eq!(result, ("recipient".into(), false));
        let pending = json!(validate(tx, resolvers, 1, &raw, true).await?);
        assert_eq!(pending["targets"].as_array().unwrap().len(), 2);
        assert_eq!(pending["targets"][0]["displayName"], "recipient");
        apply(tx, resolvers, 9, 1, &pending).await?;
        let forbidden =
            json!({"targets":[{"entityType":"namespace","entityId":"11"}],"allowCopy":false});
        assert!(apply(tx, resolvers, 9, 1, &forbidden).await.is_err());
        let unregistered = json!({"targets":[{"entityType":"org_department","entityId":"eng","displayName":"Engineering"}],"allowCopy":false});
        assert!(apply(tx, resolvers, 9, 1, &unregistered).await.is_err());
        tx.execute("UPDATE users SET is_active=false", ())
            .await
            .unwrap();
        assert!(apply(tx, resolvers, 9, 1, &pending).await.is_err());
        let grants: Vec<(String, i64)> = tx
            .fetch_all(
                "SELECT entity_id,user_id FROM resource_members WHERE resource_id=9 ORDER BY id",
                (),
            )
            .await
            .unwrap();
        assert_eq!(grants, vec![("2".into(), 2), ("10".into(), 0)]);
        let (copy,): (bool,) = tx
            .fetch_one("SELECT allow_copy FROM plugins WHERE id=9", ())
            .await
            .unwrap();
        assert!(copy);
        Ok(Completion::Rollback(()))
    }
}
