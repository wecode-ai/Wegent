// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::LocalTaskStore;
use std::cell::RefCell;

thread_local! {
    static STATEMENTS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// Profile completed executions, including cached statements. SQLite supplies the
/// unexpanded SQL and classifies CTEs and RETURNING via the prepared statement.
pub(super) fn check<T>(
    store: &LocalTaskStore,
    name: &str,
    max_reads: usize,
    max_writes: usize,
    operation: impl FnOnce() -> T,
) -> T {
    STATEMENTS.with_borrow_mut(Vec::clear);
    store.connection().unwrap().profile(Some(|sql, _| {
        STATEMENTS.with_borrow_mut(|statements| statements.push(sql.to_owned()));
    }));
    let result = operation();
    let mut connection = store.connection().unwrap();
    connection.profile(None);
    let mut reads = 0;
    let mut writes = 0;
    for sql in STATEMENTS.take() {
        // Budget data access independently of transaction boundaries.
        match sql
            .split_whitespace()
            .next()
            .unwrap()
            .to_ascii_uppercase()
            .as_str()
        {
            "BEGIN" | "COMMIT" | "ROLLBACK" => continue,
            _ if connection.prepare(&sql).unwrap().readonly() => reads += 1,
            _ => writes += 1,
        }
    }
    eprintln!("{name}: {reads} SQLite reads, {writes} writes");
    assert!(
        reads <= max_reads && writes <= max_writes,
        "{name}: {reads}/{max_reads} SQLite reads, {writes}/{max_writes} writes"
    );
    result
}
