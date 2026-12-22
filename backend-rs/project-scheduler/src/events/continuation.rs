// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Reserve a task only for the lifetime of its pending device acknowledgement.

use super::{AutomationEvent, Node, Scheduler, admit_event_run, dispatch, event_metadata, store};
use crate::incoming::ContinuationQueue;
use anyhow::Result;
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_device_identity::{DeviceKindRow, record_id_from_route, resolve_device_alias};
use wegent_storage::s3_signing::hex_sha256;

pub(super) struct Continuation<'a> {
    pub rule: &'a Node,
    pub binding: &'a Node,
    pub receipt: &'a Node,
    pub public_id: &'a str,
    pub event: &'a AutomationEvent,
    pub signal: Option<&'a Value>,
    pub retry: Option<&'a Node>,
}

pub(super) enum Admission {
    Deferred,
    Run(Box<Node>),
    Ignored,
}

enum Claim {
    Done(Admission),
    Parked(ContinuationQueue, Active),
    Send(Box<Node>),
    ResolveDevice,
}

#[derive(Clone, Copy)]
enum Candidate<'a> {
    Resolved(&'a ContinuationQueue, &'static str),
    Hint {
        id: &'a str,
        version: i64,
        prefix: &'a str,
    },
}

#[derive(brz_mysql::FromMysqlRow)]
struct Active {
    id: String,
    version: i64,
    public_id: String,
    storage_prefix: String,
    deadline: i64,
    live: i64,
}

impl Active {
    // A device can re-register under a different address before a lease ends.
    // The run generation alone cannot prove that its record still owns the alias.
    async fn owns_alias(
        &self,
        tx: &mut impl MysqlTransaction,
        prefix: &str,
        binding: &Node,
    ) -> MysqlResult<bool> {
        let Some(record) = self
            .storage_prefix
            .strip_prefix(prefix)
            .and_then(|key| key.strip_prefix("record:"))
            .and_then(|id| id.parse::<i64>().ok())
        else {
            return Ok(false);
        };
        let device: Option<DeviceKindRow> = tx
            .fetch_optional(
                format!(
                    "{} AND kinds.id=?",
                    wegent_device_identity::KINDS_DEVICE_QUERY
                ),
                (binding.task_user_id, record),
            )
            .await?;
        Ok(resolve_device_alias(device.as_slice(), &binding.device_id).is_some())
    }
}

impl Candidate<'_> {
    async fn active(self, tx: &mut impl MysqlTransaction) -> MysqlResult<Option<Active>> {
        // Acquire the primary record first, in the same order as an acknowledgement.
        const SQL: &str = "SELECT r.id,r.version,r.public_id,r.storage_prefix,
            CAST(r.metadata->>'$.continuation.deadline' AS SIGNED) AS deadline,EXISTS(
                SELECT 1 FROM loop_items e WHERE e.id=r.metadata->>'$.continuation.receipt_id'
                AND e.version=r.metadata->'$.continuation.version' AND e.status='processing'
                AND (e.due_at IS NULL OR e.due_at<='1970-01-02' OR e.due_at>UTC_TIMESTAMP(6))) AS live
             FROM loop_items r FORCE INDEX (PRIMARY) WHERE r.resource_type='automation_run'";
        match self {
            Self::Resolved(queue, key) => {
                tx.fetch_optional(
                    format!(
                        "{SQL} AND r.id=(SELECT id FROM loop_items WHERE {key}=?)
                    AND r.storage_prefix=? FOR UPDATE"
                    ),
                    (queue.key.as_str(), queue.key.as_str()),
                )
                .await
            }
            Self::Hint {
                id,
                version,
                prefix,
            } => {
                tx.fetch_optional(
                    format!(
                        "{SQL} AND r.id=? AND r.version=? AND r.storage_prefix LIKE ? FOR UPDATE"
                    ),
                    (id, version, format!("{prefix}%")),
                )
                .await
            }
        }
    }
}

fn alias_key(prefix: &str, revision: &str, address: &str) -> String {
    format!(
        "wegent:project:alias:{{{prefix}}}:{revision}:{}",
        hex_sha256(address.trim().as_bytes())
    )
}

