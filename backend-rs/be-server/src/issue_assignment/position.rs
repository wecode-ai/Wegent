// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::loop_tasks::{
    http_error::HttpError, item_access::ItemReadAccess, loop_repository::has_permission,
};

use crate::http_compat::FastApiError;

use super::{journal::Scope, repository, request::Position};

#[derive(FromMysqlRow)]
struct Sibling {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_sort_order")]
    order: i64,
    #[mysql(rename = "loop_items_version")]
    version: i64,
}

struct Move {
    id: String,
    version: i64,
    new_order: i64,
}

pub(super) struct Reordering {
    changes: Vec<Move>,
    pub(super) own_order: i64,
}

pub(super) async fn prepare(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    item: &repository::Item,
    access: &ItemReadAccess,
    position: &Position,
) -> MysqlResult<Result<Reordering, FastApiError>> {
    prepare_inner(tx, scope, item, access, position).await
}

pub(super) async fn prepare_status(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    item: &repository::Item,
    access: &ItemReadAccess,
    position: &Position,
) -> MysqlResult<Result<StatusOrder, FastApiError>> {
    prepare_inner(tx, scope, item, access, position)
        .await
        .map(|r| {
            r.map(|plan| StatusOrder {
                plan,
                id: item.entity.id.clone(),
                old: item.entity.sort_order,
            })
        })
}

async fn prepare_inner(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    item: &repository::Item,
    access: &ItemReadAccess,
    position: &Position,
) -> MysqlResult<Result<Reordering, FastApiError>> {
    if !access
        .role
        .as_deref()
        .is_some_and(|role| has_permission(role, "Developer"))
    {
        return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
    }
    let parent_id = item.entity.parent_id.as_deref().unwrap_or_default();
    let anchor = if let Some(anchor) = &position.before_item_id {
        let Some(other) = repository::item_on(&mut &mut *tx, anchor, false).await? else {
            return Ok(Err(HttpError::todo_not_found().into_fastapi()));
        };
        if let Err(error) =
            repository::require_access(&mut &mut *tx, &other, scope.actor, Some(access)).await
        {
            return Ok(Err(error.into_fastapi()));
        }
        let row = other.entity;
        if row.id == scope.issue
            || row.cloud_project_id != scope.project
            || row.parent_id.as_deref().unwrap_or_default() != parent_id
        {
            return Ok(Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Position anchor is not an active sibling",
            )));
        }
        Some((row.sort_order, row.updated_at, row.id))
    } else {
        None
    };

    let filter = sibling_filter(scope, parent_id);
    Ok(Ok(plan(tx, &filter, anchor).await?))
}

// The status update already advanced the moved item’s version.
pub(super) struct StatusOrder {
    plan: Reordering,
    id: String,
    old: i64,
}
impl StatusOrder {
    pub(super) async fn persist(
        self,
        tx: &mut brz_mysql::MysqlTransactionService,
    ) -> MysqlResult<()> {
        let own = self.plan.own_order;
        self.plan.persist(tx).await?;
        if own != self.old {
            tx.execute(format!("UPDATE loop_items SET sort_order={own}, updated_at=now() WHERE loop_items.id = {}",quote_sql_literal(&self.id)),()).await?;
        }
        Ok(())
    }
}

fn sibling_filter(scope: &Scope<'_>, parent: &str) -> String {
    let project = quote_sql_literal(scope.project);
    let issue = quote_sql_literal(scope.issue);
    let parent = if parent.is_empty() {
        "(parent_id IS NULL OR parent_id = '')".to_owned()
    } else {
        format!("parent_id = {}", quote_sql_literal(parent))
    };
    format!(
        "cloud_project_id = {project} AND {parent} AND id <> {issue} AND resource_type='task' AND {}",
        wegent_project_coordination::project_store::LIVE
    )
}

// sort_order is a signed MySQL INT. Reserve room for future moves at either edge.
const STEP: i64 = 1024;
const MIN: i64 = i32::MIN as i64;
const MAX: i64 = i32::MAX as i64;

fn between(left: Option<i64>, right: Option<i64>) -> Option<i64> {
    match (left, right) {
        (None, None) => Some(0),
        (None, Some(b)) => (b > MIN).then_some((b - STEP).max(MIN)),
        (Some(a), None) => (a < MAX).then_some((a + STEP).min(MAX)),
        (Some(a), Some(b)) => (b - a > 1).then_some(a + (b - a) / 2),
    }
}

