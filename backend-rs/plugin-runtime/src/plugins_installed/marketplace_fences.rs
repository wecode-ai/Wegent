// SPDX-License-Identifier: Apache-2.0

//! First-install creation and membership counters are scoped to the installed
//! name. Updating a single slot must not overwrite another device's changes.
use super::*;
use crate::json_compat::python_json_string;
use crate::plugins_installed::sql_text::quote;
use brz_mysql::MysqlTransaction;

fn path(parts: &[&str]) -> String {
    let mut path = String::from("$");
    for part in parts {
        path.push('.');
        path.push_str(&python_json_string(part));
    }
    quote(&path)
}

fn integer(parts: &[&str]) -> String {
    let mut field = "kinds.json".to_owned();
    for part in parts {
        field = format!("JSON_EXTRACT({field}, {})", path(&[part]));
    }
    format!(
        "coalesce(CASE {field} WHEN 'null' THEN NULL ELSE CAST({field} AS SIGNED INTEGER) END, 0)"
    )
}

fn object_guard(field: &str) -> String {
    let p = path(&["spec", field]);
    format!(
        "(json_extract(kinds.json, {p}) IS NULL OR lower(json_type(JSON_EXTRACT(kinds.json, {p}))) = 'object')"
    )
}

fn counter(parts: &[&str]) -> (String, String) {
    let p = path(parts);
    let valid = format!(
        "lower(json_type(JSON_EXTRACT(kinds.json, {p}))) IN ('integer', 'unsigned integer')"
    );
    let value = format!(
        "CASE WHEN ({valid}) THEN CAST(json_extract(kinds.json, {p}) AS DECIMAL(20, 0)) ELSE 0 END"
    );
    (
        format!(
            "(json_extract(kinds.json, {p}) IS NULL OR {valid}) AND {value} >= 0 AND {value} < {}",
            i64::MAX - 1
        ),
        value,
    )
}

fn document(map: &str) -> String {
    format!(
        "json_set(kinds.json, '$.spec.{map}', coalesce(json_extract(kinds.json, '$.spec.{map}'), json_object()))"
    )
}

fn identity(id: i64, user: i64) -> String {
    format!(
        "kinds.id = {id} AND kinds.user_id = {user} AND kinds.kind = 'PluginSyncState' AND kinds.namespace = 'plugin-sync' AND kinds.name = 'account' AND kinds.is_active IS true"
    )
}

fn creation_sql(id: i64, user: i64, name: &str, expected: i64) -> String {
    let map = "creationRevisions";
    let slot = quote(&format!("$.spec.{map}.{}", python_json_string(name)));
    let parts = ["spec", map, name];
    format!(
        "UPDATE kinds SET json=json_set({}, {slot}, {}, '$.spec.revision', {} + 1), updated_at=now() WHERE {} AND {} AND {} AND {} = {expected}",
        document(map),
        expected + 1,
        integer(&["spec", "revision"]),
        identity(id, user),
        object_guard(map),
        counter(&parts).0,
        integer(&parts)
    )
}

fn history_sql(id: i64, user: i64, name: &str) -> String {
    let map = "historyMembershipRevisions";
    let epoch = "historyMembershipRevision";
    let tracked = "historyMembershipTrackedRevision";
    let mut assignments = Vec::new();
    for field in [
        epoch.to_owned(),
        tracked.into(),
        "revision".into(),
        format!("{map}.{}", python_json_string(name)),
    ] {
        let slot = quote(&format!("$.spec.{field}"));
        assignments.push(format!(
            "{slot}, coalesce(CAST(json_extract(kinds.json, {slot}) AS SIGNED INTEGER), 0) + 1"
        ));
    }
    let (eg, e) = counter(&["spec", epoch]);
    let (tg, t) = counter(&["spec", tracked]);
    format!(
        "UPDATE kinds SET json=json_set({}, {}), updated_at=now() WHERE {} AND {eg} AND {tg} AND {t} <= {e} AND {} AND {}",
        document(map),
        assignments.join(", "),
        identity(id, user),
        object_guard(map),
        counter(&["spec", map, name]).0
    )
}

fn merge_sql(id: i64, user: i64) -> String {
    let advance = crate::plugins_installed::periodic_policy::ADVANCE_DESIRED;
    format!(
        "UPDATE kinds SET json=json_set(json_merge_patch(kinds.json, '{{}}'), '$.spec.revision', {} + 1, {advance}), updated_at=now() WHERE {}",
        integer(&["spec", "revision"]),
        identity(id, user)
    )
}

fn state_id(state: &PluginSyncState) -> MysqlResult<i64> {
    state.version()?.0.ok_or_else(conflict)
}

pub(super) fn creation_revision(state: &PluginSyncState, name: &str) -> MysqlResult<(i64, i64)> {
    let id = state_id(state)?;
    let map = state.json.pointer("/spec/creationRevisions");
    if map.is_some_and(|v| !v.is_object()) {
        return Err(conflict());
    }
    let revision = match map.and_then(|v| v.get(name)) {
        None => 0,
        Some(value) => value
            .as_i64()
            .filter(|v| (0..i64::MAX - 1).contains(v))
            .ok_or_else(conflict)?,
    };
    Ok((id, revision))
}

async fn advance(tx: &mut impl MysqlTransaction, sql: String) -> MysqlResult<()> {
    if tx.execute(sql, ()).await?.rows_affected != 1 {
        return Err(conflict());
    }
    Ok(())
}

pub(super) async fn commit(
    tx: &mut impl MysqlTransaction,
    lease: &PluginWriteLease<'_, brz_redis::RedisService>,
    user: i64,
    name: &str,
    creation: Option<(i64, i64)>,
) -> MysqlResult<()> {
    if let Some((id, expected)) = creation {
        advance(tx, creation_sql(id, user, name, expected)).await?;
        let history = lock_plugin_sync_state(&mut &mut *tx, user).await?;
        if state_id(&history)? != id {
            return Err(conflict());
        }
        advance(tx, history_sql(id, user, name)).await?;
    }
    let state = lock_plugin_sync_state(&mut &mut *tx, user).await?;
    let id = state_id(&state)?;
    if creation.is_some_and(|(original, _)| id != original) {
        return Err(conflict());
    }
    lease.verify_owned().await?;
    advance(tx, merge_sql(id, user)).await?;
    let row: brz_mysql::MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT kinds.json \nFROM kinds \nWHERE {}",
                identity(id, user)
            ),
            (),
        )
        .await?;
    let doc: brz_mysql::Json<Value> = row.get_required("json")?;
    super::super::super::write_coordination::business_revision(&doc.0)?;
    Ok(())
}

#[test]
fn a_creation_slot_cannot_hide_an_invalid_counter_or_overflow() {
    let mut state = PluginSyncState {
        id: Some(3),
        json: json!({"spec":{"creationRevisions":{"other":8}}}),
    };
    assert_eq!(creation_revision(&state, "new").unwrap(), (3, 0));
    for invalid in [json!(-1), json!(i64::MAX - 1), json!(true), json!(null)] {
        state.json["spec"]["creationRevisions"]["new"] = invalid;
        assert!(creation_revision(&state, "new").is_err());
    }
}