pub(crate) struct DeviceSnapshot {
    pub rows: Vec<DeviceKindRow>,
    revision: Option<String>,
}

impl DeviceSnapshot {
    pub async fn read(state: &Scheduler<'_>, owner: i64, revision: Option<String>) -> Result<Self> {
        let rows = state
            .mysql
            .fetch_all(wegent_device_identity::KINDS_DEVICE_QUERY, (owner,))
            .await?;
        Ok(Self { rows, revision })
    }

    // Shared with other workers only while the receipt lease can be live.
    // A hint names a specific run generation and carries no device credentials.
    pub async fn remember_aliases(
        &self,
        state: &Scheduler<'_>,
        binding: &Node,
        id: &str,
        version: i64,
        aliases: &[String],
        ttl: i64,
    ) {
        let Some(revision) = &self.revision else {
            return;
        };
        if ttl <= 0 {
            return;
        }
        let prefix = task_prefix(binding.task_user_id, &binding.task_id);
        let keys: Vec<_> = aliases
            .iter()
            .filter(|alias| record_id_from_route(alias.trim()).is_none())
            .map(|alias| alias_key(&prefix, revision, alias))
            .collect();
        if !keys.is_empty() {
            let generation = format!("{id}:{version}");
            state
                .host
                .remember_continuation(&keys, &generation, ttl)
                .await;
        }
    }
}

fn task_prefix(owner: i64, task: &str) -> String {
    let digest = hex_sha256(task.as_bytes());
    format!("evt:active:{owner}:{digest}:")
}

fn continuation_key(devices: &[DeviceKindRow], owner: i64, address: &str, task: &str) -> String {
    let device = resolve_device_alias(devices, address).map_or_else(
        || format!("address:{}", hex_sha256(address.as_bytes())),
        |device| format!("record:{}", device.id),
    );
    format!("{}{device}", task_prefix(owner, task))
}

