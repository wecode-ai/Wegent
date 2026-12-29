// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[path = "message_sequence_store.rs"]
pub(super) mod message_sequences;
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

type StoreResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
const QUEUE: i64 = 1;
const GOAL: i64 = 2;
const COMMAND: i64 = 3;
pub(super) const QUOTA_RECHECK_POSITION: i64 = -1;
pub(super) const FILE_NAME: &str = "turn-queue-v2.sqlite";

#[derive(Default)]
pub(super) struct Changes {
    pub(super) isolation: Arc<Isolation>,
    pub(super) replace: bool,
    pub(super) keep_quota_rechecks: bool,
    pub(super) queued: Vec<(String, i64, SpawnTurnRequest)>,
    pub(super) moved: Vec<(String, i64)>,
    pub(super) removed: Vec<String>,
    pub(super) goals: Vec<(String, Option<SpawnTurnRequest>)>,
    pub(super) commands: Vec<(String, Option<command_journal::RuntimeCommand>)>,
}

#[derive(Default)]
pub(super) struct Isolation {
    pub(super) tasks: HashSet<String>,
    rows: Vec<(i64, Vec<u8>)>,
}

pub(super) const REPAIR: &str = "Quit Wework and restore the matching turn-queue-v2.sqlite and turn-queue-v2.key from backup, then reopen. To start empty, move both files and any SQLite sidecars to a backup directory while Wework is stopped.";

fn has_owner(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('records') WHERE name='owner')",
        [],
        |r| r.get(0),
    )
}

// Queue entries may share the same subtask (including an empty subtask ID).
#[cfg(test)]
pub(super) fn queue_entries<'a>(
    turns: impl IntoIterator<Item = &'a SpawnTurnRequest>,
) -> impl Iterator<Item = (String, &'a SpawnTurnRequest)> {
    queue_entries_with_seq(
        turns
            .into_iter()
            .enumerate()
            .map(|(pos, turn)| (pos as i64, turn)),
    )
    .map(|(key, _, turn)| (key, turn))
}

pub(super) fn queue_entries_with_seq<'a>(
    turns: impl IntoIterator<Item = (i64, &'a SpawnTurnRequest)>,
) -> impl Iterator<Item = (String, i64, &'a SpawnTurnRequest)> {
    let mut occurrences = HashMap::new();
    turns.into_iter().map(move |(seq, turn)| {
        let task = turn.local_task_id.as_str();
        let subtask = turn.request.subtask_id.as_str();
        let ordinal = occurrences.entry((task, subtask)).or_insert(0usize);
        let key = json!([task, subtask, *ordinal]).to_string();
        *ordinal += 1;
        (key, seq, turn)
    })
}

pub(super) fn key_path(path: &Path) -> PathBuf {
    path.with_extension("key")
}

fn open_private(path: &Path, exclusive: bool) -> std::io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.write(true);
    if exclusive {
        options.create_new(true);
    } else {
        options.create(true).truncate(false);
    }
    #[cfg(unix)]
    options.mode(0o600);
    options.open(path)
}

fn read_key(path: &Path) -> StoreResult<[u8; 32]> {
    fs::read(key_path(path))?
        .try_into()
        .map_err(|_| "Invalid runtime queue key length".into())
}

fn owner_aad(kind: i64, id: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(b"wework-turn-owner-v2")
        .chain_update(kind.to_be_bytes())
        .chain_update(id)
        .finalize()
        .into()
}

struct Codec {
    cipher: Aes256Gcm,
    index_key: [u8; 32],
}

impl Codec {
    fn new(key: &[u8; 32]) -> Self {
        let index_key = Sha256::new()
            .chain_update(b"wework-turn-index-v2")
            .chain_update(key)
            .finalize()
            .into();
        Self {
            cipher: Aes256Gcm::new(key.into()),
            index_key,
        }
    }

    fn id(&self, kind: i64, key: &str) -> [u8; 32] {
        Sha256::new()
            .chain_update(self.index_key)
            .chain_update(kind.to_be_bytes())
            .chain_update(key.as_bytes())
            .finalize()
            .into()
    }

