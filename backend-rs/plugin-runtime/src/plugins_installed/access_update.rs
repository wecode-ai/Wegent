// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Change grants and retire revoked installations in the same transaction.
use crate::plugins_installed::write_coordination::{
    OPERATION_BUDGET, PluginWriteLease, complete_plugin_write, coordination_error, http_error,
};
use crate::{
    PluginState,
    auth::SessionUser,
    http_compat::FastApiError,
    plugins_marketplace::{
        PluginAccess,
        grants::{self, Target},
        plugin_access,
    },
    sql_support::{
        StatementArg::{Int, Str},
        id_in_clause,
    },
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{
    MysqlIsolationLevel, MysqlTransaction, MysqlTransactionOptions, MysqlTransactionService,
};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use std::collections::BTreeMap;
use tokio::time::{Instant, timeout_at};

use wegent_backend_persistence::transaction_outcome::{self, Completion};
#[path = "access_revocation.rs"]
mod revocation;
type Lease<'a> = PluginWriteLease<'a, brz_redis::RedisService>;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Private,
    Restricted,
}
#[derive(Deserialize)]
struct Update {
    #[serde(default, rename = "allowCopy")]
    allow_copy: bool,
    #[serde(default, rename = "expectedAccessRevision")]
    expected_revision: Option<String>,
    scope: Scope,
    #[serde(default)]
    targets: Vec<Target>,
}
fn validate(body: &[u8]) -> Result<Update, FastApiError> {
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid plugin access request",
        )
    };
    let req: Update = serde_json::from_slice(body).map_err(|_| invalid())?;
    if matches!(req.scope, Scope::Restricted) {
        if req.targets.is_empty() {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Restricted sharing requires at least one member or department",
            ));
        }
        if req.targets.iter().any(|t| {
            t.entity_id.is_empty()
                || t.entity_id.chars().count() > 100
                || !matches!(
                    t.entity_type.as_str(),
                    "user" | "org_department" | "namespace"
                )
        }) {
            return Err(invalid());
        }
    }
    Ok(req)
}

enum Phase {
    Check(Vec<i64>, Vec<String>),
    Done(Vec<(i64, i64)>),
}

struct Edit<'a> {
    owner: i64,
    plugin: i64,
    req: &'a Update,
    prior: Option<String>,
    history: Vec<i64>,
    membership: BTreeMap<i64, bool>,
    directory_deadline: Instant,
}

