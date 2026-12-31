use super::{Document, failure, state};
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use serde_json::Value;

pub(super) async fn snapshot(tx: &mut impl MysqlTransaction, owner: i64) -> MysqlResult<Value> {
    #[derive(FromMysqlRow)]
    struct Snapshot {
        id: Option<i64>,
        json: Option<Value>,
    }
    let rows: Vec<Snapshot> = tx
        .fetch_all(
            "SELECT k.id,k.json FROM users u LEFT JOIN kinds k ON k.user_id=u.id \
         AND k.kind='RuntimeObservations' AND k.namespace='wework' AND k.name='account' \
         AND k.is_active=1 WHERE u.id=? AND u.is_active=1 LIMIT 2",
            (owner,),
        )
        .await?;
    let mut rows = rows.into_iter();
    let row = rows
        .next()
        .ok_or_else(|| failure("observation_owner_unavailable"))?;
    if rows.next().is_some() {
        return Err(failure("observation_storage_conflict"));
    }
    match row.id {
        None => Ok(state::empty()),
        Some(_) => row
            .json
            .ok_or_else(|| failure("observation_storage_conflict")),
    }
}

const SCOPE: &str = " WHERE id=CAST(? AS SIGNED) AND user_id=CAST(? AS SIGNED) \
    AND kind='RuntimeObservations' AND namespace='wework' AND name='account' AND is_active=1";

// Bound the statement shape. Migrations, removals and wide changes use a single replacement.
const MAX_FIELDS: usize = 32;

// Reuse the mandatory validation walk. Only ledger rows are mutable in v2;
// a schema upgrade or a change to the set of collections replaces the document.
type Fields<'a> = Vec<(String, &'a Value)>;

fn changes<'a>(old: &Value, new: &'a Value) -> MysqlResult<Option<Fields<'a>>> {
    let mut fields = Some(Vec::new());
    let mut remaining: usize = ["observations", "subscriptions", "deliveries", "observers"]
        .iter()
        .filter_map(|key| old[key].as_object())
        .map(|rows| rows.len())
        .sum();
    super::validation::validate_with_review_demand(new, false, |group, id, row| {
        let Some(changes) = fields.as_mut() else {
            return;
        };
        let previous = old[group].get(id);
        if previous.is_some() {
            remaining -= 1;
        }
        if collect(changes, group, id, previous, row).is_none() {
            fields = None;
        }
    })
    .map_err(failure)?;
    if remaining != 0
        || old["version"] != new["version"]
        || old.get("observers").is_some() != new.get("observers").is_some()
    {
        return Ok(None);
    }
    Ok(fields)
}

fn collect<'a>(
    fields: &mut Fields<'a>,
    group: &str,
    id: &str,
    previous: Option<&Value>,
    row: &'a Value,
) -> Option<()> {
    let Some(stored) = previous else {
        fields.push((
            format!("$.{group}.{}", serde_json::to_string(id).ok()?),
            row,
        ));
        return (fields.len() <= MAX_FIELDS).then_some(());
    };
    let mut count = 0;
    for (key, value) in row.as_object()? {
        let old_value = stored.get(key);
        count += usize::from(old_value.is_some());
        if old_value != Some(value) {
            if fields.len() == MAX_FIELDS {
                return None;
            }
            fields.push((
                format!(
                    "$.{group}.{}.{}",
                    serde_json::to_string(id).ok()?,
                    serde_json::to_string(key).ok()?
                ),
                value,
            ));
        }
    }
    (count == stored.as_object()?.len()).then_some(())
}

pub(super) async fn update(
    tx: &mut impl MysqlTransaction,
    owner: i64,
    row: Document,
    document: Value,
) -> MysqlResult<()> {
    let mut args = Vec::new();
    let expression = if let Some(fields) = changes(&row.json, &document)? {
        if fields.is_empty() {
            return Ok(());
        }
        let mut expression = String::from("JSON_SET(json");
        for (path, value) in fields {
            expression.push_str(",?,JSON_EXTRACT(?,'$')");
            args.push(path);
            args.push(value.to_string());
        }
        expression.push(')');
        expression
    } else {
        args.push(document.to_string());
        "?".to_owned()
    };
    args.push(row.id.to_string());
    args.push(owner.to_string());
    let sql = format!("UPDATE kinds SET json={expression},updated_at=NOW(){SCOPE}");
    tx.execute(sql.as_str(), args).await?;
    Ok(())
}
