// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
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
pub(super) const FILE_NAME: &str = "turn-queue-v2.sqlite";

#[derive(Default)]
pub(super) struct Changes {
    pub(super) replace: bool,
    pub(super) queued: Vec<(String, i64, SpawnTurnRequest)>,
    pub(super) moved: Vec<(String, i64)>,
    pub(super) removed: Vec<String>,
    pub(super) goals: Vec<(String, Option<SpawnTurnRequest>)>,
    pub(super) commands: Vec<(String, Option<command_journal::RuntimeCommand>)>,
}

// Queue entries may share the same subtask (including an empty subtask ID).
pub(super) fn queue_entries(
    turns: &VecDeque<SpawnTurnRequest>,
) -> impl Iterator<Item = (String, &SpawnTurnRequest)> {
    let mut occurrences = HashMap::new();
    turns.iter().map(move |turn| {
        let task = turn.local_task_id.as_str();
        let subtask = turn.request.subtask_id.as_str();
        let ordinal = occurrences.entry((task, subtask)).or_insert(0usize);
        let key = json!([task, subtask, *ordinal]).to_string();
        *ordinal += 1;
        (key, turn)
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

    fn put(
        &self,
        db: &Connection,
        kind: i64,
        key: &str,
        position: i64,
        value: &impl serde::Serialize,
    ) -> StoreResult<()> {
        let id = self.id(kind, key);
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        let plain = serde_json::to_vec(&(key, value))?;
        let data = self
            .cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &id,
                },
            )
            .map_err(|_| "Failed to encrypt runtime queue record")?;
        db.execute("INSERT INTO records(kind,id,position,nonce,data) VALUES(?,?,?,?,?)
                    ON CONFLICT(kind,id) DO UPDATE SET position=excluded.position,nonce=excluded.nonce,data=excluded.data",
                   params![kind, id.as_slice(), position, nonce.as_slice(), data])?;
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

pub(super) fn write(path: &Path, changes: Changes) -> StoreResult<()> {
    fs::create_dir_all(path.parent().ok_or("Missing queue directory")?)?;
    open_private(path, false)?;
    let mut db = Connection::open(path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version == 0 {
        tx.execute_batch("CREATE TABLE records(kind INTEGER NOT NULL,id BLOB NOT NULL,position INTEGER NOT NULL,nonce BLOB NOT NULL,data BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID; PRAGMA user_version=2")?;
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
    let codec = Codec::new(&read_key(path)?);
    if changes.replace {
        tx.execute("DELETE FROM records", [])?;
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
        codec.put(&tx, QUEUE, &key, pos, &turn)?;
    }
    for (key, turn) in changes.goals {
        if let Some(mut turn) = turn {
            redact(&mut turn);
            codec.put(&tx, GOAL, &key, 0, &turn)?;
        } else {
            codec.delete(&tx, GOAL, &key)?;
        }
    }
    for (key, command) in changes.commands {
        if let Some(mut command) = command {
            redact(&mut command.turn);
            codec.put(&tx, COMMAND, &key, 0, &command)?;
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
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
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
    let mut query = tx.prepare("SELECT kind,id,nonce,data FROM records ORDER BY kind,position")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let kind: i64 = row.get(0)?;
        let id: Vec<u8> = row.get(1)?;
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
                    aad: &id,
                },
            )
            .map_err(|_| "Failed to decrypt runtime queue record")?;
        let key = match kind {
            QUEUE | GOAL => {
                let (key, turn): (String, SpawnTurnRequest) = serde_json::from_slice(&plain)?;
                if kind == QUEUE {
                    state.queued_turns.push_back(turn);
                } else {
                    state.active_goal_turns.insert(key.clone(), turn);
                }
                key
            }
            COMMAND => {
                let (key, command) =
                    serde_json::from_slice::<(String, command_journal::RuntimeCommand)>(&plain)?;
                state.commands.insert(key.clone(), command);
                key
            }
            _ => return Err("Unknown runtime queue record kind".into()),
        };
        if codec.id(kind, &key).as_slice() != id {
            return Err("Invalid runtime queue record identity".into());
        }
    }
    Ok(state)
}