    fn seal(&self, id: &[u8], value: &impl serde::Serialize) -> StoreResult<([u8; 12], Vec<u8>)> {
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|error| error.to_string())?;
        let plain = serde_json::to_vec(value)?;
        let data = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: id,
                },
            )
            .map_err(|_| "Failed to encrypt runtime queue record")?;
        Ok((nonce, data))
    }

    fn open<T: serde::de::DeserializeOwned>(
        &self,
        id: &[u8],
        nonce: &[u8],
        data: &[u8],
    ) -> StoreResult<T> {
        let nonce: &[u8; 12] = nonce
            .try_into()
            .map_err(|_| "Invalid runtime queue nonce")?;
        let plain = self
            .cipher
            .decrypt(Nonce::from_slice(nonce), Payload { msg: data, aad: id })
            .map_err(|_| "Failed to decrypt runtime queue record")?;
        Ok(serde_json::from_slice(&plain)?)
    }

    fn put(
        &self,
        db: &Connection,
        kind: i64,
        key: &str,
        position: i64,
        task: &str,
        value: &impl serde::Serialize,
    ) -> StoreResult<()> {
        let id = self.id(kind, key);
        let (nonce, data) = self.seal(&id, &(key, value))?;
        // Independently authenticated ownership permits isolating an unreadable payload.
        let mut owner_nonce = [0u8; 12];
        getrandom::fill(&mut owner_nonce).map_err(|e| e.to_string())?;
        let owner = self
            .cipher
            .encrypt(
                Nonce::from_slice(&owner_nonce),
                Payload {
                    msg: task.as_bytes(),
                    aad: &owner_aad(kind, &id),
                },
            )
            .map_err(|_| "Failed to encrypt queue record owner")?;
        let owner = [owner_nonce.as_slice(), owner.as_slice()].concat();
        db.execute("INSERT INTO records(kind,id,position,nonce,data,owner) VALUES(?,?,?,?,?,?)
                    ON CONFLICT(kind,id) DO UPDATE SET position=excluded.position,nonce=excluded.nonce,data=excluded.data,owner=excluded.owner",
                   params![kind, id.as_slice(), position, nonce.as_slice(), data, owner])?;
        Ok(())
    }

    fn delete(&self, db: &Connection, kind: i64, key: &str) -> StoreResult<()> {
        db.execute(
            "DELETE FROM records WHERE kind=? AND id=?",
            params![kind, self.id(kind, key).as_slice()],
        )?;
        Ok(())
    }
}

fn redact(turn: &mut SpawnTurnRequest) {
    if turn.platform_command.is_some() {
        let request = &mut turn.request;
        request.clear_backend_credentials();
        redact_execution_profile_secrets(&mut request.bot);
        redact_execution_profile_secrets(&mut request.model_config);
        redact_execution_profile_secrets(&mut request.validation_params);
        for server in &mut request.mcp_servers {
            redact_execution_profile_secrets(server);
        }
        let mut extra = Value::Object(std::mem::take(&mut request.extra));
        redact_execution_profile_secrets(&mut extra);
        if let Value::Object(fields) = extra {
            request.extra = fields;
        }
    }
    submitted_model::redact_persisted_submitted_interface(turn);
}

fn open_write_queue(path: &Path) -> StoreResult<Connection> {
    fs::create_dir_all(path.parent().ok_or("Missing queue directory")?)?;
    open_private(path, false)?;
    Ok(Connection::open(path)?)
}

