// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable pending messages share the encrypted turn queue database. Separate
//! tables let existing queue readers continue to open the same database.

use super::*;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

const SEQUENCE_ID: i64 = 4;
const ITEM_ID: i64 = 5;
const BATCH_ID: i64 = 6;
const FOLLOWUP_ID: i64 = 7;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS message_sequences (
    owner BLOB PRIMARY KEY,
    task_nonce BLOB NOT NULL,
    task_data BLOB NOT NULL,
    revision INTEGER NOT NULL,
    next_position INTEGER NOT NULL,
    pending_count INTEGER NOT NULL,
    attempt TEXT,
    stop_reason TEXT,
    has_followups INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS message_sequences_recoverable ON message_sequences(owner)
    WHERE pending_count > 0 OR has_followups = 1;
CREATE TABLE IF NOT EXISTS message_sequence_items (
    owner BLOB NOT NULL,
    position INTEGER NOT NULL,
    id BLOB NOT NULL,
    nonce BLOB NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY(owner, position),
    UNIQUE(owner, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS message_sequence_batches (
    owner BLOB NOT NULL,
    id BLOB NOT NULL,
    fingerprint BLOB NOT NULL,
    PRIMARY KEY(owner, id)
) WITHOUT ROWID;
";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work::handler) enum Mode {
    Normal,
    Plan,
    Goal,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::runtime_work::handler) struct Step {
    pub id: String,
    pub mode: Mode,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_context: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::runtime_work::handler) struct Batch {
    pub id: String,
    pub steps: Vec<Step>,
}

impl Batch {
    pub(in crate::runtime_work::handler) fn validate(&self) -> Result<(), AppIpcError> {
        let invalid = || {
            AppIpcError::new(
                "bad_request",
                "A message group requires unique IDs and content for every item",
            )
        };
        if self.steps.is_empty() || !sequence_id_valid(&self.id) {
            return Err(invalid());
        }
        let mut ids = HashSet::with_capacity(self.steps.len());
        for step in &self.steps {
            if !step.is_valid() || !ids.insert(step.id.as_str()) {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

impl Step {
    pub(in crate::runtime_work::handler) fn is_valid(&self) -> bool {
        sequence_id_valid(&self.id)
            && (!self.content.trim().is_empty()
                || (self.mode != Mode::Goal
                    && (!self.attachments.is_empty() || !self.attachment_ids.is_empty())))
            && self.attachments.iter().all(Value::is_object)
            && self.attachment_ids.iter().all(|id| *id > 0)
            && self
                .additional_context
                .as_ref()
                .is_none_or(Value::is_object)
    }
}

fn sequence_id_valid(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id == id.trim()
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work::handler) struct Snapshot {
    pub revision: i64,
    pub steps: Vec<Step>,
    pub attempt: Option<String>,
    pub stop_reason: Option<String>,
}

pub(in crate::runtime_work::handler) enum AppendResult {
    Stored { revision: i64 },
    Duplicate { revision: i64 },
    ConflictingBatch,
    ConflictingStep,
    SessionChanged,
    NoPending,
}

#[derive(Clone, Copy)]
pub(in crate::runtime_work::handler) enum Admission<'a> {
    Group,
    Creation { command: &'a str, task_exists: bool },
    FollowUp,
}

fn has_sequences(tx: &Connection) -> StoreResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='message_sequences')",
        [],
        |row| row.get(0),
    )?)
}

pub(in crate::runtime_work::handler) fn delete_sequence(
    path: &Path,
    task: &str,
) -> StoreResult<()> {
    if !path.try_exists()? {
        return Ok(());
    }
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !has_sequences(&tx)? {
        return Ok(());
    }
    let codec = prepare_write_queue(&tx, path)?;
    let owner = codec.id(SEQUENCE_ID, task);
    for table in [
        "message_sequence_items",
        "message_sequence_batches",
        "message_sequences",
    ] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE owner=?"),
            [owner.as_slice()],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn item_id(codec: &Codec, task: &str, step: &str) -> [u8; 32] {
    codec.id(ITEM_ID, &json!([task, step]).to_string())
}

#[derive(Debug, Deserialize, Serialize)]
struct SequenceOwner {
    task: String,
    session: Option<String>,
}

fn read_owner(db: &Connection, codec: &Codec, owner: &[u8]) -> StoreResult<Option<SequenceOwner>> {
    let encrypted: Option<(Vec<u8>, Vec<u8>)> = db
        .query_row(
            "SELECT task_nonce,task_data FROM message_sequences WHERE owner=?",
            [owner],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    encrypted
        .map(|(nonce, data)| decode_owner(codec, owner, &nonce, &data))
        .transpose()
}

fn decode_owner(
    codec: &Codec,
    owner: &[u8],
    nonce: &[u8],
    data: &[u8],
) -> StoreResult<SequenceOwner> {
    let record: SequenceOwner = codec.open(owner, nonce, data)?;
    if codec.id(SEQUENCE_ID, &record.task).as_slice() != owner {
        return Err("Invalid message sequence owner identity".into());
    }
    Ok(record)
}

#[derive(Debug, Default)]
struct Header {
    revision: i64,
    next_position: i64,
    pending_count: i64,
    attempt: Option<String>,
    stop_reason: Option<String>,
}

fn read_header(db: &Connection, owner: &[u8]) -> StoreResult<Header> {
    Ok(db.query_row(
        "SELECT revision,next_position,attempt,stop_reason,pending_count FROM message_sequences WHERE owner=?",
        [owner],
        |row| Ok(Header {
            revision: row.get(0)?,
            next_position: row.get(1)?,
            attempt: row.get(2)?,
            stop_reason: row.get(3)?,
                pending_count: row.get(4)?,
        }),
    ).optional()?.unwrap_or_default())
}

fn decode_step(codec: &Codec, task: &str, row: &rusqlite::Row<'_>) -> StoreResult<Step> {
    let id: Vec<u8> = row.get(0)?;
    let nonce: Vec<u8> = row.get(1)?;
    let data: Vec<u8> = row.get(2)?;
    let step: Step = codec.open(&id, &nonce, &data)?;
    if item_id(codec, task, &step.id).as_slice() != id {
        return Err("Invalid message sequence item identity".into());
    }
    Ok(step)
}

fn select_head(
    db: &Connection,
    codec: &Codec,
    task: &str,
    owner: &[u8],
) -> StoreResult<Option<Step>> {
    let mut query = db.prepare(
        "SELECT id,nonce,data FROM message_sequence_items WHERE owner=? ORDER BY position LIMIT 1",
    )?;
    let mut rows = query.query([owner])?;
    rows.next()?
        .map(|row| decode_step(codec, task, row))
        .transpose()
}

#[derive(Debug, PartialEq)]
pub(in crate::runtime_work::handler) struct Head {
    pub step: Step,
    pub attempt: Option<String>,
    pub stop_reason: Option<String>,
    pub session: Option<String>,
}

pub(in crate::runtime_work::handler) fn has_pending_steps(
    path: &Path,
    task: &str,
) -> StoreResult<bool> {
    if !path.try_exists()? {
        return Ok(false);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !has_sequences(&db)? {
        return Ok(false);
    }
    let codec = Codec::new(&read_key(path)?);
    let header = read_header(&db, &codec.id(SEQUENCE_ID, task))?;
    Ok(header.pending_count != 0 || header.attempt.is_some())
}

pub(in crate::runtime_work::handler) fn read_head(
    path: &Path,
    task: &str,
) -> StoreResult<Option<Head>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    if !has_sequences(&tx)? {
        return Ok(None);
    }
    let codec = Codec::new(&read_key(path)?);
    let owner = codec.id(SEQUENCE_ID, task);
    let header = read_header(&tx, &owner)?;
    let session = read_owner(&tx, &codec, &owner)?.and_then(|record| record.session);
    Ok(select_head(&tx, &codec, task, &owner)?.map(|step| Head {
        step,
        session,
        attempt: header.attempt,
        stop_reason: header.stop_reason,
    }))
}

pub(in crate::runtime_work::handler) fn claim_head(
    path: &Path,
    task: &str,
    expected_step: &str,
    session: &str,
) -> StoreResult<Option<Head>> {
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_sequences(&tx)? {
        return Ok(None);
    }
    let owner = codec.id(SEQUENCE_ID, task);
    let Some(head) = select_head(&tx, &codec, task, &owner)? else {
        return Ok(None);
    };
    let current = read_owner(&tx, &codec, &owner)?;
    if head.id != expected_step
        || current
            .as_ref()
            .and_then(|record| record.session.as_deref())
            .is_some_and(|expected| expected != session)
    {
        return Ok(None);
    }
    let attempt = uuid::Uuid::new_v4().to_string();
    let claimed = tx.execute(
        "UPDATE message_sequences SET attempt=?,revision=revision+1
         WHERE owner=? AND attempt IS NULL AND stop_reason IS NULL",
        params![attempt, owner.as_slice()],
    )? == 1;
    if claimed && current.is_some_and(|record| record.session.is_none()) {
        let (nonce, data) = codec.seal(
            &owner,
            &SequenceOwner {
                task: task.into(),
                session: Some(session.into()),
            },
        )?;
        tx.execute(
            "UPDATE message_sequences SET task_nonce=?,task_data=? WHERE owner=?",
            params![nonce.as_slice(), data, owner.as_slice()],
        )?;
    }
    tx.commit()?;
    Ok(claimed.then_some(Head {
        step: head,
        attempt: Some(attempt),
        stop_reason: None,
        session: Some(session.into()),
    }))
}

pub(in crate::runtime_work::handler) fn finish_head(
    path: &Path,
    task: &str,
    attempt: &str,
    stop_reason: Option<&str>,
    session: Option<&str>,
) -> StoreResult<bool> {
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_sequences(&tx)? {
        return Ok(false);
    }
    let owner = codec.id(SEQUENCE_ID, task);
    let header = read_header(&tx, &owner)?;
    let resolving_recovery = match header.stop_reason.as_deref() {
        Some("recovery_required") => stop_reason != Some("recovery_required"),
        Some("dispatch_rejected") => {
            !matches!(stop_reason, Some("recovery_required" | "dispatch_rejected"))
        }
        _ => false,
    };
    if header.attempt.as_deref() != Some(attempt)
        || (header.stop_reason.is_some() && !resolving_recovery)
    {
        return Ok(false);
    }
    if let Some(reason) = stop_reason {
        tx.execute(
            "UPDATE message_sequences SET stop_reason=?,revision=revision+1 WHERE owner=?",
            params![reason, owner.as_slice()],
        )?;
    } else {
        if let (Some(mut record), Some(session)) = (read_owner(&tx, &codec, &owner)?, session) {
            if record.session.is_none() {
                record.session = Some(session.into());
                let (nonce, data) = codec.seal(&owner, &record)?;
                tx.execute(
                    "UPDATE message_sequences SET task_nonce=?,task_data=? WHERE owner=?",
                    params![nonce.as_slice(), data, owner.as_slice()],
                )?;
            }
        }
        tx.execute(
            "DELETE FROM message_sequence_items WHERE owner=? AND position=(
                SELECT MIN(position) FROM message_sequence_items WHERE owner=?
            )",
            params![owner.as_slice(), owner.as_slice()],
        )?;
        tx.execute(
            "UPDATE message_sequences SET attempt=NULL,stop_reason=NULL,revision=revision+1,pending_count=pending_count-1 WHERE owner=?",
            [owner.as_slice()],
        )?;
    }
    tx.commit()?;
    Ok(true)
}

pub(in crate::runtime_work::handler) fn pause_sequence(
    path: &Path,
    task: &str,
    reason: &str,
) -> StoreResult<bool> {
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_sequences(&tx)? {
        return Ok(false);
    }
    let owner = codec.id(SEQUENCE_ID, task);
    let header = read_header(&tx, &owner)?;
    if header.attempt.is_some()
        && select_head(&tx, &codec, task, &owner)?.is_some_and(|step| step.mode != Mode::Goal)
    {
        return Ok(false);
    }
    let changed = tx.execute(
        "UPDATE message_sequences SET stop_reason=?,revision=revision+1
         WHERE owner=? AND pending_count>0 AND stop_reason IS NULL",
        params![reason, owner.as_slice()],
    )? == 1;
    tx.commit()?;
    Ok(changed)
}

pub(in crate::runtime_work::handler) struct SequenceRecovery {
    pub tasks: Vec<(String, bool, bool)>,
    pub complete: bool,
}

pub(in crate::runtime_work::handler) fn recoverable_tasks(
    path: &Path,
) -> StoreResult<SequenceRecovery> {
    let mut recovery = SequenceRecovery {
        tasks: Vec::new(),
        complete: true,
    };
    if !path.try_exists()? {
        return Ok(recovery);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !has_sequences(&db)? {
        return Ok(recovery);
    }
    let codec = Codec::new(&read_key(path)?);
    let mut statement = db.prepare(
        "SELECT owner,task_nonce,task_data,pending_count>0,has_followups FROM message_sequences
         WHERE pending_count>0 OR has_followups=1",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        match pending_task(&codec, row) {
            Ok(task) => recovery.tasks.push(task),
            Err(_) => {
                recovery.complete = false;
                log_executor_event("pending message sequence owner is unreadable", &[]);
            }
        }
    }
    Ok(recovery)
}

fn pending_task(codec: &Codec, row: &rusqlite::Row<'_>) -> StoreResult<(String, bool, bool)> {
    let owner: Vec<u8> = row.get(0)?;
    let nonce: Vec<u8> = row.get(1)?;
    let data: Vec<u8> = row.get(2)?;
    Ok((
        decode_owner(codec, &owner, &nonce, &data)?.task,
        row.get(3)?,
        row.get(4)?,
    ))
}

pub(in crate::runtime_work::handler) fn read_sequence(
    path: &Path,
    task: &str,
) -> StoreResult<Snapshot> {
    if !path.try_exists()? {
        return Ok(Snapshot::default());
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    if !has_sequences(&tx)? {
        return Ok(Snapshot::default());
    }
    let codec = Codec::new(&read_key(path)?);
    let owner = codec.id(SEQUENCE_ID, task);
    let header = read_header(&tx, &owner)?;
    let mut select = tx.prepare(
        "SELECT id, nonce, data FROM message_sequence_items WHERE owner=? ORDER BY position",
    )?;
    let mut rows = select.query([owner.as_slice()])?;
    let mut steps = Vec::new();
    while let Some(row) = rows.next()? {
        steps.push(decode_step(&codec, task, row)?);
    }
    Ok(Snapshot {
        revision: header.revision,
        steps,
        attempt: header.attempt,
        stop_reason: header.stop_reason,
    })
}

pub(in crate::runtime_work::handler) fn append_sequence(
    path: &Path,
    task: &str,
    batch: &Batch,
    session: Option<&str>,
    admission: Admission<'_>,
) -> StoreResult<AppendResult> {
    let followup = matches!(admission, Admission::FollowUp);
    if followup && !path.try_exists()? {
        return Ok(AppendResult::NoPending);
    }
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_sequences(&tx)? {
        if followup {
            return Ok(AppendResult::NoPending);
        }
        tx.execute_batch(TABLES)?;
    }
    let owner = codec.id(SEQUENCE_ID, task);
    let batch_id = codec.id(
        if followup { FOLLOWUP_ID } else { BATCH_ID },
        &json!([task, batch.id]).to_string(),
    );
    let header = read_header(&tx, &owner)?;
    let mut position = header.next_position;
    if let Some(receipt) = existing_batch(&tx, &owner, &batch_id, batch, header.revision)? {
        return Ok(receipt);
    }

    let existing_session = read_owner(&tx, &codec, &owner)?.and_then(|record| record.session);
    let has_items = header.pending_count > 0;
    let initial_attempt = match admission {
        Admission::Creation {
            command,
            task_exists,
        } => {
            if task_exists || header.revision != 0 {
                return Ok(AppendResult::ConflictingBatch);
            }
            Some(command)
        }
        Admission::FollowUp if !has_items => return Ok(AppendResult::NoPending),
        _ => None,
    };
    if has_items
        && existing_session
            .as_deref()
            .is_some_and(|expected| Some(expected) != session)
    {
        return Ok(AppendResult::SessionChanged);
    }
    {
        let mut append = tx.prepare(
            "INSERT INTO message_sequence_items(owner,position,id,nonce,data)
             VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING",
        )?;
        for step in &batch.steps {
            let id = item_id(&codec, task, &step.id);
            let (nonce, data) = codec.seal(&id, step)?;
            let inserted = append.execute(params![
                owner.as_slice(),
                position,
                id.as_slice(),
                nonce.as_slice(),
                data
            ])?;
            if inserted == 0 {
                return Ok(AppendResult::ConflictingStep);
            }
            position += 1;
        }
    }
    let revision = header.revision + 1;
    let (task_nonce, task_data) = codec.seal(
        &owner,
        &SequenceOwner {
            task: task.into(),
            session: session.map(str::to_owned),
        },
    )?;
    tx.execute(
        "INSERT INTO message_sequences(owner,task_nonce,task_data,revision,next_position,pending_count,attempt,has_followups) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision,next_position=excluded.next_position,
          task_nonce=excluded.task_nonce,task_data=excluded.task_data,
          has_followups=message_sequences.has_followups OR excluded.has_followups,
          pending_count=message_sequences.pending_count+excluded.pending_count",
        params![owner.as_slice(), task_nonce.as_slice(), task_data, revision, position, batch.steps.len() as i64, initial_attempt, followup],
    )?;
    let fingerprint = Sha256::digest(serde_json::to_vec(&batch.steps)?);
    tx.execute(
        "INSERT INTO message_sequence_batches(owner,id,fingerprint) VALUES(?,?,?)",
        params![
            owner.as_slice(),
            batch_id.as_slice(),
            fingerprint.as_slice()
        ],
    )?;
    tx.commit()?;
    Ok(AppendResult::Stored { revision })
}

pub(in crate::runtime_work::handler) fn read_followup(
    path: &Path,
    task: &str,
    batch: &Batch,
    allow_append: bool,
    check_owner: bool,
) -> StoreResult<Option<AppendResult>> {
    let (receipt, pending) = read_batch_receipt(path, task, batch, FOLLOWUP_ID, check_owner)?;
    Ok(receipt.or_else(|| (!allow_append || !pending).then_some(AppendResult::NoPending)))
}

pub(in crate::runtime_work::handler) fn read_group_receipt(
    path: &Path,
    task: &str,
    batch: &Batch,
) -> StoreResult<Option<AppendResult>> {
    read_batch_receipt(path, task, batch, BATCH_ID, false).map(|(receipt, _)| receipt)
}

fn read_batch_receipt(
    path: &Path,
    task: &str,
    batch: &Batch,
    kind: i64,
    check_owner: bool,
) -> StoreResult<(Option<AppendResult>, bool)> {
    if !path.try_exists()? {
        return Ok((None, false));
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    if !has_sequences(&tx)? {
        return Ok((None, false));
    }
    let codec = Codec::new(&read_key(path)?);
    let owner = codec.id(SEQUENCE_ID, task);
    let id = codec.id(kind, &json!([task, batch.id]).to_string());
    let header = read_header(&tx, &owner)?;
    if check_owner && header.revision > 0 {
        read_owner(&tx, &codec, &owner)?;
    }
    let receipt = existing_batch(&tx, &owner, &id, batch, header.revision)?;
    Ok((receipt, header.pending_count > 0))
}

fn existing_batch(
    tx: &Connection,
    owner: &[u8],
    id: &[u8],
    batch: &Batch,
    revision: i64,
) -> StoreResult<Option<AppendResult>> {
    let previous: Option<Vec<u8>> = tx
        .query_row(
            "SELECT fingerprint FROM message_sequence_batches WHERE owner=? AND id=?",
            params![owner, id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(previous) = previous else {
        return Ok(None);
    };
    let fingerprint = Sha256::digest(serde_json::to_vec(&batch.steps)?);
    Ok(Some(if previous == fingerprint[..] {
        AppendResult::Duplicate { revision }
    } else {
        AppendResult::ConflictingBatch
    }))
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(in crate::runtime_work::handler) enum Mutation {
    Edit { step: Box<Step> },
    Remove { id: String },
    Move { id: String, direction: Direction },
    Retry,
    Resume,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::runtime_work::handler) enum Direction {
    Up,
    Down,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::runtime_work::handler) enum MutationResult {
    Updated(i64),
    Stale(i64),
    NotEditable,
}

pub(in crate::runtime_work::handler) fn change_sequence(
    path: &Path,
    task: &str,
    expected_revision: i64,
    change: Mutation,
) -> StoreResult<MutationResult> {
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_sequences(&tx)? {
        return Ok(MutationResult::NotEditable);
    }
    let owner = codec.id(SEQUENCE_ID, task);
    let header = read_header(&tx, &owner)?;
    if header.revision != expected_revision {
        return Ok(MutationResult::Stale(header.revision));
    }
    let changed = match change {
        Mutation::Retry
            if header.attempt.is_some()
                && header
                    .stop_reason
                    .as_deref()
                    .is_some_and(|reason| reason != "recovery_required") =>
        {
            tx.execute(
                "UPDATE message_sequences SET attempt=NULL,stop_reason=NULL WHERE owner=?",
                [owner.as_slice()],
            )? == 1
        }
        Mutation::Resume if header.attempt.is_none() && header.stop_reason.is_some() => {
            tx.execute(
                "UPDATE message_sequences SET stop_reason=NULL WHERE owner=?",
                [owner.as_slice()],
            )? == 1
        }
        Mutation::Retry | Mutation::Resume => false,
        other => change_entry(&tx, &codec, task, &owner, &header, other)?,
    };
    if !changed {
        return Ok(MutationResult::NotEditable);
    }
    let revision = header.revision + 1;
    tx.execute(
        "UPDATE message_sequences SET revision=? WHERE owner=?",
        params![revision, owner.as_slice()],
    )?;
    tx.commit()?;
    Ok(MutationResult::Updated(revision))
}

fn change_entry(
    tx: &Connection,
    codec: &Codec,
    task: &str,
    owner: &[u8],
    header: &Header,
    change: Mutation,
) -> StoreResult<bool> {
    let id = match &change {
        Mutation::Edit { step } => item_id(codec, task, &step.id),
        Mutation::Remove { id } | Mutation::Move { id, .. } => item_id(codec, task, id),
        Mutation::Retry | Mutation::Resume => return Ok(false),
    };
    let positions: Option<(i64, i64)> = tx
        .query_row(
            "SELECT position,(SELECT MIN(position) FROM message_sequence_items WHERE owner=?1)
         FROM message_sequence_items WHERE owner=?1 AND id=?2",
            params![owner, id.as_slice()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((position, first)) = positions else {
        return Ok(false);
    };
    let claimed = header.attempt.is_some();
    if claimed && first == position {
        if !matches!(change, Mutation::Remove { .. }) || header.stop_reason.is_none() {
            return Ok(false);
        }
        tx.execute(
            "UPDATE message_sequences SET attempt=NULL WHERE owner=?",
            [owner],
        )?;
    }

    match change {
        Mutation::Edit { step } if step.is_valid() => {
            let (nonce, data) = codec.seal(&id, &step)?;
            Ok(tx.execute(
                "UPDATE message_sequence_items SET nonce=?,data=? WHERE owner=? AND id=?",
                params![nonce.as_slice(), data, owner, id.as_slice()],
            )? == 1)
        }
        Mutation::Remove { .. } => {
            tx.execute(
                "DELETE FROM message_sequence_items WHERE owner=? AND id=?",
                params![owner, id.as_slice()],
            )?;
            tx.execute(
                "UPDATE message_sequences SET pending_count=pending_count-1,
                 stop_reason=CASE WHEN pending_count=1 THEN NULL ELSE stop_reason END WHERE owner=?",
                [owner],
            )?;
            Ok(true)
        }
        Mutation::Move { direction, .. } => {
            move_entry(tx, owner, direction, position, claimed.then_some(first))
        }
        _ => Ok(false),
    }
}

fn move_entry(
    tx: &Connection,
    owner: &[u8],
    direction: Direction,
    position: i64,
    fixed_position: Option<i64>,
) -> StoreResult<bool> {
    let query = match direction {
        Direction::Up => {
            "SELECT MAX(position) FROM message_sequence_items WHERE owner=? AND position<?"
        }
        Direction::Down => {
            "SELECT MIN(position) FROM message_sequence_items WHERE owner=? AND position>?"
        }
    };
    let neighbor: Option<i64> = tx.query_row(query, params![owner, position], |row| row.get(0))?;
    let Some(neighbor) = neighbor.filter(|candidate| fixed_position != Some(*candidate)) else {
        return Ok(false);
    };
    for (source, target) in [(position, -1), (neighbor, position), (-1, neighbor)] {
        tx.execute(
            "UPDATE message_sequence_items SET position=? WHERE owner=? AND position=?",
            params![target, owner, source],
        )?;
    }
    Ok(true)
}

#[cfg(test)]
#[path = "message_sequence_store_tests.rs"]
mod tests;