impl Continuation<'_> {
    async fn probe_alias(
        &self,
        state: &Scheduler<'_>,
        prefix: &str,
        revision: Option<&str>,
    ) -> Result<Claim> {
        let Some(revision) = revision else {
            return Ok(Claim::ResolveDevice);
        };
        let key = alias_key(prefix, revision, &self.binding.device_id);
        let hint = state.host.continuation_hint(&key).await;
        let Some((id, version)) = hint
            .as_deref()
            .and_then(|v| v.rsplit_once(':'))
            .and_then(|(id, version)| Some((id, version.parse::<i64>().ok()?)))
        else {
            return Ok(Claim::ResolveDevice);
        };
        state
            .mysql
            .with_transaction_options(store::automation_write_options(), async |tx| {
                self.claim(
                    tx,
                    Candidate::Hint {
                        id,
                        version,
                        prefix,
                    },
                )
                .await
            })
            .await
            .map_err(Into::into)
    }

    pub(super) async fn dispatch(&self, state: &Scheduler<'_>) -> Result<Admission> {
        let owner = self.binding.task_user_id;
        let address = self.binding.device_id.as_str();
        let task = self.binding.task_id.as_str();

        // Logical duplicates may arrive with different transport IDs. Never
        // short-circuit a manual retry or a previously unresolved binding.
        if self.retry.is_none()
            && let Some(run) = state.mysql.fetch_optional::<_, _, Node>(
                format!("SELECT {} FROM loop_items WHERE public_id=? AND resource_type='automation_run' AND parent_id=? AND cloud_project_id=?", store::COLUMNS),
                (self.public_id, self.rule.id.as_str(), self.rule.cloud_project_id.as_str()),
            ).await?
            && !run.unresolved()
        {
            return Ok(Admission::Run(Box::new(run)));
        }
        // An App route already names its unique record. Reserve it directly,
        // so only the winner of a cold burst has to resolve historical aliases.
        let prefix = task_prefix(owner, task);
        let (key, devices) = if let Some(record) = record_id_from_route(address.trim()) {
            (format!("{prefix}record:{record}"), None)
        } else {
            let revision = state.host.device_alias_revision(owner).await;
            match self
                .probe_alias(state, &prefix, revision.as_deref())
                .await?
            {
                Claim::Parked(queue, _) => return self.parked(state, queue).await,
                Claim::Done(done) => return Ok(done),
                Claim::ResolveDevice => (),
                Claim::Send(_) => unreachable!("a hint cannot dispatch a task"),
            }
            let devices = DeviceSnapshot::read(state, owner, revision).await?;
            let key = continuation_key(&devices.rows, owner, address, task);
            (key, Some(devices))
        };
        let queue = ContinuationQueue::for_task(self.receipt, key);
        let column = crate::incoming::prefix_lookup(state).await?;
        let admit = || {
            state
                .mysql
                .with_transaction_options(store::automation_write_options(), async |tx| {
                    self.claim(tx, Candidate::Resolved(&queue, column)).await
                })
        };
        // Two bindings can observe the same idle task. The unique key rolls
        // back the losing reservation before any RPC. Re-read its winner.
        let claim = match admit().await {
            Err(error) if error.is_duplicate_key() => admit().await?,
            result => result?,
        };
        let run = match claim {
            Claim::Parked(queue, active) => {
                if let Some(devices) = &devices {
                    let aliases = wegent_device_identity::unambiguous_device_identity_ids(
                        &devices.rows,
                        address,
                    );
                    let remaining = queue.deadline - chrono::Utc::now().naive_utc();
                    devices
                        .remember_aliases(
                            state,
                            self.binding,
                            &active.id,
                            active.version,
                            &aliases,
                            remaining
                                .num_seconds()
                                .min(crate::incoming::PROCESSING_LEASE_SECONDS),
                        )
                        .await;
                }
                return self.parked(state, queue).await;
            }
            Claim::Done(done) => return Ok(done),
            Claim::Send(run) => run,
            Claim::ResolveDevice => unreachable!("the device has been resolved"),
        };
        dispatch::continue_binding(
            state,
            self.rule,
            &run,
            self.binding,
            self.event,
            self.signal,
            devices,
        )
        .await?;
        if ContinuationQueue::waiting(self.receipt).as_ref() != Some(&queue) {
            queue.wake_next(state).await?;
        }
        Ok(Admission::Run(run))
    }

    // Moving the resumed receipt to another deadline must pass the previous
    // queue's wake-up along. Its new head can only see the new deadline.
    async fn parked(&self, state: &Scheduler<'_>, queue: ContinuationQueue) -> Result<Admission> {
        if let Some(previous) = ContinuationQueue::waiting(self.receipt)
            && previous != queue
        {
            previous.wake_next(state).await?;
        }
        Ok(Admission::Deferred)
    }

    async fn claim(
        &self,
        tx: &mut impl MysqlTransaction,
        candidate: Candidate<'_>,
    ) -> MysqlResult<Claim> {
        let receipt = self.receipt;
        let current: Option<(String,)> = tx
            .fetch_optional(
                "SELECT e.id FROM loop_items b JOIN loop_items e ON e.id=? AND e.version=?
             AND e.resource_type='incoming_event' AND e.status='processing'
             WHERE b.id=? AND b.resource_type='execution' FOR UPDATE",
                (
                    receipt.id.as_str(),
                    receipt.version,
                    self.binding.id.as_str(),
                ),
            )
            .await?;
        if current.is_none() {
            return Ok(Claim::Done(Admission::Deferred));
        }
        if let Some(active) = candidate.active(tx).await? {
            if active.live == 0 && matches!(candidate, Candidate::Resolved(..)) {
                // Its RPC may have been sent. Free the task while preserving
                // the stable run ID and dispatch state to prohibit replay.
                tx.execute(
                    "UPDATE loop_items SET storage_prefix=DEFAULT WHERE id=?",
                    (active.id,),
                )
                .await?;
            } else if active.live != 0 && self.public_id != active.public_id {
                if let Candidate::Hint { prefix, .. } = candidate
                    && !active.owns_alias(tx, prefix, self.binding).await?
                {
                    return Ok(Claim::ResolveDevice);
                }
                let deadline = chrono::DateTime::from_timestamp_micros(active.deadline)
                    .ok_or(brz_mysql::MysqlError::RowNotFound)?
                    .naive_utc();
                let queue = ContinuationQueue {
                    key: active.storage_prefix.clone(),
                    deadline,
                };
                queue.park(tx, receipt).await?;
                return Ok(Claim::Parked(queue, active));
            }
        }
        let Candidate::Resolved(queue, _) = candidate else {
            return Ok(Claim::ResolveDevice);
        };
        let (run, dispatch) = if let Some(run) = self.retry {
            (run.clone(), true)
        } else {
            let Some(admitted) = admit_event_run(tx, self.rule, self.public_id, false).await?
            else {
                return Ok(Claim::Done(Admission::Ignored));
            };
            admitted
        };
        if !dispatch || !self.start(tx, &run, queue).await? {
            return Ok(Claim::Done(Admission::Run(Box::new(run))));
        }
        // Record the reverse link under the receipt lock. Lease recovery
        // must also work when no waiter remains or the rule was disabled.
        tx.execute(
            "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.continuation_active',
               JSON_OBJECT('id',?,'version',?,'key',?)),
               path=IF(? AND path LIKE 'pr-wait:%','',path)
             WHERE id=? AND version=? AND status='processing'",
            (
                run.id.as_str(),
                run.version + 1,
                queue.key.as_str(),
                self.signal.is_some() && self.retry.is_none(),
                receipt.id.as_str(),
                receipt.version,
            ),
        )
        .await?;
        Ok(Claim::Send(Box::new(run)))
    }

    async fn start(
        &self,
        tx: &mut impl MysqlTransaction,
        run: &Node,
        queue: &ContinuationQueue,
    ) -> MysqlResult<bool> {
        let binding = self.binding;
        let mut metadata = event_metadata(run, self.event, self.signal);
        metadata["execution_target"] = json!({"kind":"continue_binding","binding_id":binding.id,"device_id":binding.device_id,"runtime_task_id":binding.task_id});
        metadata["continuation"] = json!({"receipt_id":self.receipt.id,"version":self.receipt.version,
                "deadline":queue.deadline.and_utc().timestamp_micros()});
        if self.signal.is_some() {
            metadata["event"]["receipt_id"] = json!(self.receipt.id);
            metadata["event"]["rule_version"] = json!(self.rule.version);
            metadata["execution_target"]["binding_version"] = json!(binding.version);
        }
        // Local sessions have no backend task. Zero is not a valid foreign key.
        let claim = tx
            .execute(
                "UPDATE loop_items SET task_id=?,task_title=?,device_id=?,
                backend_task_id=COALESCE(NULLIF(?,0),backend_task_id),storage_prefix=?,
                metadata=?,status='running',version=version+1,updated_at=UTC_TIMESTAMP(6)
             WHERE id=? AND resource_type='automation_run' AND status='pending' AND version=?",
                (
                    binding.loop_item_id.as_str(),
                    binding.task_title.as_str(),
                    binding.device_id.as_str(),
                    binding.backend_task_id,
                    queue.key.as_str(),
                    Json(metadata),
                    run.id.as_str(),
                    run.version,
                ),
            )
            .await?;
        Ok(claim.rows_affected == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_session_keys_unify_aliases_and_separate_owners_and_devices() {
        let devices = [
            wegent_device_identity::DeviceKindRow {
                id: 17,
                name: "desktop".into(),
                json: json!({"spec":{"deviceType":"app","appDeviceId":"laptop"}}),
            },
            wegent_device_identity::DeviceKindRow {
                id: 18,
                name: "other".into(),
                json: json!({"spec":{"deviceType":"local"}}),
            },
        ];
        let key = |owner, address| continuation_key(&devices, owner, address, "local-session");
        assert_eq!(key(7, "laptop"), key(7, "app-record-17"));
        assert_ne!(key(7, "laptop"), key(7, "other"));
        assert_ne!(key(7, "laptop"), key(8, "laptop"));
        let prefix = task_prefix(7, "local-session");
        assert_ne!(
            alias_key(&prefix, "a", "laptop"),
            alias_key(&prefix, "a", "other")
        );
        assert_ne!(
            alias_key(&prefix, "a", "laptop"),
            alias_key(&prefix, "b", "laptop")
        );
        assert_ne!(
            alias_key(&prefix, "a", "laptop"),
            alias_key(&task_prefix(8, "local-session"), "a", "laptop")
        );
    }
}