fn prepare_write_queue(tx: &Connection, path: &Path) -> StoreResult<Codec> {
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version == 0 {
        tx.execute_batch("CREATE TABLE records(kind INTEGER NOT NULL,id BLOB NOT NULL,position INTEGER NOT NULL,nonce BLOB NOT NULL,data BLOB NOT NULL,owner BLOB,PRIMARY KEY(kind,id)) WITHOUT ROWID; PRAGMA user_version=2")?;
        if !key_path(path).try_exists()? {
            let mut key = [0u8; 32];
            getrandom::fill(&mut key).map_err(|e| e.to_string())?;
            let mut file = open_private(&key_path(path), true)?;
            file.write_all(&key)?;
            file.sync_all()?;
        }
    } else if version != 2 {
        return Err("Unknown runtime queue database version".into());
    }
    Ok(Codec::new(&read_key(path)?))
}

pub(super) fn write(path: &Path, changes: Changes) -> StoreResult<()> {
    let mut db = open_write_queue(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let codec = prepare_write_queue(&tx, path)?;
    if !has_owner(&tx)? {
        tx.execute("ALTER TABLE records ADD COLUMN owner BLOB", [])?;
    }
    if !changes.isolation.tasks.is_empty() {
        for (key, goal) in &changes.goals {
            changes.isolation.check(key)?;
            if let Some(turn) = goal {
                changes.isolation.check(&turn.local_task_id)?;
            }
        }
        for key in changes
            .removed
            .iter()
            .chain(changes.moved.iter().map(|(k, _)| k))
            .chain(changes.queued.iter().map(|(k, _, _)| k))
            .chain(changes.commands.iter().map(|(k, _)| k))
        {
            let parts: Vec<Value> = serde_json::from_str(key)?;
            changes.isolation.check(
                parts
                    .first()
                    .and_then(Value::as_str)
                    .ok_or("Invalid queue record key")?,
            )?;
        }
    }
    if changes.replace {
        if changes.isolation.rows.is_empty() {
            tx.execute(
                "DELETE FROM records WHERE NOT (? AND kind=? AND position=?)",
                params![changes.keep_quota_rechecks, QUEUE, QUOTA_RECHECK_POSITION],
            )?;
        } else {
            tx.execute_batch("CREATE TEMP TABLE preserved(kind INTEGER,id BLOB,PRIMARY KEY(kind,id)) WITHOUT ROWID")?;
            for (kind, id) in &changes.isolation.rows {
                tx.execute("INSERT INTO preserved VALUES(?,?)", params![kind, id])?;
            }
            tx.execute(
                "DELETE FROM records WHERE (kind,id) NOT IN (SELECT kind,id FROM preserved)
                 AND NOT (? AND kind=? AND position=?)",
                params![changes.keep_quota_rechecks, QUEUE, QUOTA_RECHECK_POSITION],
            )?;
        }
    }
    for key in changes.removed {
        codec.delete(&tx, QUEUE, &key)?;
    }
    for (key, pos) in changes.moved {
        tx.execute(
            "UPDATE records SET position=? WHERE kind=? AND id=?",
            params![pos, QUEUE, codec.id(QUEUE, &key).as_slice()],
        )?;
    }
    for (key, pos, mut turn) in changes.queued {
        redact(&mut turn);
        codec.put(&tx, QUEUE, &key, pos, &turn.local_task_id, &turn)?;
    }
    for (key, turn) in changes.goals {
        if let Some(mut turn) = turn {
            redact(&mut turn);
            codec.put(&tx, GOAL, &key, 0, &turn.local_task_id, &turn)?;
        } else {
            codec.delete(&tx, GOAL, &key)?;
        }
    }
    for (key, command) in changes.commands {
        if let Some(mut command) = command {
            redact(&mut command.turn);
            codec.put(&tx, COMMAND, &key, 0, &command.turn.local_task_id, &command)?;
        } else {
            codec.delete(&tx, COMMAND, &key)?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn read(path: &Path) -> StoreResult<turns::RuntimeTurnQueueState> {
    let mut state = turns::RuntimeTurnQueueState::default();
    if !path.try_exists()? {
        return Ok(state);
    }
    // An interrupted writer may leave a rollback journal that SQLite must recover on open.
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let tx = db.transaction()?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version == 0
        && tx.query_row("SELECT count(*) FROM sqlite_schema", [], |r| {
            r.get::<_, i64>(0)
        })? == 0
    {
        return Ok(state);
    }
    if version != 2 {
        return Err("Unknown runtime queue database version".into());
    }
    let codec = Codec::new(&read_key(path)?);
    let select = if has_owner(&tx)? {
        "SELECT kind,id,nonce,data,owner FROM records ORDER BY kind,position"
    } else {
        "SELECT kind,id,nonce,data,NULL FROM records ORDER BY kind,position"
    };
    let mut query = tx.prepare(select)?;
    let mut rows = query.query([])?;
    let mut owners = Vec::new();
    while let Some(row) = rows.next()? {
        let kind: i64 = row.get(0)?;
        let id: Vec<u8> = row.get(1)?;
        let task = match restore_record(&codec, row, kind, &id, &mut state) {
            Ok(task) => task,
            Err(error) => {
                let owner: Option<Vec<u8>> = row.get(4)?;
                let Some((nonce, data)) = owner.as_deref().and_then(|v| v.split_at_checked(12))
                else {
                    return Err(error);
                };
                let task = String::from_utf8(
                    codec
                        .cipher
                        .decrypt(
                            Nonce::from_slice(nonce),
                            Payload {
                                msg: data,
                                aad: &owner_aad(kind, &id),
                            },
                        )
                        .map_err(|_| "Cannot authenticate queue record owner")?,
                )?;
                log_executor_event(
                    "runtime queue task unavailable",
                    &[("task_id", task.clone()), ("error", error.to_string())],
                );
                state.isolation.tasks.insert(task.clone());
                task
            }
        };
        owners.push((task, kind, id));
    }
    let unavailable = &state.isolation.tasks;
    if !unavailable.is_empty() {
        state.isolation.rows = owners
            .into_iter()
            .filter(|(task, _, _)| unavailable.contains(task))
            .map(|(_, k, id)| (k, id))
            .collect();
        state
            .queued_turns
            .retain(|v| !unavailable.contains(&v.local_task_id));
        state
            .active_goal_turns
            .retain(|k, _| !unavailable.contains(k));
        state
            .commands
            .retain(|_, v| !unavailable.contains(&v.turn.local_task_id));
    }
    Ok(state)
}

impl Isolation {
    pub(super) fn check(&self, task: &str) -> StoreResult<()> {
        if self.tasks.contains(task) {
            return Err(format!("Runtime queue unavailable for task {task}. {REPAIR}").into());
        }
        Ok(())
    }
}

fn restore_record(
    codec: &Codec,
    row: &rusqlite::Row<'_>,
    kind: i64,
    id: &[u8],
    state: &mut turns::RuntimeTurnQueueState,
) -> StoreResult<String> {
    let nonce: [u8; 12] = row
        .get::<_, Vec<u8>>(2)?
        .try_into()
        .map_err(|_| "Invalid runtime queue nonce")?;
    let data: Vec<u8> = row.get(3)?;
    let plain = codec
        .cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &data,
                aad: id,
            },
        )
        .map_err(|_| "Failed to decrypt runtime queue record")?;
    let verify = |key: &str| -> StoreResult<()> {
        if codec.id(kind, key).as_slice() != id {
            return Err("Invalid runtime queue record identity".into());
        }
        Ok(())
    };
    let task = match kind {
        QUEUE | GOAL => {
            let (key, turn): (String, SpawnTurnRequest) = serde_json::from_slice(&plain)?;
            verify(&key)?;
            let task = turn.local_task_id.clone();
            if kind == QUEUE {
                state.queued_turns.push_back(turn);
            } else {
                state.active_goal_turns.insert(key.clone(), turn);
            }
            task
        }
        COMMAND => {
            let (key, command) =
                serde_json::from_slice::<(String, command_journal::RuntimeCommand)>(&plain)?;
            verify(&key)?;
            let task = command.turn.local_task_id.clone();
            state.commands.insert(key, command);
            task
        }
        _ => return Err("Unknown runtime queue record kind".into()),
    };
    Ok(task)
}