async fn plan(
    tx: &mut impl MysqlTransaction,
    filter: &str,
    anchor: Option<(i64, Option<chrono::NaiveDateTime>, String)>,
) -> MysqlResult<Reordering> {
    // Preserve the board's secondary order for legacy rows sharing a rank.
    let before = match &anchor {
        Some((rank, updated, id)) => {
            let id = quote_sql_literal(id);
            let earlier = match updated {
                Some(at) => format!("updated_at > '{at}' OR (updated_at = '{at}' AND id < {id})"),
                None => format!("updated_at IS NOT NULL OR id < {id}"),
            };
            format!("(sort_order < {rank} OR (sort_order = {rank} AND ({earlier})))")
        }
        None => "TRUE".into(),
    };
    let previous: Option<(i64,)> = tx.fetch_optional(
        format!("SELECT sort_order FROM loop_items WHERE {filter} AND {before} ORDER BY sort_order DESC LIMIT 1"),()
    ).await?;
    if let Some(own_order) = between(previous.map(|v| v.0), anchor.map(|v| v.0)) {
        return Ok(Reordering {
            own_order,
            changes: Vec::new(),
        });
    }

    // Only a dense interval requires sibling writes. Look for a gap on either
    // side, expanding only if both neighborhoods are packed.
    let mut limit = 16;
    loop {
        let select = format!(
            "SELECT id AS loop_items_id, sort_order AS loop_items_sort_order, version AS loop_items_version FROM loop_items WHERE {filter}"
        );
        let left: Vec<Sibling> = tx.fetch_all(format!("{select} AND {before} ORDER BY sort_order DESC, updated_at, id DESC LIMIT {limit}"),()).await?;
        let right: Vec<Sibling> = tx.fetch_all(format!("{select} AND NOT {before} ORDER BY sort_order, updated_at DESC, id LIMIT {limit}"),()).await?;
        if let Some(order) = rebalance(&left, &right, limit) {
            return Ok(order);
        }
        if left.len() < limit && right.len() < limit {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: "Issue rank space exhausted".into(),
            });
        }
        limit *= 2;
    }
}

// Both slices start with the nearest neighbor. The first untouched row on
// each side is an exclusive bound, including in a run of identical ranks.
fn rebalance(left: &[Sibling], right: &[Sibling], limit: usize) -> Option<Reordering> {
    // A full board reorder assigns consecutive, zero-based ranks. When this
    // window contains the whole dense list except the moving row, fill its
    // vacated rank instead of creating a sparse gap. Hidden siblings count.
    if left.len() < limit && right.len() < limit {
        let mut previous = -1;
        let last = (left.len() + right.len()) as i64;
        if left.iter().rev().chain(right).all(|row| {
            let dense = previous < row.order && row.order <= last;
            previous = row.order;
            dense
        }) {
            return Some(reindex(left, right, 0, 1));
        }
    }

    for radius in 1..limit {
        for (l, r) in [(radius, 0), (0, radius), (radius, radius)] {
            let (l, r) = (l.min(left.len()), r.min(right.len()));
            let low = left.get(l).map(|s| s.order);
            let high = right.get(r).map(|s| s.order);
            let slots = (l + r + 2) as i64;
            let gap = (high.unwrap_or(MAX + 1) - low.unwrap_or(MIN - 1)) / slots;
            if gap < 1 {
                continue;
            }
            let step = gap.min(STEP);
            let start = match (low, high) {
                (Some(a), _) => a + step,
                (None, Some(b)) => b - step * (slots - 1),
                (None, None) => -step * l as i64,
            };
            return Some(reindex(&left[..l], &right[..r], start, step));
        }
    }
    None
}

fn reindex(left: &[Sibling], right: &[Sibling], start: i64, step: i64) -> Reordering {
    let l = left.len();
    let mut changes = Vec::new();
    for (i, s) in left.iter().rev().chain(right).enumerate() {
        let new_order = start + (i + usize::from(i >= l)) as i64 * step;
        if s.order != new_order {
            changes.push(Move {
                id: s.id.clone(),
                version: s.version,
                new_order,
            });
        }
    }
    Reordering {
        changes,
        own_order: start + l as i64 * step,
    }
}

pub(crate) async fn persist_board_order(
    tx: &mut brz_mysql::MysqlTransactionService,
    changes: Vec<(String, i64, i64)>,
) -> MysqlResult<()> {
    let changes = changes
        .into_iter()
        .map(|(id, version, new_order)| Move {
            id,
            version,
            new_order,
        })
        .collect::<Vec<_>>();
    persist_moves(tx, &changes).await
}

impl Reordering {
    pub(super) async fn persist(
        self,
        tx: &mut brz_mysql::MysqlTransactionService,
    ) -> MysqlResult<()> {
        persist_moves(tx, &self.changes).await
    }
}

