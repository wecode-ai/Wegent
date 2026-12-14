// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Writer transactions for the Wework transcript lease APIs.
//!
//! `app.services.wework_transcript_service` runs every lease mutation in the
//! request-scoped SQLAlchemy session: `get_transcript(..., for_update=True)`
//! takes the row lock, the dirty flush updates the row, and `db.commit()` ends
//! the transaction, while a `WeworkTranscriptError` leaves the session to
//! `db.rollback()`. The locking read and its write stay on one transaction
//! connection. In a Replay build, `brz-mysql` rejects a pool-level locking read.
//!
//! `Mysql::with_transaction` commits on `Ok` and rolls back on `Err`, so a lease
//! rejection is carried out of the closure through
//! [`wegent_backend_persistence::transaction_outcome::Completion`], the same helper the other
//! source sessions with a non-database outcome use.

pub(crate) use wegent_backend_persistence::transaction_outcome::{Completion, run};
