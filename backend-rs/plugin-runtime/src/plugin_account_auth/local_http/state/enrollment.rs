//! Reuse bounded enrollment slots and exclusive-transfer escrow in kinds.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    installed_plugin_id: i64,
    connector_slug: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Automatic {
    installed_plugin_ids: Vec<i64>,
    #[serde(default)]
    prepare_only: bool,
    targets: Option<Vec<Target>>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    migration_id: String,
    account_id: String,
    #[serde(default)]
    account_label: String,
    credential: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Migration {
    migration_id: String,
}

async fn validated(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    row: &Row,
    transfer: bool,
) -> MysqlResult<Package> {
    if !transfer && row.json["spec"]["expires_at"].as_i64().unwrap_or(0) <= now() {
        return Err(fail("plugin_auth_migration_expired"));
    }
    validated_current(tx, p, row, transfer).await
}

async fn validated_current(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    row: &Row,
    transfer: bool,
) -> MysqlResult<Package> {
    let s = &row.json["spec"];
    if s["localPrincipal"] != p.thumbprint {
        return Err(fail("plugin_auth_migration_device_mismatch"));
    }
    if !transfer && !row.is_active {
        return Err(fail("plugin_auth_migration_expired"));
    }
    if !transfer && s["automatic"] == true && !enabled(tx, p).await? {
        return Err(fail("plugin_auth_automation_disabled"));
    }
    let pkg = package(
        tx,
        p,
        s["installed_plugin_id"].as_i64().ok_or_else(invalid)?,
        text(s, "connector_slug")?,
        false,
    )
    .await?;
    if pkg.source() != s["source_identity"] || pkg.definition != s["auth_definition"] {
        return Err(fail("plugin_auth_definition_changed"));
    }
    crate::plugin_account_auth::recovery::validate_intent(tx, p.user_id, s)
        .await
        .map_err(credentials::failure)?;
    if !transfer {
        let policy = local_policy(tx, p, &pkg).await?;
        if policy
            .as_ref()
            .is_some_and(|r| r.json["spec"]["enabled"] == false)
            || policy
                .as_ref()
                .map(|r| r.json["spec"]["pendingNativeLogins"][&p.thumbprint].clone())
                .unwrap_or(Value::Null)
                != if s["recovery_request_id"].is_string() {
                    &s["recovery_policy_login_generation"]
                } else {
                    &s["loginGeneration"]
                }
                .clone()
            || (!s["recovery_request_id"].is_string()
                && policy
                    .as_ref()
                    .map(|r| {
                        r.json["spec"]["pendingNativeLoginTargets"][&p.thumbprint]
                            ["authorization_attempt_id"]
                            .clone()
                    })
                    .unwrap_or(Value::Null)
                    != s["authorization_attempt_id"])
        {
            return Err(fail("plugin_auth_migration_expired"));
        }
    }
    Ok(pkg)
}

pub(super) async fn exchange(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    operation: &str,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    if operation == "plugin.auth.automatic" {
        return automatic(tx, p, parse(data)?)
            .await
            .map(ExchangeOutcome::Fresh);
    }
    if matches!(
        operation,
        "plugin.auth.enroll" | "plugin.auth.transfer.stage"
    ) {
        let input: Enrollment = parse(data)?;
        if input.account_id.is_empty()
            || input.account_id.chars().count() > 256
            || input.account_label.chars().count() > 256
            || input.credential.is_empty()
            || input.credential.len() > 65536
        {
            return Err(invalid());
        }
        return if operation == "plugin.auth.enroll" {
            enroll(tx, p, &input).await
        } else {
            stage(tx, p, &input).await
        };
    }
    if operation == "plugin.auth.transfer.abort" && data["expected_unstaged"] == true {
        if !crate::plugin_account_auth::request_valid(
            crate::plugin_account_auth::TRANSFER_ABORT,
            data,
        ) {
            return Err(invalid());
        }
        return abort_unstaged(tx, p, data).await;
    }
    let input: Migration = parse(data)?;
    if input.migration_id.len() != 64
        || !input
            .migration_id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(invalid());
    }
    if operation == "plugin.auth.prepare" {
        if let Some(row) = get(
            tx,
            p.user_id,
            "ConnectorTransfer",
            &input.migration_id,
            true,
        )
        .await?
        {
            let pkg = validated(tx, p, &row, true).await?;
            return Ok(ExchangeOutcome::Fresh(
                json!({"package":pkg.metadata()?,"operation":"transfer"}),
            ));
        }
        let row = get(
            tx,
            p.user_id,
            "ConnectorMigration",
            &input.migration_id,
            true,
        )
        .await?
        .ok_or_else(|| fail("plugin_auth_migration_expired"))?;
        let pkg = validated(tx, p, &row, false).await?;
        return Ok(ExchangeOutcome::Fresh(
            json!({"package":pkg.metadata()?,"operation":row.json["spec"]["operation"]}),
        ));
    }
    transfer(tx, p, operation, &input.migration_id).await
}

