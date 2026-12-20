//! Bounded prefix projection backfill for canonical skills and team bindings.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};

#[derive(serde::Deserialize)]
struct Backfill {
    next_batch: String,
    statements: Vec<String>,
}

#[derive(FromMysqlRow)]
struct SkillKind {
    id: i64,
}

pub(super) async fn backfill(tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
    let backfill: Backfill = serde_json::from_str(include_str!("../skill_search_backfill.json"))
        .expect("bundled skill search backfill must be valid");
    let mut lower = 0;
    loop {
        let batch: Vec<SkillKind> = tx.fetch_all(&backfill.next_batch, (lower,)).await?;
        let Some(last) = batch.last() else {
            return Ok(());
        };
        for statement in &backfill.statements {
            tx.execute(statement, (lower, last.id)).await?;
        }
        lower = last.id;
    }
}
