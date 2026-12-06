//! Background retention reads indexed facts and references, never historical JSON payloads.
use super::*;

const CLEANUP_BATCH: usize = 100;
const COMMIT_BATCH: usize = 25;
const MAX_COMMITS: usize = 4;
const CLEANUP_BUDGET: Duration = Duration::from_millis(100);
const PLAN_HISTORY_RECORD: &str = "
    SELECT CASE
      WHEN h.id IS NULL THEN 'delete'
      WHEN h.resource_type='stand_in_action' AND h.status IN ('succeeded','failed','cancelled')
        AND h.kind!='run_arrangement'
        AND NOT EXISTS (SELECT 1 FROM stand_in_history s
          WHERE s.user_id=h.user_id AND s.resource_type='stand_in_processing' AND s.batch_id=h.batch_id)
        AND NOT EXISTS (SELECT 1 FROM stand_in_history s
          WHERE s.user_id=h.user_id AND s.resource_type='stand_in_processing' AND s.error_command_id=h.id)
        AND NOT EXISTS (
          SELECT 1 FROM stand_in_history_refs r JOIN stand_in_history e ON e.id=r.event_id
          WHERE r.owner_id=h.id AND e.user_id=h.user_id AND e.resource_type='stand_in_event'
            AND e.status='pending' AND h.status='failed'
            AND NOT EXISTS (
              SELECT 1 FROM stand_in_history_refs newer_ref
              JOIN stand_in_history newer ON newer.id=newer_ref.owner_id
              JOIN loop_items newer_item ON newer_item.id=newer.id
              WHERE newer_ref.event_id=e.id AND newer.user_id=h.user_id
                AND newer.resource_type='stand_in_action' AND newer.status='failed' AND newer.kind=h.kind
                AND (newer_item.created_at>l.created_at OR (newer_item.created_at=l.created_at AND newer.id>h.id))
            )
        ) THEN 'delete'
      WHEN h.resource_type='stand_in_route'
        AND NOT EXISTS (SELECT 1 FROM stand_in_history a WHERE a.user_id=h.user_id
          AND a.resource_type IN ('stand_in_action','stand_in_processing') AND a.batch_id=h.batch_id)
        AND NOT EXISTS (SELECT 1 FROM stand_in_history s WHERE s.user_id=h.user_id
          AND s.resource_type='stand_in_processing' AND s.router_batch_id=h.batch_id)
        THEN 'delete'
      WHEN h.resource_type='stand_in_event' AND h.status IN ('handled','cancelled','migrated')
        AND h.compacted=0
        AND NOT EXISTS (
          SELECT 1 FROM stand_in_history_refs r JOIN stand_in_history owner ON owner.id=r.owner_id
          WHERE r.event_id=h.id AND owner.user_id=h.user_id
            AND owner.resource_type IN ('stand_in_action','stand_in_processing')
        ) THEN 'compact'
      ELSE NULL
    END, h.user_id, h.status, h.event_created_at
    FROM loop_items l LEFT JOIN stand_in_history h ON h.id=l.id
    WHERE l.id=?2 AND l.resource_type IN ('stand_in_event','stand_in_action','stand_in_route')
      AND julianday(l.updated_at)<julianday(?1)";

#[cfg(test)]
#[path = "stand_in_retention_tests.rs"]
mod tests;

enum HistoryChange {
    Delete(String),
    Compact(String, String),
}

impl LocalTaskStore {
    /// Maintenance never initializes a database or waits for a foreground writer.
    pub fn maintain_stand_in_history(path: &Path) -> Result<usize, TaskRuntimeError> {
        let connection =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        connection.busy_timeout(Duration::ZERO)?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        Self::prune_stand_in_history(&connection, Utc::now(), CLEANUP_BUDGET)
    }

    fn prune_stand_in_history(
        connection: &Connection,
        at: chrono::DateTime<Utc>,
        budget: Duration,
    ) -> Result<usize, TaskRuntimeError> {
        let started = std::time::Instant::now();
        let mut changed = 0;
        let result = Self::prune_history_pass(connection, at, started, budget, &mut changed);
        if started.elapsed() > budget && !budget.is_zero() {
            crate::logging::log_executor_event(
                "stand-in history maintenance yielded after budget",
                &[
                    ("elapsed_ms", started.elapsed().as_millis().to_string()),
                    ("records", changed.to_string()),
                ],
            );
        }
        result.map(|()| changed)
    }