async fn abort_unstaged(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    data: &Value,
) -> MysqlResult<ExchangeOutcome> {
    let id = text(data, "migration_id")?;
    if get(tx, p.user_id, "ConnectorTransfer", id, false)
        .await?
        .is_some()
    {
        return Err(fail("plugin_auth_source_busy"));
    }
    let row = get(tx, p.user_id, "ConnectorMigration", id, false)
        .await?
        .ok_or_else(|| fail("plugin_auth_migration_expired"))?;
    let mut spec = row.json["spec"].clone();
    if spec["operation"] != "export"
        || spec["authorization_attempt_id"] != data["authorization_attempt_id"]
    {
        return Err(fail("plugin_auth_migration_expired"));
    }
    if !row.is_active && spec["state"] == "aborted" {
        validated_current(tx, p, &row, true).await?;
        return Ok(ExchangeOutcome::Replayed(json!({"state":"aborted"})));
    }
    validated(tx, p, &row, false).await?;
    spec["state"] = json!("aborted");
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        id,
        Some(&row),
        spec,
        false,
    )
    .await?;
    Ok(ExchangeOutcome::Fresh(json!({"state":"aborted"})))
}

async fn automatic(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    input: Automatic,
) -> MysqlResult<Value> {
    if input.installed_plugin_ids.len() > 256
        || input.installed_plugin_ids.iter().any(|id| *id <= 0)
    {
        return Err(invalid());
    }
    let key = if input.prepare_only {
        "packages"
    } else {
        "migrations"
    };
    let mut result = vec![];
    let automatic_enabled = enabled(tx, p).await?;
    let transfers = rows(tx, p.user_id, "ConnectorTransfer").await?;
    for id in input.installed_plugin_ids {
        let row:Option<Row>=tx.fetch_optional("SELECT id,name,json,is_active FROM kinds WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND id=? AND is_active=1",(p.user_id,id)).await?;
        let Some(row) = row else {
            continue;
        };
        if row.json["spec"]["enabled"] == false {
            continue;
        }
        let connectors = row.json["spec"]["components"]["connectors"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for c in connectors {
            let Some(slug) = c["slug"].as_str() else {
                continue;
            };
            if !c["accountAuth"].is_object()
                || input.targets.as_ref().is_some_and(|v| {
                    !v.iter()
                        .any(|t| t.installed_plugin_id == id && t.connector_slug == slug)
                })
            {
                continue;
            }
            let pkg = match package(tx, p, id, slug, false).await {
                Ok(pkg) => pkg,
                Err(MysqlError::InvalidQuery { reason }) if reason.starts_with("plugin_auth_") => {
                    continue;
                }
                Err(error) => return Err(error),
            };
            if pkg.metadata().is_err() {
                continue;
            }
            let recovering = transfers.iter().any(|r| {
                r.json["spec"]["installed_plugin_id"] == id
                    && r.json["spec"]["connector_slug"] == slug
                    && r.json["spec"]["localPrincipal"] == p.thumbprint
            });
            let policy = local_policy(tx, p, &pkg).await?;
            if !recovering
                && policy
                    .as_ref()
                    .is_some_and(|r| r.json["spec"]["enabled"] == false)
            {
                continue;
            }
            let generation = policy
                .as_ref()
                .map(|r| r.json["spec"]["pendingNativeLogins"][&p.thumbprint].clone())
                .unwrap_or(Value::Null);
            let expected_account = policy
                .as_ref()
                .map(|row| {
                    row.json["spec"]["pendingNativeLoginTargets"][&p.thumbprint]["account_id"]
                        .clone()
                })
                .unwrap_or(Value::Null);
            let authorization_attempt = policy
                .as_ref()
                .map(|row| {
                    row.json["spec"]["pendingNativeLoginTargets"][&p.thumbprint]
                        ["authorization_attempt_id"]
                        .clone()
                })
                .unwrap_or(Value::Null);
            if !recovering && !automatic_enabled && generation.is_null() {
                continue;
            }
            let source = pkg.source();
            let blocked = rows(tx, p.user_id, "ConnectorConnection")
                .await?
                .iter()
                .any(|r| {
                    let s = &r.json["spec"];
                    s["sourceIdentity"] == source
                        && s["connectorSlug"] == slug
                        && (s["status"] == "disconnected"
                            || !granted(s, p)
                            // Exclusive transfer detaches the local credential.
                            || (pkg.definition["exportMode"] == "exclusive"
                                && s["installedPluginId"] == id
                                && s["authDefinition"] == pkg.definition
                                && require_connected(s).is_ok()))
                });
            if !recovering && blocked && generation.is_null() {
                continue;
            }
            if input.prepare_only {
                result.push(pkg.metadata()?);
            } else {
                let intent = match create_intent(
                    tx,
                    p,
                    &pkg,
                    generation,
                    expected_account,
                    authorization_attempt,
                )
                .await
                {
                    Ok(intent) => intent,
                    Err(MysqlError::InvalidQuery { reason })
                        if reason.starts_with("plugin_auth_") =>
                    {
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                result.push(json!({"id":intent,"installed_plugin_id":id,"connector_slug":slug}));
            }
            if result.len() >= 256 {
                return Ok(json!({key:result}));
            }
        }
    }
    Ok(json!({key:result}))
}
async fn create_intent(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
    generation: Value,
    expected_account: Value,
    authorization_attempt: Value,
) -> MysqlResult<String> {
    let transfers: Vec<_> = rows(tx, p.user_id, "ConnectorTransfer")
        .await?
        .into_iter()
        .filter(|r| {
            r.json["spec"]["installed_plugin_id"] == pkg.id
                && r.json["spec"]["connector_slug"] == pkg.slug
                && r.json["spec"]["localPrincipal"] == p.thumbprint
        })
        .collect();
    if transfers.len() > 1 {
        return Err(fail("plugin_auth_transfer_pending"));
    }
    if let Some(row) = transfers.first() {
        validated(tx, p, row, true).await?;
        return Ok(row.name.clone());
    }
    let slot = all_rows(tx, p.user_id, "ConnectorMigration")
        .await?
        .into_iter()
        .find(|r| {
            let s = &r.json["spec"];
            s["installed_plugin_id"] == pkg.id
                && s["connector_slug"] == pkg.slug
                && s["localPrincipal"] == p.thumbprint
        });
    if let Some(row) = &slot
        && row.json["spec"]["loginGeneration"] == generation
    {
        if row.json["spec"]["operation"] == "authorize"
            && row.json["spec"]["expires_at"].as_i64().unwrap_or(0) <= now()
        {
            return renew_authorization(tx, p, row).await;
        }
        if validated(tx, p, row, false).await.is_ok() {
            return Ok(row.name.clone());
        }
    }
    let name = nonce()?;
    let spec = json!({"installed_plugin_id":pkg.id,"connector_slug":pkg.slug,"source_identity":pkg.source(),"auth_definition":pkg.definition,"localPrincipal":p.thumbprint,"expires_at":now()+300,"automatic":generation.is_null(),"operation":"export","loginGeneration":generation,"expected_account_id":expected_account,"authorization_attempt_id":authorization_attempt});
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        &name,
        slot.as_ref(),
        spec,
        true,
    )
    .await?;
    Ok(name)
}

async fn renew_authorization(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    intent: &Row,
) -> MysqlResult<String> {
    let pkg = validated_current(tx, p, intent, false).await?;
    let spec = &intent.json["spec"];
    if spec["loginGeneration"].is_null()
        || spec["automatic"] == true
        || !crate::plugin_account_auth::lifecycle_state::supports_authorize(&pkg.definition)
    {
        return Err(fail("plugin_auth_migration_expired"));
    }
    let account = text(spec, "expected_account_id")?;
    let name = credentials::digest(&json!([pkg.source(), pkg.slug, account]));
    let connection = get(tx, p.user_id, "ConnectorConnection", &name, true)
        .await?
        .ok_or_else(|| fail("plugin_auth_revision_conflict"))?;
    if spec["expected_revision"].as_i64() != Some(revision(&connection.json["spec"])?)
        || !crate::plugin_account_auth::lifecycle_state::refresh_abandoned(
            &connection.json["spec"],
            now() as f64,
        )
    {
        return Err(fail("plugin_auth_revision_conflict"));
    }
    let mut spec = spec.clone();
    spec["expires_at"] = json!(now() + 300);
    let name = nonce()?;
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        &name,
        Some(intent),
        spec,
        true,
    )
    .await?;
    Ok(name)
}
fn credential(input: &Enrollment, kind: &Value) -> MysqlResult<Value> {
    let kind = kind.as_str().ok_or_else(invalid)?;
    if kind == "oauth2" {
        credentials::token_payload(&input.credential)
    } else {
        crate::plugin_account_auth::native_credential::validated_payload(&input.credential, kind)
            .map_err(credentials::failure)
    }
}
fn fresh_login(intent: &Value, definition: &Value) -> bool {
    crate::plugin_account_auth::lifecycle_state::fresh_authorization(intent, definition)
        || (!intent["loginGeneration"].is_null() && definition["credentialType"] != "oauth2")
}
async fn target(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
    account: &str,
    explicit_login: bool,
    fresh_login: bool,
    recovery: bool,
) -> MysqlResult<Option<Row>> {
    let name = credentials::digest(&json!([pkg.source(), pkg.slug, account]));
    let row = get(tx, p.user_id, "ConnectorConnection", &name, true).await?;
    if let Some(row) = &row {
        if row.json["spec"]["authDefinition"] == pkg.definition || !explicit_login {
            validate_connection(pkg, &row.json["spec"])?;
        } else if row.json["spec"]["installedPluginId"] != pkg.id
            || row.json["spec"]["sourceIdentity"] != pkg.source()
        {
            return Err(fail("plugin_auth_definition_changed"));
        }
        if matches!(
            row.json["spec"]["oauthRevocation"]["state"].as_str(),
            Some("pending" | "in_flight" | "attention")
        ) {
            return Err(fail("plugin_auth_revocation_pending"));
        }
        crate::plugin_account_auth::lifecycle_state::require_refresh_replacement(
            &row.json["spec"],
            fresh_login,
            recovery && pkg.definition["credentialType"] != "oauth2",
            now() as f64,
        )
        .map_err(credentials::failure)?;
    }
    Ok(row)
}

async fn activate(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
    intent: &Value,
    input: &Enrollment,
) -> MysqlResult<Value> {
    let payload = credential(input, &pkg.definition["credentialType"])?;
    if intent["recovery_request_id"].is_string()
        && pkg.definition["credentialType"] == "oauth2"
        && credentials::expired(&payload)
    {
        return Err(fail("plugin_auth_invalid_credential"));
    }
    let old = target(
        tx,
        p,
        pkg,
        &input.account_id,
        !intent["loginGeneration"].is_null(),
        fresh_login(intent, &pkg.definition),
        intent["recovery_request_id"].is_string(),
    )
    .await?;
    let previous = old
        .as_ref()
        .map(|r| r.json["spec"].clone())
        .unwrap_or(json!({}));
    if intent["operation"] == "authorize" {
        let expected = intent["expected_revision"]
            .as_i64()
            .ok_or_else(|| fail("plugin_auth_revision_conflict"))?;
        if revision(&previous)? != expected {
            return Err(fail("plugin_auth_revision_conflict"));
        }
    }
    if old.is_some() && !granted(&previous, p) && intent["loginGeneration"].is_null() {
        return Err(fail("plugin_auth_device_not_granted"));
    }
    if previous["status"] == "disconnected" && intent["loginGeneration"].is_null() {
        return Err(fail("plugin_auth_connection_disabled"));
    }
    let observed = credentials::observation(
        p.user_id,
        &input.credential,
        &pkg.source(),
        &pkg.slug,
        &input.account_id,
        &previous["nativeAuthSources"][&p.thumbprint],
    )?;
    // Automatic exports cannot overwrite a newer central token. Explicit login
    // replaces the credential and old refresh lease even for an unchanged source.
    let unchanged = crate::plugin_account_auth::lifecycle_state::source_unchanged(
        &previous,
        &pkg.definition,
        &previous["nativeAuthSources"][&p.thumbprint],
        &observed,
        fresh_login(intent, &pkg.definition),
    );
    if unchanged
        && crate::plugin_account_auth::lifecycle_state::refresh_abandoned(&previous, now() as f64)
    {
        return Err(fail("plugin_auth_reconnect_required"));
    }
    let mut spec = previous.clone();
    if old.is_some() && previous["authDefinition"] != pkg.definition {
        for field in [
            "deviceGrants",
            "localGrants",
            "localAuthSources",
            "nativeAuthSources",
        ] {
            spec[field] = json!({});
        }
    }
    if !unchanged {
        crate::plugin_account_auth::recovery::retire_pending(tx, p.user_id, &previous)
            .await
            .map_err(credentials::failure)?;
        spec["installedPluginId"] = json!(pkg.id);
        spec["pluginKey"] = pkg.spec["source"]["pluginKey"].clone();
        spec["sourceIdentity"] = json!(pkg.source());
        spec["connectorSlug"] = json!(pkg.slug);
        spec["accountId"] = json!(input.account_id);
        spec["accountLabel"] = json!(input.account_label);
        spec["credentialType"] = pkg.definition["credentialType"].clone();
        spec["authDefinition"] = pkg.definition.clone();
        spec["status"] = json!("connected");
        spec["credential"] =
            credentials::encrypt(&input.credential, &credentials::context(p.user_id, &spec))?;
        crate::plugin_account_auth::lifecycle_state::replaced(
            &mut spec,
            &previous,
            &input.credential,
            Some(json!({"kind":"native","id":p.thumbprint})),
        );
        spec.as_object_mut()
            .expect("spec object")
            .remove("oauthRefresh");
    }
    for key in [
        "deviceGrants",
        "localGrants",
        "localAuthSources",
        "nativeAuthSources",
    ] {
        if !spec[key].is_object() {
            spec[key] = json!({});
        }
    }
    if !spec["deviceRevocations"].is_array() {
        spec["deviceRevocations"] = json!([]);
    }
    spec["localGrants"][&p.thumbprint] = json!(true);
    spec["nativeAuthSources"][&p.thumbprint] = observed;
    let name = credentials::digest(&json!([pkg.source(), pkg.slug, input.account_id]));
    if !unchanged || !granted(&previous, p) {
        save(
            tx,
            p.user_id,
            "ConnectorConnection",
            &name,
            old.as_ref(),
            spec,
            true,
        )
        .await?;
    }
    if let Some(policy) = local_policy(tx, p, pkg).await? {
        let mut s = policy.json["spec"].clone();
        let removed = s["pendingNativeLogins"][&p.thumbprint] == intent["loginGeneration"]
            && s["pendingNativeLogins"]
                .as_object_mut()
                .and_then(|map| map.remove(&p.thumbprint))
                .is_some();
        if removed {
            if let Some(targets) = s["pendingNativeLoginTargets"].as_object_mut() {
                targets.remove(&p.thumbprint);
            }
            save(
                tx,
                p.user_id,
                "ConnectorLocalAuthPolicy",
                &policy.name,
                Some(&policy),
                s,
                true,
            )
            .await?;
        }
    }
    let row = get(tx, p.user_id, "ConnectorConnection", &name, true)
        .await?
        .ok_or_else(invalid)?;
    Ok(metadata(&row))
}
async fn enroll(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    input: &Enrollment,
) -> MysqlResult<ExchangeOutcome> {
    let row = get(
        tx,
        p.user_id,
        "ConnectorMigration",
        &input.migration_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_migration_expired"))?;
    let pkg = validated(tx, p, &row, false).await?;
    if row.json["spec"]["expected_account_id"]
        .as_str()
        .is_some_and(|expected| expected != input.account_id)
    {
        return Err(fail("plugin_auth_account_mismatch"));
    }
    if pkg.definition["exportMode"] == "exclusive" && row.json["spec"]["operation"] == "export" {
        return Err(fail("plugin_auth_transfer_required"));
    }
    if !(row.json["spec"]["recovery_request_id"].is_string()
        && pkg.definition["credentialType"] != "oauth2")
    {
        no_transfer(tx, p, &pkg.source(), &pkg.slug, &input.account_id).await?;
    }
    let connection = match activate(tx, p, &pkg, &row.json["spec"], input).await {
        Ok(connection) => connection,
        Err(error) => return authorize_recovery(tx, p, &pkg, &row, input, error).await,
    };
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        &row.name,
        Some(&row),
        row.json["spec"].clone(),
        false,
    )
    .await?;
    Ok(ExchangeOutcome::Fresh(json!({"connection":connection})))
}

async fn authorize_recovery(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    pkg: &Package,
    intent: &Row,
    input: &Enrollment,
    error: MysqlError,
) -> MysqlResult<ExchangeOutcome> {
    let spec = &intent.json["spec"];
    if !matches!(&error, MysqlError::InvalidQuery { reason } if reason == "plugin_auth_reconnect_required")
        || spec["operation"] != "export"
        || spec["loginGeneration"].is_null()
        || spec["recovery_request_id"].is_string()
        || !crate::plugin_account_auth::lifecycle_state::supports_authorize(&pkg.definition)
    {
        return Err(error);
    }
    let name = credentials::digest(&json!([pkg.source(), pkg.slug, input.account_id]));
    let Some(connection) = get(tx, p.user_id, "ConnectorConnection", &name, true).await? else {
        return Err(error);
    };
    if !crate::plugin_account_auth::lifecycle_state::refresh_abandoned(
        &connection.json["spec"],
        now() as f64,
    ) {
        return Err(error);
    }
    // Export identifies the account but cannot prove a new grant. Rotate its
    // single-use ID before asking the provider, and fence that exact account.
    let mut spec = spec.clone();
    spec["operation"] = json!("authorize");
    spec["automatic"] = json!(false);
    spec["expected_account_id"] = json!(input.account_id);
    spec["expected_revision"] = json!(revision(&connection.json["spec"])?);
    spec["expires_at"] = json!(now() + 300);
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        &nonce()?,
        Some(intent),
        spec,
        true,
    )
    .await?;
    Ok(ExchangeOutcome::CommittedRefusal {
        code: "plugin_auth_reconnect_required",
        body: json!({}),
        replayed: false,
    })
}
fn escrow_context(user: i64, id: &str, s: &Value) -> String {
    credentials::canonical(&json!([
        "native-plugin-transfer",
        user,
        id,
        s["localPrincipal"],
        s["source_identity"],
        s["connector_slug"],
        s["account_id"]
    ]))
}
async fn stage(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    input: &Enrollment,
) -> MysqlResult<ExchangeOutcome> {
    if let Some(row) = get(
        tx,
        p.user_id,
        "ConnectorTransfer",
        &input.migration_id,
        false,
    )
    .await?
    {
        validated(tx, p, &row, true).await?;
        if row.json["spec"]["account_id"] != input.account_id {
            return Err(fail("plugin_auth_account_mismatch"));
        }
        return Ok(ExchangeOutcome::Replayed(
            json!({"state":row.json["spec"]["state"]}),
        ));
    }
    let row = get(
        tx,
        p.user_id,
        "ConnectorMigration",
        &input.migration_id,
        true,
    )
    .await?
    .ok_or_else(|| fail("plugin_auth_migration_expired"))?;
    let pkg = validated(tx, p, &row, false).await?;
    if pkg.definition["exportMode"] != "exclusive" || row.json["spec"]["operation"] != "export" {
        return Err(fail("plugin_auth_operation_unsupported"));
    }
    if row.json["spec"]["expected_account_id"]
        .as_str()
        .is_some_and(|expected| expected != input.account_id)
    {
        return Err(fail("plugin_auth_account_mismatch"));
    }
    credential(input, &pkg.definition["credentialType"])?;
    no_transfer(tx, p, &pkg.source(), &pkg.slug, &input.account_id).await?;
    let old = match target(
        tx,
        p,
        &pkg,
        &input.account_id,
        !row.json["spec"]["loginGeneration"].is_null(),
        fresh_login(&row.json["spec"], &pkg.definition),
        row.json["spec"]["recovery_request_id"].is_string(),
    )
    .await
    {
        Ok(old) => old,
        Err(error) => return authorize_recovery(tx, p, &pkg, &row, input, error).await,
    };
    if let Some(old) = &old {
        let spec = &old.json["spec"];
        if !granted(spec, p) && row.json["spec"]["loginGeneration"].is_null() {
            return Err(fail("plugin_auth_device_not_granted"));
        }
        let observed = credentials::observation(
            p.user_id,
            &input.credential,
            &pkg.source(),
            &pkg.slug,
            &input.account_id,
            &spec["nativeAuthSources"][&p.thumbprint],
        )?;
        if row.json["spec"]["automatic"] == true
            && crate::plugin_account_auth::lifecycle_state::source_unchanged(
                spec,
                &pkg.definition,
                &spec["nativeAuthSources"][&p.thumbprint],
                &observed,
                fresh_login(&row.json["spec"], &pkg.definition),
            )
        {
            return Err(fail("plugin_auth_source_unchanged"));
        }
    }
    let mut s = row.json["spec"].clone();
    s["account_id"] = json!(input.account_id);
    s["account_label"] = json!(input.account_label);
    s["state"] = json!("staged");
    s["expected_revision"] = json!(
        old.as_ref()
            .map(|r| revision(&r.json["spec"]))
            .transpose()?
            .unwrap_or(0)
    );
    s["credential"] =
        credentials::encrypt(&input.credential, &escrow_context(p.user_id, &row.name, &s))?;
    save(tx, p.user_id, "ConnectorTransfer", &row.name, None, s, true).await?;
    save(
        tx,
        p.user_id,
        "ConnectorMigration",
        &row.name,
        Some(&row),
        row.json["spec"].clone(),
        false,
    )
    .await?;
    Ok(ExchangeOutcome::Fresh(json!({"state":"staged"})))
}
async fn transfer(
    tx: &mut impl MysqlTransaction,
    p: &Principal,
    operation: &str,
    id: &str,
) -> MysqlResult<ExchangeOutcome> {
    let row = get(tx, p.user_id, "ConnectorTransfer", id, false)
        .await?
        .ok_or_else(|| fail("plugin_auth_migration_expired"))?;
    let pkg = validated(tx, p, &row, true).await?;
    let mut s = row.json["spec"].clone();
    match operation {
        "plugin.auth.transfer.prepare" => {
            if s["state"] == "completed" {
                return Ok(ExchangeOutcome::Fresh(json!({"state":"completed"})));
            }
            if !row.is_active || s["state"] != "staged" {
                return Err(fail("plugin_auth_migration_expired"));
            }
            Ok(ExchangeOutcome::Fresh(
                json!({"state":"staged","package":pkg.metadata()?,"credential":credentials::decrypt(&s["credential"],&escrow_context(p.user_id,id,&s))?}),
            ))
        }
        "plugin.auth.transfer.abort" => {
            if s["state"] == "aborted" {
                return Ok(ExchangeOutcome::Replayed(json!({"state":"aborted"})));
            }
            if s["state"] != "staged" {
                return Err(fail("plugin_auth_operation_mismatch"));
            }
            s["state"] = json!("aborted");
            s.as_object_mut().expect("spec").remove("credential");
            save(tx, p.user_id, "ConnectorTransfer", id, Some(&row), s, false).await?;
            Ok(ExchangeOutcome::Fresh(json!({"state":"aborted"})))
        }
        "plugin.auth.transfer.finish" => {
            if s["state"] == "completed" {
                let connection = get(
                    tx,
                    p.user_id,
                    "ConnectorConnection",
                    text(&s, "connection_id")?,
                    true,
                )
                .await?
                .ok_or_else(invalid)?;
                return Ok(ExchangeOutcome::Replayed(
                    json!({"connection":metadata(&connection)}),
                ));
            }
            if !row.is_active || s["state"] != "staged" {
                return Err(fail("plugin_auth_migration_expired"));
            }
            let old = target(
                tx,
                p,
                &pkg,
                text(&s, "account_id")?,
                !s["loginGeneration"].is_null(),
                fresh_login(&s, &pkg.definition),
                s["recovery_request_id"].is_string(),
            )
            .await?;
            if old
                .as_ref()
                .map(|r| revision(&r.json["spec"]))
                .transpose()?
                .unwrap_or(0)
                != s["expected_revision"].as_i64().ok_or_else(invalid)?
            {
                return Err(fail("plugin_auth_revision_conflict"));
            }
            let input = Enrollment {
                migration_id: id.into(),
                account_id: text(&s, "account_id")?.into(),
                account_label: s["account_label"].as_str().unwrap_or_default().into(),
                credential: credentials::decrypt(
                    &s["credential"],
                    &escrow_context(p.user_id, id, &s),
                )?,
            };
            let connection = activate(tx, p, &pkg, &s, &input).await?;
            s["state"] = json!("completed");
            s["connection_id"] = connection["id"].clone();
            s.as_object_mut().expect("spec").remove("credential");
            save(tx, p.user_id, "ConnectorTransfer", id, Some(&row), s, false).await?;
            Ok(ExchangeOutcome::Fresh(json!({"connection":connection})))
        }
        _ => Err(invalid()),
    }
}