async fn persist_moves(
    tx: &mut brz_mysql::MysqlTransactionService,
    changes: &[Move],
) -> MysqlResult<()> {
    // A stale version aborts the entire operation, including earlier batches.
    for batch in changes.chunks(128) {
        let result = tx.execute(update_sql(batch), ()).await?;
        if result.rows_affected != batch.len() as u64 {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: super::VERSION_CONFLICT.into(),
            });
        }
    }
    Ok(())
}

fn update_sql(batch: &[Move]) -> String {
    let mut positions = Vec::with_capacity(batch.len());
    let mut conditions = Vec::with_capacity(batch.len());
    for change in batch {
        let id = quote_sql_literal(&change.id);
        positions.push(format!("WHEN {id} THEN {}", change.new_order));
        conditions.push(format!("(id={id} AND version={})", change.version));
    }
    format!(
        "UPDATE loop_items SET sort_order=CASE id {} END, version=version+1, updated_at=now() WHERE {}",
        positions.join(" "),
        conditions.join(" OR ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn siblings(orders: [i64; 4]) -> Vec<Sibling> {
        ["a", "b", "c", "d"]
            .into_iter()
            .zip(orders)
            .map(|(id, order)| Sibling {
                id: id.into(),
                order,
                version: 7,
            })
            .collect()
    }

    #[test]
    fn sparse_moves_and_dense_neighborhoods_preserve_order() {
        assert_eq!(between(Some(0), Some(1024)), Some(512));
        assert_eq!(between(Some(MAX), None), None);
        assert_eq!(between(None, Some(MIN)), None);
        let rows = siblings([0, 1, 2, 1024]);
        let result = rebalance(&rows[..1], &rows[1..], 16).unwrap();
        assert_eq!(result.changes.len(), 1);
        assert!(result.changes[0].new_order < result.own_order && result.own_order < 1);
        let tied = siblings([0, 0, 0, 0]);
        let result = rebalance(&tied[..2], &tied[2..], 16).unwrap();
        assert_eq!(result.changes.len(), 2);
        assert!(
            result.changes[0].new_order < result.changes[1].new_order
                && result.changes[1].new_order < result.own_order
                && result.own_order < 0
        );
    }

    #[test]
    fn moving_first_before_last_preserves_dense_ranks_including_hidden_siblings() {
        let rows = siblings([1, 2, 3, 4]);
        for count in [2, 4] {
            let mut left = siblings([1, 2, 3, 4]);
            left.truncate(count - 1);
            left.reverse();
            let order = rebalance(&left, &rows[count - 1..count], 16).unwrap();
            assert_eq!(order.own_order, (count - 1) as i64);
            assert_eq!(order.changes.len(), count - 1);
            for (i, change) in order.changes.iter().enumerate() {
                assert_eq!(change.id, rows[i].id);
                assert_eq!(change.version, rows[i].version);
                assert_eq!(change.new_order, i as i64);
            }
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
    async fn ten_thousand_issues_move_last_to_first_without_sibling_writes() -> anyhow::Result<()> {
        crate::migrations::mysql_tests::isolated(async |mysql| {
            mysql.execute("CREATE TABLE loop_items(id VARCHAR(32) PRIMARY KEY, cloud_project_id VARCHAR(32), resource_type VARCHAR(24), parent_id VARCHAR(32), sort_order INT NOT NULL, version INT NOT NULL, updated_at DATETIME,deleted_at DATETIME,KEY(parent_id,resource_type,sort_order))",()).await?;
            mysql.execute("INSERT INTO loop_items WITH RECURSIVE nums(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<99) SELECT a.n*100+b.n,'1','task',NULL,a.n*100+b.n,1,NOW(),NULL FROM nums a CROSS JOIN nums b",()).await?;
            let scope = Scope {project:"1",issue:"9999",actor:1};
            mysql.with_transaction(async |tx| {
                let (at,):(chrono::NaiveDateTime,) = tx.fetch_one("SELECT updated_at FROM loop_items WHERE id='0'",()).await?;
                let order=plan(tx,&sibling_filter(&scope,""),Some((0,Some(at),"0".into()))).await?;
                assert!(order.changes.is_empty());
                assert!(order.own_order < 0);
                tx.execute("UPDATE loop_items SET sort_order=?,version=version+1 WHERE id='9999'",(order.own_order,)).await?;
                order.persist(tx).await
            }).await?;
            let (count,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_items WHERE version<>1",()).await?;
            assert_eq!(count,1);
            let (first,):(String,) = mysql.fetch_one("SELECT id FROM loop_items ORDER BY sort_order LIMIT 1",()).await?;
            assert_eq!(first,"9999");
            Ok(())
        }).await
    }
}