    fn prune_history_pass(
        connection: &Connection,
        at: chrono::DateTime<Utc>,
        started: std::time::Instant,
        budget: Duration,
        changed: &mut usize,
    ) -> Result<(), TaskRuntimeError> {
        if started.elapsed() < budget {
            *changed += issue_comment_feed::prune_expired_prefix(connection, at)?;
        }
        let mut kinds = ["stand_in_action", "stand_in_route", "stand_in_event"]
            .into_iter().map(|kind| {
                let cursor = connection.query_row(
                    "SELECT updated_jd,item_id,checked_at FROM stand_in_retention_cursor WHERE resource_type=?1",
                    [kind], |row| Ok((row.get::<_, f64>(0)?,row.get::<_, String>(1)?,row.get::<_, String>(2)?)),
                ).optional()?.unwrap_or((0.0,String::new(),String::new()));
                Ok((kind,cursor))
            }).collect::<Result<Vec<_>,rusqlite::Error>>()?;
        kinds.sort_by(|a, b| a.1 .2.cmp(&b.1 .2));
        let cutoff = (at - chrono::Duration::days(7)).to_rfc3339();
        let mut scanned = 0;
        let mut commits = 0;
        for (kind, (jd, id, _)) in kinds {
            if started.elapsed() >= budget || scanned >= CLEANUP_BATCH || commits >= MAX_COMMITS {
                break;
            }
            let rows = {
                let mut query = connection.prepare(
                    "SELECT id,julianday(updated_at) FROM loop_items
                     WHERE resource_type IN ('stand_in_event','stand_in_action','stand_in_route')
                       AND resource_type=?1 AND julianday(updated_at)<julianday(?2)
                       AND (julianday(updated_at),id)>(?3,?4)
                     ORDER BY julianday(updated_at),id LIMIT ?5",
                )?;
                let rows = query
                    .query_map(
                        params![kind, cutoff, jd, id, CLEANUP_BATCH - scanned],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?)),
                    )?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            if rows.is_empty() {
                Self::save_retention_cursor(connection, kind, 0.0, "", at)?;
                commits += 1;
            }
            for chunk in rows.chunks(COMMIT_BATCH) {
                // The deadline is a scheduling budget, not a transaction timeout:
                // never roll back completed work simply because one chunk ran long.
                if started.elapsed() >= budget || commits >= MAX_COMMITS {
                    break;
                }
                // Reserve the writer before reading ownership and expiry. The
                // zero busy timeout yields immediately if foreground work owns it.
                let tx = rusqlite::Transaction::new_unchecked(
                    connection,
                    TransactionBehavior::Immediate,
                )?;
                let changes = {
                    let mut plan = tx.prepare_cached(PLAN_HISTORY_RECORD)?;
                    let mut changes = Vec::new();
                    for (id, _) in chunk {
                        if let Some(change) = Self::plan_history_record(&mut plan, &cutoff, id)? {
                            changes.push(change);
                        }
                    }
                    changes
                };
                let count = Self::apply_history_changes(&tx, changes)?;
                let (id, jd) = chunk.last().expect("nonempty retention chunk");
                Self::save_retention_cursor(&tx, kind, *jd, id, at)?;
                tx.commit()?;
                *changed += count;
                scanned += chunk.len();
                commits += 1;
            }
        }
        Ok(())
    }

    fn save_retention_cursor(
        connection: &Connection,
        kind: &str,
        jd: f64,
        id: &str,
        at: chrono::DateTime<Utc>,
    ) -> Result<(), TaskRuntimeError> {
        connection.execute(
            "INSERT INTO stand_in_retention_cursor(resource_type,updated_jd,item_id,checked_at) VALUES (?1,?2,?3,?4)
             ON CONFLICT(resource_type) DO UPDATE SET updated_jd=excluded.updated_jd,item_id=excluded.item_id,checked_at=excluded.checked_at",
            params![kind,jd,id,at.to_rfc3339()],
        )?;
        Ok(())
    }

    fn plan_history_record(
        plan: &mut rusqlite::Statement<'_>,
        cutoff: &str,
        id: &str,
    ) -> Result<Option<HistoryChange>, TaskRuntimeError> {
        let change = plan.query_row(params![cutoff, id], |row| {
            match row.get::<_, Option<String>>(0)?.as_deref() {
                // Expiry deletes unindexed legacy rows without parsing payloads.
                Some("delete") => Ok(Some(HistoryChange::Delete(id.to_owned()))),
                Some("compact") => {
                    let user: i64 = row.get(1)?;
                    let status: String = row.get(2)?;
                    let created_at: Option<String> = row.get(3)?;
                    let marker = json!({"id":id,"userId":user,"status":status,"createdAt":created_at,"roleScoped":true,"compacted":true});
                    Ok(Some(HistoryChange::Compact(id.to_owned(), marker.to_string())))
                }
                _ => Ok(None),
            }
        }).optional()?.flatten();
        Ok(change)
    }

    fn apply_history_changes(
        tx: &Connection,
        changes: Vec<HistoryChange>,
    ) -> Result<usize, TaskRuntimeError> {
        let mut deletes = Vec::new();
        let mut compactions = Vec::new();
        for change in changes {
            match change {
                HistoryChange::Delete(id) => deletes.push(id),
                HistoryChange::Compact(id, marker) => compactions.push((id, marker)),
            }
        }
        let mut changed = 0;
        if !deletes.is_empty() {
            let placeholders = vec!["?"; deletes.len()].join(",");
            changed += tx.execute(
                &format!("DELETE FROM loop_items WHERE id IN ({placeholders})"),
                rusqlite::params_from_iter(&deletes),
            )?;
        }
        let mut update = tx.prepare_cached("UPDATE loop_items SET metadata=?2 WHERE id=?1")?;
        let mut compact =
            tx.prepare_cached("UPDATE stand_in_history SET compacted=1 WHERE id=?1")?;
        for (id, marker) in compactions {
            changed += update.execute(params![id, marker])?;
            compact.execute([id])?;
        }
        Ok(changed)
    }
}