impl Edit<'_> {
    async fn validate_access(
        &self,
        tx: &mut MysqlTransactionService,
        state: &PluginState,
        preflight: Option<grants::Snapshot>,
    ) -> Result<(grants::Snapshot, grants::Access), FastApiError> {
        let (owner, plugin, req) = (self.owner, self.plugin, self.req);
        let current = if let Some(snapshot) = preflight {
            snapshot
        } else {
            let locked: Option<(i64,)> = tx
                .fetch_optional(
                    "SELECT id FROM plugins WHERE id=? AND owner_user_id=? FOR UPDATE",
                    (plugin, owner),
                )
                .await
                .map_err(db_error)?;
            locked.ok_or_else(|| FastApiError::not_found("Owned plugin not found"))?;
            grants::snapshot(&mut &mut *tx, owner, plugin).await?
        };
        if req
            .expected_revision
            .as_ref()
            .is_some_and(|expected| expected != &current.revision)
        {
            return Err(FastApiError::json_body(
                StatusCode::CONFLICT,
                serde_json::json!({
                    "detail":{"code":"PLUGIN_ACCESS_CHANGED","message":"Sharing settings changed. Reopen the dialog to review them."}
                }),
            ));
        }
        if self
            .prior
            .as_ref()
            .is_some_and(|prior| prior != &current.revision)
        {
            return Err(http_error(coordination_error("plugin_write_conflict")));
        }
        let targets = match req.scope {
            Scope::Private => &[][..],
            Scope::Restricted => &req.targets,
        };
        let access =
            grants::validate(tx, &state.entity_resolvers, owner, targets, req.allow_copy).await?;
        if matches!(req.scope, Scope::Restricted) && access.is_empty() {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Restricted sharing requires at least one member or department",
            ));
        }
        Ok((current, access))
    }

    async fn apply<'a>(
        &mut self,
        tx: &mut MysqlTransactionService,
        state: &'a PluginState,
        held: &mut Vec<Lease<'a>>,
    ) -> Result<Completion<Phase>, FastApiError> {
        let (owner, plugin, req) = (self.owner, self.plugin, self.req);
        // Historical aliases can outlive their direct grants. Discover them
        // before taking the catalog lock, then recheck the audience and rows.
        let initial = if self.prior.is_none() {
            let snapshot = grants::snapshot(&mut &mut *tx, owner, plugin).await?;
            let directory = matches!(req.scope, Scope::Restricted)
                && req
                    .targets
                    .iter()
                    .any(|t| t.entity_type == "org_department");
            (directory || (snapshot.needs_sweep && !snapshot.broad)).then_some(snapshot)
        } else {
            None
        };
        let preflight = initial.is_some();
        let (current, access) = self.validate_access(tx, state, initial).await?;
        let name =
            crate::plugins_installed::auto_update::kind_name(&current.namespace, &current.slug);
        let departments: Vec<_> = access.ids("org_department").map(str::to_owned).collect();
        let (mut rows, mut missing) =
            revocation::candidates(tx, self, &name, &access, &current, preflight)
                .await
                .map_err(http_error)?;
        // End the read transaction before any directory I/O. A concurrent install
        // or lost group grant can introduce a new account on the locked pass.
        if preflight {
            self.prior = Some(current.revision);
            return Ok(Completion::Rollback(Phase::Check(missing, departments)));
        }
        if !departments.is_empty() {
            missing.retain(|user| !self.membership.contains_key(user));
            if !missing.is_empty() {
                return Ok(Completion::Rollback(Phase::Check(missing, departments)));
            }
            rows.retain(|r| self.membership.get(&r.0) == Some(&false));
        }
        let revoked = revocation::stage(tx, state, held, plugin, &rows)
            .await
            .map_err(http_error)?;
        access.save(tx, plugin, owner, &current).await?;
        revocation::verify(held).await.map_err(http_error)?;
        Ok(Completion::Commit(Phase::Done(revoked)))
    }

    async fn run<'a>(
        &mut self,
        app: &'a PluginState,
        held: &mut Vec<Lease<'a>>,
    ) -> Result<Vec<(i64, i64)>, FastApiError> {
        // One initial lookup and at most one supplemental batch. Never reapply writes.
        for pass in 0..=2 {
            let phase = transaction_outcome::run_with_options(
                &app.mysql,
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
                async |tx| self.apply(tx, app, held).await,
                FastApiError::internal,
            )
            .await?;
            match phase {
                Phase::Done(revoked) => return Ok(revoked),
                Phase::Check(users, departments) if pass < 2 => {
                    if users.is_empty() {
                        continue;
                    }
                    let unavailable = || http_error(coordination_error("plugin_write_unavailable"));
                    let results = timeout_at(
                        self.directory_deadline,
                        app.entity_resolvers.revocation_membership(
                            app.redis.as_ref(),
                            &users,
                            "org_department",
                            &departments,
                        ),
                    )
                    .await
                    .map_err(|_| unavailable())?
                    .map_err(|_| unavailable())?;
                    for user in users {
                        self.membership
                            .insert(user, *results.get(&user).ok_or_else(unavailable)?);
                    }
                }
                _ => break,
            }
        }
        Err(http_error(coordination_error("plugin_write_conflict")))
    }
}

fn db_error(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::internal()
}
#[brz_http_server::put("/api/plugins/marketplace/:plugin_id/access")]
async fn update_marketplace_plugin_access(
    #[inject(state)] state: &PluginState,
    #[auth] user: SessionUser,
    plugin_id: i64,
    #[header("x-request-id")] request_id: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<PluginAccess>, FastApiError> {
    let req = validate(body)?;

    let app = state.clone();
    let owner = i64::from(user.id);
    let count = complete_plugin_write(&state.write_tracker, async move {
        let mut held = Vec::new();
        let result = Edit {
            owner,
            plugin: plugin_id,
            req: &req,
            prior: None,
            history: Vec::new(),
            membership: BTreeMap::new(),
            directory_deadline: Instant::now() + OPERATION_BUDGET,
        }
        .run(&app, &mut held)
        .await;
        stream::iter(held)
            .for_each_concurrent(8, |lease| lease.release())
            .await;
        Ok(result.map(|revoked| {
            let count = revoked.len();
            if count > 0 {
                schedule(app, revoked);
            }
            count
        }))
    })
    .await
    .map_err(http_error)??;
    plugin_access(&state.mysql, owner, plugin_id, count, request_id).await
}

fn schedule(app: PluginState, mut revoked: Vec<(i64, i64)>) {
    // drain processes all pending removals for a single account.
    revoked.dedup_by_key(|row| row.0);
    tokio::spawn(async move {
        let app = &app;
        stream::iter(revoked)
            .for_each_concurrent(4, |(user, id)| async move {
                if super::removal::drain(app, user, id, None, false)
                    .await
                    .is_err()
                {
                    tracing::warn!(user, id, "revoked plugin cleanup deferred to heartbeat");
                }
            })
            .await;
    });
}
#[test]
fn access_update_requires_explicit_scope() {
    assert!(validate(br#"{"scope":"private","targets":[],"allowCopy":false}"#).is_ok());
    assert!(validate(br#"{"scope":"restricted","targets":[]}"#).is_err());
    assert!(validate(br#"{}"#).is_err());
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(p, m)| *p == "/api/plugins/marketplace/:plugin_id/access" && *m & 64 != 0)
    );
}
