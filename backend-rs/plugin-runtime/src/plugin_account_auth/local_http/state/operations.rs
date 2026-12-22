//! Native execution and OAuth leases retain the existing account state machine.
use std::collections::BTreeSet;

use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Accounts {
    installed_plugin_id: i64,
    connector_slug: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Execution {
    installed_plugin_id: i64,
    connector_slug: String,
    account_id: Option<String>,
    connection_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lifecycle {
    installed_plugin_id: i64,
    connector_slug: String,
    action: String,
    connection_id: Option<String>,
    account_id: Option<String>,
    authorization_attempt_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Finish {
    connection_id: String,
    operation_id: String,
    succeeded: bool,
    #[serde(default = "yes")]
    attempted: bool,
    account_id: Option<String>,
    credential: Option<String>,
}
fn yes() -> bool {
    true
}

async fn resolve(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<(Package, Row, String)> {
    let input: Execution = parse(data)?;
    let package = package(
        tx,
        p,
        input.installed_plugin_id,
        &input.connector_slug,
        false,
    )
    .await?;
    let connections = if let Some(name) = &input.connection_id {
        get(tx, p.user_id, "ConnectorConnection", name, true)
            .await?
            .into_iter()
            .collect()
    } else if let Some(account) = &input.account_id {
        let name = credentials::digest(&json!([package.source(), package.slug, account]));
        get(tx, p.user_id, "ConnectorConnection", &name, true)
            .await?
            .into_iter()
            .collect()
    } else {
        rows(tx, p.user_id, "ConnectorConnection").await?
    };
    let mut candidates: Vec<_> = connections
        .into_iter()
        .filter(|r| {
            let s = &r.json["spec"];
            s["installedPluginId"] == input.installed_plugin_id
                && s["connectorSlug"] == input.connector_slug
                && s["status"] == "connected"
                && granted(s, p)
                && input
                    .account_id
                    .as_ref()
                    .is_none_or(|a| s["accountId"] == *a)
        })
        .collect();
    if candidates.is_empty() {
        return Err(fail("plugin_auth_device_not_granted"));
    }
    if candidates.len() != 1 {
        return Err(fail("plugin_auth_account_selection_required"));
    }
    let row = candidates.pop().expect("one connection");
    validate_connection(&package, &row.json["spec"])?;
    let raw = credentials::decrypt(
        &row.json["spec"]["credential"],
        &credentials::context(p.user_id, &row.json["spec"]),
    )?;
    Ok((package, row, raw))
}

pub(super) async fn exchange(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    operation: &str,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    let result = match operation {
        "plugin.auth.recovery" => return recovery(tx, p, data).await,
        "plugin.auth.local_lifecycle" => lifecycle(tx, p, data).await,
        "plugin.auth.oauth.revoke_begin" => revoke_begin(tx, p, data).await,
        "plugin.auth.oauth.revoke_finish" => return revoke_finish(tx, p, data).await,
        "plugin.auth.oauth.finish" => return refresh_finish(tx, p, data).await,
        "plugin.auth.read" => read(tx, p, data).await,
        "plugin.auth.accounts" => accounts(tx, p, data).await,
        "plugin.auth.execute" | "plugin.auth.oauth.begin" => {
            let (package, row, raw) = resolve(tx, p, data).await?;
            if operation == "plugin.auth.execute" {
                return Ok(ExchangeOutcome::Fresh(
                    json!({"package":package.metadata()?,"credential":credentials::business(raw,&row.json["spec"]["credentialType"])?,"connection_id":row.name,"credential_generation":crate::plugin_account_auth::lifecycle_state::generation(&row.json["spec"])}),
                ));
            }
            return refresh_begin(tx, p, &package, &row, raw).await;
        }
        _ => Err(invalid()),
    };
    result.map(ExchangeOutcome::Fresh)
}

async fn recovery(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    use crate::plugin_account_auth::recovery;
    let source = recovery::native_source(&p.thumbprint);
    let (result, replayed) = match data["action"].as_str() {
        Some("pending") => (
            recovery::pending(tx, p.user_id, &source, data)
                .await
                .map_err(credentials::failure)?,
            true,
        ),
        Some("claim") => recovery::claim(tx, p.user_id, &source, data)
            .await
            .map_err(credentials::failure)?,
        Some("finish") => recovery::finish(tx, p.user_id, &source, data)
            .await
            .map_err(credentials::failure)?,
        Some("request") => {
            if !data["connection_id"].is_string() && !data["account_id"].is_string() {
                return Err(fail("plugin_auth_account_selection_required"));
            }
            let target = json!({"installed_plugin_id":data["installed_plugin_id"],"connector_slug":data["connector_slug"],"account_id":data["account_id"],"connection_id":data["connection_id"]});
            let (_, native_row, _) = resolve(tx, p, &target).await?;
            if data["connection_id"].is_string() && data["connection_id"] != native_row.name {
                return Err(fail("plugin_auth_connection_mismatch"));
            }
            let row = crate::device_identity::DeviceKindRow {
                id: native_row.id,
                name: native_row.name,
                json: native_row.json,
            };
            if recovery::superseded(&row.json["spec"], data) {
                return Ok(ExchangeOutcome::Replayed(
                    json!({"state":"completed","connection_id":row.name}),
                ));
            }
            recovery::request(tx, p.user_id, row)
                .await
                .map_err(credentials::failure)?
        }
        _ => return Err(invalid()),
    };
    Ok(if replayed {
        ExchangeOutcome::Replayed(result)
    } else {
        ExchangeOutcome::Fresh(result)
    })
}

async fn accounts(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<Value> {
    let input: Accounts = parse(data)?;
    let package = package(
        tx,
        p,
        input.installed_plugin_id,
        &input.connector_slug,
        false,
    )
    .await?;
    let mut account_ids = BTreeSet::new();
    for row in rows(tx, p.user_id, "ConnectorConnection").await? {
        let s = &row.json["spec"];
        if s["installedPluginId"] != input.installed_plugin_id
            || s["connectorSlug"] != input.connector_slug
            || s["status"] != "connected"
            || s["credential"].is_null()
            || !granted(s, p)
            || validate_connection(&package, s).is_err()
        {
            continue;
        }
        if let Some(account_id) = s["accountId"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            account_ids.insert(account_id.to_owned());
        }
    }
    Ok(json!({"account_ids": account_ids.into_iter().collect::<Vec<_>>()}))
}

async fn read(tx: &mut impl MysqlTransaction, p: &Principal, data: &Value) -> MysqlResult<Value> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Read {
        connection_id: String,
        installed_plugin_id: i64,
        expected_revision: i64,
    }
    let input: Read = parse(data)?;
    let row = get(
        tx,
        p.user_id,
        "ConnectorConnection",
        &input.connection_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_connection_not_found"))?;
    let s = &row.json["spec"];
    require_connected(s)?;
    if !granted(s, p) || s["installedPluginId"] != input.installed_plugin_id {
        return Err(fail("plugin_auth_device_not_granted"));
    }
    if revision(s)? != input.expected_revision {
        return Err(fail("plugin_auth_revision_conflict"));
    }
    let pkg = package(
        tx,
        p,
        input.installed_plugin_id,
        text(s, "connectorSlug")?,
        false,
    )
    .await?;
    validate_connection(&pkg, s)?;
    Ok(
        json!({"credential":credentials::decrypt(&s["credential"],&credentials::context(p.user_id,s))?}),
    )
}

async fn refresh_begin(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    package: &Package,
    row: &Row,
    raw: String,
) -> MysqlResult<ExchangeOutcome> {
    let mut spec = row.json["spec"].clone();
    no_transfer(
        tx,
        p,
        &package.source(),
        &package.slug,
        text(&spec, "accountId")?,
    )
    .await?;
    if spec["credentialType"] != "oauth2"
        || !package.definition["oauth2"]
            .as_array()
            .is_some_and(|v| v.contains(&json!("refresh")))
    {
        return Err(fail("plugin_auth_operation_unsupported"));
    }
    let payload = credentials::token_payload(&raw)?;
    if !credentials::expired(&payload) {
        return Ok(ExchangeOutcome::Replayed(json!({"state":"ready"})));
    }
    let old = &spec["oauthRefresh"];
    if old["state"] == "in_flight" && old["expiresAt"].as_i64().unwrap_or(0) > now() {
        return Err(fail("plugin_auth_refresh_in_progress"));
    }
    if payload["refresh_token"].as_str().is_none_or(str::is_empty)
        || matches!(old["state"].as_str(), Some("in_flight" | "uncertain"))
    {
        let row = crate::device_identity::DeviceKindRow {
            id: row.id,
            name: row.name.clone(),
            json: row.json.clone(),
        };
        let (recovery, replayed) =
            crate::plugin_account_auth::recovery::after_refresh_failure(tx, p.user_id, row)
                .await
                .map_err(credentials::failure)?;
        return Ok(ExchangeOutcome::CommittedRefusal {
            code: "plugin_auth_reconnect_required",
            body: json!({"recovery":recovery}),
            replayed,
        });
    }
    let id = nonce()?;
    spec["oauthRefresh"] =
        json!({"id":id,"state":"in_flight","localPrincipal":p.thumbprint,"expiresAt":now()+90});
    save(
        tx,
        p.user_id,
        "ConnectorConnection",
        &row.name,
        Some(row),
        spec,
        true,
    )
    .await?;
    Ok(ExchangeOutcome::Fresh(
        json!({"state":"claimed","operation_id":id,"connection_id":row.name,"package":package.metadata()?,"credential":raw}),
    ))
}

async fn refresh_finish(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    let input: Finish = parse(data)?;
    if input.succeeded
        && (!input.attempted || input.credential.is_none() || input.account_id.is_none())
        || !input.succeeded && (input.credential.is_some() || input.account_id.is_some())
    {
        return Err(invalid());
    }
    let row = get(
        tx,
        p.user_id,
        "ConnectorConnection",
        &input.connection_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_connection_not_found"))?;
    let mut spec = row.json["spec"].clone();
    let op = spec["oauthRefresh"].clone();
    if op["id"] != input.operation_id || op["localPrincipal"] != p.thumbprint {
        return Err(fail("plugin_auth_operation_mismatch"));
    }
    if op["state"] == "finished" {
        return Ok(ExchangeOutcome::Refresh(
            crate::plugin_account_auth::oauth_refresh::finished(&spec, true),
        ));
    }
    if op["state"] == "cancelled" && !input.succeeded && !input.attempted {
        return Ok(ExchangeOutcome::Refresh(
            crate::plugin_account_auth::oauth_refresh::finished(&spec, true),
        ));
    }
    if op["state"] == "uncertain" && !input.succeeded && input.attempted {
        return Ok(ExchangeOutcome::Refresh(
            crate::plugin_account_auth::oauth_refresh::finished(&spec, true),
        ));
    }
    let mut revoke = spec["oauthRevocation"].clone();
    let revoking = spec["status"] == "disconnected"
        && matches!(revoke["state"].as_str(), Some("pending" | "attention"))
        && revoke["refreshOperation"] == input.operation_id;
    if !revoking {
        require_connected(&spec)?;
        if !granted(&spec, p) {
            return Err(fail("plugin_auth_device_not_granted"));
        }
        let pkg = package(
            tx,
            p,
            spec["installedPluginId"].as_i64().ok_or_else(invalid)?,
            text(&spec, "connectorSlug")?,
            false,
        )
        .await?;
        validate_connection(&pkg, &spec)?;
    }
    if op["state"] != "in_flight" || !revoking && op["expiresAt"].as_i64().unwrap_or(0) <= now() {
        return Err(fail("plugin_auth_reconnect_required"));
    }
    if input.succeeded {
        let raw = input.credential.as_deref().expect("validated result");
        let payload = credentials::token_payload(raw)?;
        if spec["accountId"] != input.account_id.as_deref().unwrap_or_default()
            || credentials::expired(&payload)
            || payload.get("expires_at").is_none()
            || payload["refresh_token"].as_str().is_none_or(str::is_empty)
        {
            return Err(fail("plugin_auth_invalid_refresh_result"));
        }
        let encrypted = credentials::encrypt(raw, &credentials::context(p.user_id, &spec))?;
        if revoking {
            revoke["credential"] = encrypted;
        } else {
            let previous = spec.clone();
            crate::plugin_account_auth::lifecycle_state::replaced(&mut spec, &previous, raw, None);
            spec["credential"] = encrypted;
        }
    }
    if revoking {
        let known = input.succeeded || !input.attempted;
        revoke["state"] = json!(if known { "pending" } else { "attention" });
        revoke["waitUntil"] = json!(0);
        revoke["refreshOperation"] = if known {
            Value::Null
        } else {
            json!(input.operation_id)
        };
        spec["oauthRevocation"] = revoke;
    }
    spec["oauthRefresh"]["state"] = json!(if input.succeeded {
        "finished"
    } else if input.attempted {
        "uncertain"
    } else {
        "cancelled"
    });
    save(
        tx,
        p.user_id,
        "ConnectorConnection",
        &row.name,
        Some(&row),
        spec.clone(),
        true,
    )
    .await?;
    Ok(ExchangeOutcome::Refresh(
        crate::plugin_account_auth::oauth_refresh::finished(&spec, false),
    ))
}

async fn lifecycle(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<Value> {
    let input: Lifecycle = parse(data)?;
    let pkg = package(
        tx,
        p,
        input.installed_plugin_id,
        &input.connector_slug,
        input.action == "logout",
    )
    .await?;
    let old = local_policy(tx, p, &pkg).await?;
    let mut policy = old
        .as_ref()
        .map(|r| r.json["spec"].clone())
        .unwrap_or(json!({"enabled":true}));
    match input.action.as_str() {
        "status" => {
            let connections = lifecycle_connections_target(tx, p, &pkg, &input).await?;
            if policy["enabled"] == false {
                return Ok(crate::plugin_account_auth::lifecycle_state::disabled(
                    "plugin_auth_sync_disabled",
                ));
            }
            if connections
                .iter()
                .filter(|row| {
                    row.json["spec"]["status"] == "connected" && granted(&row.json["spec"], p)
                })
                .take(2)
                .count()
                > 1
            {
                return Ok(
                    json!({"status":"error","managedState":"unavailable","probeOutcome":"confirmed","reasonCode":"plugin_auth_account_selection_required","actionScope":"managed"}),
                );
            }
            for row in &connections {
                let spec = &row.json["spec"];
                if spec["status"] == "connected" && granted(spec, p) {
                    validate_connection(&pkg, spec)?;
                    return crate::plugin_account_auth::lifecycle_state::projected_current(
                        p.user_id,
                        spec,
                        &row.name,
                        now() as f64,
                    )
                    .map_err(credentials::failure);
                }
            }
            if !connections.is_empty() {
                let disconnected = connections
                    .iter()
                    .any(|row| row.json["spec"]["status"] == "disconnected");
                return Ok(crate::plugin_account_auth::lifecycle_state::disabled(
                    if disconnected {
                        "plugin_auth_disconnected"
                    } else {
                        "plugin_auth_device_not_granted"
                    },
                ));
            }
            Ok(json!({"status":Value::Null}))
        }
        "login" => {
            if input
                .authorization_attempt_id
                .as_ref()
                .is_some_and(|id| !crate::plugin_account_auth::hex64(Some(&json!(id))))
            {
                return Err(invalid());
            }
            let selected = if input.connection_id.is_some() {
                lifecycle_connections_target(tx, p, &pkg, &input).await?
            } else {
                Vec::new()
            };
            if input.connection_id.is_some() && selected.is_empty() {
                return Err(fail("plugin_auth_connection_not_found"));
            }
            let expected = input.account_id.clone().or_else(|| {
                (input.connection_id.is_some() && selected.len() == 1)
                    .then(|| {
                        selected.first().and_then(|row| {
                            row.json["spec"]["accountId"].as_str().map(str::to_owned)
                        })
                    })
                    .flatten()
            });
            if let Some(attempt) = &input.authorization_attempt_id {
                if policy["lastNativeAuthorizationAttempts"][&p.thumbprint] == *attempt {
                    if policy["enabled"] == false
                        || policy["pendingNativeLoginTargets"][&p.thumbprint]["authorization_attempt_id"]
                            != *attempt
                    {
                        return Err(fail("plugin_auth_migration_expired"));
                    }
                    let pending = &policy["pendingNativeLoginTargets"][&p.thumbprint];
                    if pending["account_id"] != json!(expected)
                        || pending["connection_id"] != json!(input.connection_id)
                    {
                        return Err(fail("plugin_auth_account_mismatch"));
                    }
                    return Ok(json!({"status":"ok"}));
                }
                if !policy["lastNativeAuthorizationAttempts"].is_object() {
                    policy["lastNativeAuthorizationAttempts"] = json!({});
                }
                crate::plugin_account_auth::login_attempts::reserve(
                    tx,
                    p.user_id,
                    &pkg.source(),
                    &pkg.slug,
                    &json!({"kind":"native","id":p.thumbprint}),
                    attempt,
                )
                .await
                .map_err(credentials::failure)?;
                policy["lastNativeAuthorizationAttempts"][&p.thumbprint] = json!(attempt);
            }
            policy["enabled"] = json!(true);
            if !policy["pendingNativeLogins"].is_object() {
                policy["pendingNativeLogins"] = json!({});
            }
            policy["pendingNativeLogins"][&p.thumbprint] = json!(nonce()?);
            if !policy["pendingNativeLoginTargets"].is_object() {
                policy["pendingNativeLoginTargets"] = json!({});
            }
            policy["pendingNativeLoginTargets"][&p.thumbprint] = json!({"account_id":expected,"connection_id":input.connection_id,"authorization_attempt_id":input.authorization_attempt_id});
            save(
                tx,
                p.user_id,
                "ConnectorLocalAuthPolicy",
                &policy_name(&pkg),
                old.as_ref(),
                policy,
                true,
            )
            .await?;
            Ok(json!({"status":"ok"}))
        }
        "logout" => {
            let connections = lifecycle_connections(tx, p, &pkg).await?;
            for transfer in rows(tx, p.user_id, "ConnectorTransfer").await? {
                if transfer.json["spec"]["source_identity"] == pkg.source()
                    && transfer.json["spec"]["connector_slug"] == pkg.slug
                {
                    return Err(fail("plugin_auth_transfer_pending"));
                }
            }
            policy["enabled"] = json!(false);
            policy["pendingLogins"] = json!({});
            policy["pendingNativeLogins"] = json!({});
            policy["pendingNativeLoginTargets"] = json!({});
            save(
                tx,
                p.user_id,
                "ConnectorLocalAuthPolicy",
                &policy_name(&pkg),
                old.as_ref(),
                policy,
                true,
            )
            .await?;
            for intent in rows(tx, p.user_id, "ConnectorMigration").await? {
                if intent.json["spec"]["source_identity"] == pkg.source()
                    && intent.json["spec"]["connector_slug"] == pkg.slug
                {
                    save(
                        tx,
                        p.user_id,
                        "ConnectorMigration",
                        &intent.name,
                        Some(&intent),
                        intent.json["spec"].clone(),
                        false,
                    )
                    .await?;
                }
            }
            for row in connections {
                disconnect(tx, p, &row).await?;
            }
            Ok(json!({"status":"ok"}))
        }
        _ => Err(invalid()),
    }
}

async fn lifecycle_connections_target(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
    input: &Lifecycle,
) -> MysqlResult<Vec<Row>> {
    let name = input.connection_id.clone().or_else(|| {
        input
            .account_id
            .as_ref()
            .map(|account| credentials::digest(&json!([pkg.source(), pkg.slug, account])))
    });
    let Some(name) = name else {
        return lifecycle_connections(tx, p, pkg).await;
    };
    let row = get(tx, p.user_id, "ConnectorConnection", &name, true).await?;
    let Some(row) = row else { return Ok(vec![]) };
    let spec = &row.json["spec"];
    if spec["installedPluginId"] != pkg.id
        || spec["sourceIdentity"] != pkg.source()
        || spec["connectorSlug"] != pkg.slug
        || input
            .account_id
            .as_ref()
            .is_some_and(|account| spec["accountId"] != *account)
    {
        return Err(fail("plugin_auth_account_mismatch"));
    }
    Ok(vec![row])
}

async fn lifecycle_connections(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
) -> MysqlResult<Vec<Row>> {
    let source = pkg.source();
    Ok(rows(tx, p.user_id, "ConnectorConnection")
        .await?
        .into_iter()
        .filter(|row| {
            row.json["spec"]["sourceIdentity"] == source
                && row.json["spec"]["connectorSlug"] == pkg.slug
        })
        .collect())
}

async fn disconnect(tx: &mut impl MysqlTransaction, p: &Principal, row: &Row) -> MysqlResult<()> {
    let mut s = row.json["spec"].clone();
    crate::plugin_account_auth::recovery::retire_pending(tx, p.user_id, &s)
        .await
        .map_err(credentials::failure)?;
    if s["authRecovery"].is_object() {
        s["authRecovery"]["state"] = json!("cancelled");
    }
    if s["status"] == "connected" && s["credentialType"] == "oauth2" {
        if s["authDefinition"]["oauth2"]
            .as_array()
            .is_some_and(|v| v.contains(&json!("revoke")))
        {
            let refresh = &s["oauthRefresh"];
            s["oauthRevocation"] = json!({"state":if refresh["state"]=="uncertain"{"attention"}else{"pending"},"credential":s["credential"],"devices":s["deviceGrants"],"localPrincipals":s["localGrants"],"attempts":0,"nextAttemptAt":now(),"refreshOperation":if matches!(refresh["state"].as_str(),Some("in_flight"|"uncertain")){refresh["id"].clone()}else{Value::Null},"waitUntil":if refresh["state"]=="in_flight"{refresh["expiresAt"].clone()}else{json!(0)}});
        } else {
            s["oauthRevocation"] = json!({"state":"unsupported"});
        }
    }
    s["status"] = json!("disconnected");
    s["credential"] = Value::Null;
    s["deviceGrants"] = json!({});
    s["localGrants"] = json!({});
    save(
        tx,
        p.user_id,
        "ConnectorConnection",
        &row.name,
        Some(row),
        s,
        true,
    )
    .await
}

fn revoke_due(spec: &Value, p: &Principal) -> bool {
    let job = &spec["oauthRevocation"];
    spec["status"] == "disconnected"
        && job["localPrincipals"][&p.thumbprint] == true
        && job["waitUntil"].as_i64().unwrap_or(0) <= now()
        && (job["state"] == "pending" && job["nextAttemptAt"].as_i64().unwrap_or(0) <= now()
            || job["state"] == "in_flight" && job["leaseExpiresAt"].as_i64().unwrap_or(0) <= now())
}

const DUE_REVOCATIONS: &str = "FROM kinds
    WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth'
    AND is_active=1 AND id>?
    AND JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.status'))='disconnected'
    AND JSON_CONTAINS(json,'true',CONCAT('$.spec.oauthRevocation.localPrincipals.',JSON_QUOTE(?)))
    AND COALESCE(JSON_EXTRACT(json,'$.spec.oauthRevocation.waitUntil'),0)<=?
    AND ((JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.oauthRevocation.state'))='pending'
          AND COALESCE(JSON_EXTRACT(json,'$.spec.oauthRevocation.nextAttemptAt'),0)<=?)
      OR (JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.oauthRevocation.state'))='in_flight'
          AND COALESCE(JSON_EXTRACT(json,'$.spec.oauthRevocation.leaseExpiresAt'),0)<=?))";

pub(in crate::plugin_account_auth::local_http) async fn pending_revocations(
    mysql: &brz_mysql::MysqlService,
    p: &Principal,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Query {
        #[serde(default)]
        after_id: i64,
    }
    let q: Query = parse(data)?;
    if q.after_id < 0 {
        return Err(invalid());
    }
    // Polling can miss newly disconnected accounts until the next poll.
    // Recheck positive results on the primary before disclosing metadata.
    let timestamp = now();
    let args = (
        p.user_id,
        q.after_id,
        p.thumbprint.as_str(),
        timestamp,
        timestamp,
        timestamp,
    );
    let candidate: Option<i64> = mysql
        .fetch_optional(format!("SELECT id {DUE_REVOCATIONS} LIMIT 1"), args)
        .await?;
    if candidate.is_none() {
        return Ok(ExchangeOutcome::Fresh(
            json!({"revocations": [], "next_cursor": null}),
        ));
    }
    mysql
        .with_transaction(async |tx| {
            let rows = tx
                .fetch_all(
                    format!("SELECT id,name,json,is_active {DUE_REVOCATIONS} ORDER BY id LIMIT 10"),
                    args,
                )
                .await?;
            revocation_page(tx, p, rows).await
        })
        .await
        .map(ExchangeOutcome::Fresh)
}

async fn revocation_page(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    rows: Vec<Row>,
) -> MysqlResult<Value> {
    let mut result = vec![];
    let mut cursor = Value::Null;
    for row in rows {
        if !revoke_due(&row.json["spec"], p) {
            continue;
        }
        let s = &row.json["spec"];
        let metadata = match package(
            tx,
            p,
            s["installedPluginId"].as_i64().ok_or_else(invalid)?,
            text(s, "connectorSlug")?,
            false,
        )
        .await
        {
            Ok(pkg) if validate_connection(&pkg, s).is_ok() => pkg.metadata().ok(),
            _ => None,
        };
        result.push(json!({"connection_id":row.name,"package":metadata}));
        if result.len() == 10 {
            cursor = json!(row.id);
            break;
        }
    }
    Ok(json!({"revocations":result,"next_cursor":cursor}))
}
async fn revoke_begin(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<Value> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Begin {
        connection_id: String,
    }
    let input: Begin = parse(data)?;
    let row = get(
        tx,
        p.user_id,
        "ConnectorConnection",
        &input.connection_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_connection_not_found"))?;
    let mut s = row.json["spec"].clone();
    if !revoke_due(&s, p) {
        return Ok(json!({"state":"unavailable"}));
    }
    let pkg = package(
        tx,
        p,
        s["installedPluginId"].as_i64().ok_or_else(invalid)?,
        text(&s, "connectorSlug")?,
        false,
    )
    .await;
    let pkg = match pkg {
        Ok(pkg) if validate_connection(&pkg, &s).is_ok() && pkg.metadata().is_ok() => pkg,
        _ => {
            s["oauthRevocation"]["state"] = json!("attention");
            save(
                tx,
                p.user_id,
                "ConnectorConnection",
                &row.name,
                Some(&row),
                s,
                true,
            )
            .await?;
            return Ok(json!({"state":"unavailable"}));
        }
    };
    let raw = credentials::decrypt(
        &s["oauthRevocation"]["credential"],
        &credentials::context(p.user_id, &s),
    )?;
    let id = nonce()?;
    s["oauthRevocation"]["state"] = json!("in_flight");
    s["oauthRevocation"]["operationId"] = json!(id);
    s["oauthRevocation"]["localPrincipal"] = json!(p.thumbprint);
    s["oauthRevocation"]["leaseExpiresAt"] = json!(now() + 90);
    save(
        tx,
        p.user_id,
        "ConnectorConnection",
        &row.name,
        Some(&row),
        s,
        true,
    )
    .await?;
    Ok(
        json!({"state":"claimed","connection_id":row.name,"operation_id":id,"package":pkg.metadata()?,"credential":raw}),
    )
}
async fn revoke_finish(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Finish {
        connection_id: String,
        operation_id: String,
        succeeded: bool,
    }
    let input: Finish = parse(data)?;
    let row = get(
        tx,
        p.user_id,
        "ConnectorConnection",
        &input.connection_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_connection_not_found"))?;
    let mut s = row.json["spec"].clone();
    let mut job = s["oauthRevocation"].clone();
    if job["operationId"] != input.operation_id || job["localPrincipal"] != p.thumbprint {
        return Err(fail("plugin_auth_operation_mismatch"));
    }
    if job["state"] == "revoked" {
        return Ok(ExchangeOutcome::Replayed(json!({"state":"revoked"})));
    }
    if job["state"] != "in_flight" {
        return Err(fail("plugin_auth_operation_mismatch"));
    }
    if input.succeeded {
        job = json!({"state":"revoked","operationId":input.operation_id,"localPrincipal":p.thumbprint});
    } else {
        let attempts = job["attempts"].as_u64().unwrap_or(0) + 1;
        job["attempts"] = json!(attempts);
        job["state"] = json!(if attempts >= 5 {
            "attention"
        } else {
            "pending"
        });
        job["nextAttemptAt"] = json!(now() + 600.min(15i64 * 2i64.pow(attempts.min(6) as u32)));
    }
    let result = json!({"state":job["state"]});
    s["oauthRevocation"] = job;
    save(
        tx,
        p.user_id,
        "ConnectorConnection",
        &row.name,
        Some(&row),
        s,
        true,
    )
    .await?;
    Ok(ExchangeOutcome::Fresh(result))
}
