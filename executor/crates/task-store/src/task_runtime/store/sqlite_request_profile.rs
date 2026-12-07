// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    cell::RefCell,
    collections::HashMap,
    ffi::{c_int, c_uint, c_void, CStr},
    future::{poll_fn, Future},
    pin::pin,
    ptr,
};

use rusqlite::{ffi, Connection};

#[derive(Clone, Copy, Default)]
pub struct SqliteRequestWork {
    pub statements: usize,
    pub vm_steps: usize,
}

struct RequestProfile {
    request_id: String,
    work: SqliteRequestWork,
    starts: HashMap<usize, c_int>,
}

thread_local! {
    static PROFILE: RefCell<Option<RequestProfile>> = const { RefCell::new(None) };
}

struct RestoreProfile<'a> {
    previous: Option<RequestProfile>,
    current: &'a mut Option<RequestProfile>,
}

impl Drop for RestoreProfile<'_> {
    fn drop(&mut self) {
        *self.current = PROFILE.replace(self.previous.take());
    }
}

pub(super) fn sqlite_profile_request_id() -> String {
    PROFILE
        .with_borrow(|profile| profile.as_ref().map(|profile| profile.request_id.clone()))
        .unwrap_or_default()
}

pub fn sqlite_request_profile_enabled() -> bool {
    std::env::var_os("WEWORK_PROFILE_TASK_STORE_SQLITE").is_some()
}

/// Count completed top-level statements and instructions on the local Issue store connections
/// used by this request. Callbacks from other requests use their own scope.
pub async fn profile_sqlite_request<T>(
    request_id: String,
    operation: impl Future<Output = T>,
) -> (T, SqliteRequestWork) {
    let mut profile = Some(RequestProfile {
        request_id,
        work: SqliteRequestWork::default(),
        starts: HashMap::new(),
    });
    let mut operation = pin!(operation);
    let result = poll_fn(|context| {
        // Only install the profile during this poll. Other tasks on this
        // worker cannot inherit it while the request is waiting for I/O.
        let previous = PROFILE.replace(profile.take());
        let _restore = RestoreProfile {
            previous,
            current: &mut profile,
        };
        operation.as_mut().poll(context)
    })
    .await;
    (result, profile.expect("request profile restored").work)
}

pub(super) fn attach_profile(connection: &mut Connection) {
    if sqlite_request_profile_enabled() {
        install_profile(connection);
    }
}

fn install_profile(connection: &mut Connection) {
    // The callback has no context pointer and lives as long as the connection.
    unsafe {
        ffi::sqlite3_trace_v2(
            connection.handle(),
            (ffi::SQLITE_TRACE_STMT | ffi::SQLITE_TRACE_PROFILE) as c_uint,
            Some(record_statement),
            ptr::null_mut(),
        );
    }
}

unsafe extern "C" fn record_statement(
    event: c_uint,
    _context: *mut c_void,
    statement: *mut c_void,
    _elapsed: *mut c_void,
) -> c_int {
    let _ = PROFILE.try_with(|profile| {
        let mut profile = profile.borrow_mut();
        let Some(profile) = profile.as_mut() else {
            return;
        };
        // Both trace events supply the same live statement. Read the
        // cumulative counter without resetting it for other diagnostics.
        let key = statement as usize;
        let statement = statement.cast::<ffi::sqlite3_stmt>();
        let steps =
            unsafe { ffi::sqlite3_stmt_status(statement, ffi::SQLITE_STMTSTATUS_VM_STEP, 0) };
        if event == ffi::SQLITE_TRACE_STMT as c_uint {
            // Trigger invocations also emit STMT with the parent's pointer.
            profile.starts.entry(key).or_insert(steps);
            return;
        }
        let start = profile.starts.remove(&key).unwrap_or_default();
        let sql = unsafe { ffi::sqlite3_sql(statement) };
        if sql.is_null() {
            return;
        }
        let sql = unsafe { CStr::from_ptr(sql) }.to_bytes();
        let verb = sql
            .split(|byte| byte.is_ascii_whitespace())
            .find(|word| !word.is_empty());
        if verb.is_some_and(|verb| {
            [b"BEGIN".as_slice(), b"COMMIT", b"ROLLBACK"]
                .iter()
                .any(|keyword| verb.eq_ignore_ascii_case(keyword))
        }) {
            return;
        }
        profile.work.statements += 1;
        profile.work.vm_steps += steps.saturating_sub(start).max(0) as usize;
    });
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::StatementStatus;

    #[test]
    fn profiles_each_execution_of_a_cached_statement() {
        let mut connection = Connection::open_in_memory().unwrap();
        install_profile(&mut connection);
        let mut statement = connection.prepare_cached("SELECT ?1").unwrap();
        let read = |statement: &mut rusqlite::Statement<'_>| {
            statement
                .query_row([7], |row| row.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(read(&mut statement), 7);
        let prior = statement.get_status(StatementStatus::VmStep);
        let operation = profile_sqlite_request("cached".into(), async {
            connection.execute_batch("BEGIN").unwrap();
            assert_eq!(read(&mut statement), 7);
            assert_eq!(read(&mut statement), 7);
            connection.execute_batch("COMMIT").unwrap();
        });
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        let std::task::Poll::Ready((_, work)) = pin!(operation).poll(&mut context) else {
            panic!("synchronous SQLite work should finish on its first poll");
        };
        let total = statement.get_status(StatementStatus::VmStep);
        assert_eq!(work.statements, 2);
        assert!(work.vm_steps > 0);
        assert_eq!(work.vm_steps, (total - prior) as usize);
    }
}
