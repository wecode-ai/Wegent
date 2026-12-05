// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{stand_in_inbox::stand_in_record_key, *};

const RECEIPT_KIND: &str = "approved_command_receipt";
const GUARD_KIND: &str = "approved_command_pending_action";

#[derive(Debug)]
pub enum ApprovedCommandClaim {
    Start(PendingApprovedCommand),
    Completed(Value),
}

/// Identifies one durable launch attempt. Dropping this claim keeps the effect blocked.
#[derive(Debug)]
pub struct PendingApprovedCommand {
    receipt_id: String,
    guard_id: String,
    attempt: String,
}

impl LocalTaskStore {
    pub fn read_approved_command_result(
        &self,
        owner: i64,
        task: &str,
        request: &str,
        digest: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let (receipt_id, guard_id, digest) = approved_command_keys(owner, task, request, digest)?;
        let connection = self.connection()?;
        let tx = connection.unchecked_transaction()?;
        lookup_receipt(&tx, &receipt_id, &guard_id, &digest)
    }

    pub fn claim_approved_command(
        &self,
        owner: i64,
        task: &str,
        request: &str,
        digest: &str,
    ) -> Result<ApprovedCommandClaim, TaskRuntimeError> {
        let (receipt_id, guard_id, digest) = approved_command_keys(owner, task, request, digest)?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(result) = lookup_receipt(&tx, &receipt_id, &guard_id, &digest)? {
            return Ok(ApprovedCommandClaim::Completed(result));
        }
        let attempt = Uuid::new_v4().to_string();
        save_record(
            &tx,
            &receipt_id,
            RECEIPT_KIND,
            &json!({"digest":digest,"status":"pending","attempt":attempt}),
        )?;
        save_record(
            &tx,
            &guard_id,
            GUARD_KIND,
            &json!({"receipt":receipt_id,"attempt":attempt}),
        )?;
        tx.commit()?;
        Ok(ApprovedCommandClaim::Start(PendingApprovedCommand {
            receipt_id,
            guard_id,
            attempt,
        }))
    }

    pub fn complete_approved_command(
        &self,
        claim: &PendingApprovedCommand,
        output: &Value,
    ) -> Result<(), TaskRuntimeError> {
        self.settle_approved_command(claim, Some(output))
    }

    /// Release a claim only after the caller has proven that no process started.
    pub fn abandon_unstarted_command(
        &self,
        claim: &PendingApprovedCommand,
    ) -> Result<(), TaskRuntimeError> {
        self.settle_approved_command(claim, None)
    }

    fn settle_approved_command(
        &self,
        claim: &PendingApprovedCommand,
        output: Option<&Value>,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut receipt = get_item_from(&tx, &claim.receipt_id, RECEIPT_KIND)?
            .map(|row| row.metadata)
            .filter(|receipt| receipt["status"] == "pending" && receipt["attempt"] == claim.attempt)
            .ok_or_else(stale_claim)?;
        get_item_from(&tx, &claim.guard_id, GUARD_KIND)?
            .filter(|row| {
                row.metadata["receipt"] == claim.receipt_id
                    && row.metadata["attempt"] == claim.attempt
            })
            .ok_or_else(stale_claim)?;

        if let Some(output) = output {
            receipt["status"] = json!("completed");
            receipt["output"] = output.clone();
        } else {
            receipt["status"] = json!("unstarted");
        }
        save_record(&tx, &claim.receipt_id, RECEIPT_KIND, &receipt)?;
        tx.execute(
            "DELETE FROM loop_items WHERE id=?1 AND resource_type=?2",
            params![claim.guard_id, GUARD_KIND],
        )?;
        tx.commit()?;
        Ok(())
    }
}

fn approved_command_keys(
    owner: i64,
    task: &str,
    request: &str,
    digest: &str,
) -> Result<(String, String, String), TaskRuntimeError> {
    let request = Uuid::parse_str(request)
        .map_err(|_| TaskRuntimeError::Invalid("Approved command request must be a UUID".into()))?;
    if task.trim().is_empty()
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(TaskRuntimeError::Invalid(
            "Approved command task or SHA-256 digest is invalid".into(),
        ));
    }
    let digest = digest.to_ascii_lowercase();
    Ok((
        stand_in_record_key(RECEIPT_KIND, &json!([owner, task, request.to_string()])),
        stand_in_record_key(GUARD_KIND, &json!([owner, task, digest])),
        digest,
    ))
}

fn lookup_receipt(
    connection: &Connection,
    receipt_id: &str,
    guard_id: &str,
    digest: &str,
) -> Result<Option<Value>, TaskRuntimeError> {
    if let Some(receipt) = get_item_from(connection, receipt_id, RECEIPT_KIND)? {
        let receipt = receipt.metadata;
        if receipt["digest"] != digest {
            return Err(TaskRuntimeError::Invalid(
                "Approved command request was reused with a different operation".into(),
            ));
        }
        match receipt["status"].as_str() {
            Some("completed") => {
                return receipt
                    .get("output")
                    .cloned()
                    .map(Some)
                    .ok_or_else(stale_claim);
            }
            Some("unstarted") => {}
            _ => return Err(unknown_outcome()),
        }
    }
    if get_item_from(connection, guard_id, GUARD_KIND)?.is_some() {
        return Err(unknown_outcome());
    }
    Ok(None)
}

fn save_record(
    connection: &Connection,
    id: &str,
    kind: &str,
    value: &Value,
) -> Result<(), TaskRuntimeError> {
    let changed = connection.execute(
        "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?4)
         ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at
         WHERE loop_items.resource_type=excluded.resource_type",
        params![id, kind, value.to_string(), now()],
    )?;
    if changed != 1 {
        return Err(stale_claim());
    }
    Ok(())
}

fn unknown_outcome() -> TaskRuntimeError {
    TaskRuntimeError::Invalid(
        "Approved command outcome is unknown; inspect the result before retrying".into(),
    )
}

fn stale_claim() -> TaskRuntimeError {
    TaskRuntimeError::Invalid("Approved command claim is no longer active".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACTION: &str = "84d1628082f25651d04618451bb4d13c7a66deced28b5a1bdbf2eec48acbe5e8";
    const OTHER: &str = "991d68b57a928796314176b32e3cf00536b7b4884607da174c0e323677434878";

    fn started(claim: ApprovedCommandClaim) -> PendingApprovedCommand {
        match claim {
            ApprovedCommandClaim::Start(claim) => claim,
            ApprovedCommandClaim::Completed(_) => panic!("Expected a fresh claim"),
        }
    }

    #[test]
    fn unknown_effect_remains_blocked_across_reopen_and_request_change() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("store.sqlite");
        let request = Uuid::new_v4().to_string();
        let different = Uuid::new_v4().to_string();
        let store = LocalTaskStore::open(&path).unwrap();
        assert!(store
            .read_approved_command_result(1, "task", &request, ACTION)
            .unwrap()
            .is_none());
        let pending = started(
            store
                .claim_approved_command(1, "task", &request, ACTION)
                .unwrap(),
        );
        drop(store);

        let store = LocalTaskStore::open(&path).unwrap();
        assert!(store
            .claim_approved_command(1, "task", &request, ACTION)
            .is_err());
        assert!(store
            .claim_approved_command(1, "task", &different, ACTION)
            .is_err());
        assert!(store
            .read_approved_command_result(1, "task", &different, ACTION)
            .is_err());
        assert!(store
            .claim_approved_command(1, "task", &request, OTHER)
            .is_err());
        for (owner, task) in [(2, "task"), (1, "other")] {
            let separate = started(
                store
                    .claim_approved_command(owner, task, &request, ACTION)
                    .unwrap(),
            );
            store.abandon_unstarted_command(&separate).unwrap();
        }

        let output = json!({"exitCode":0,"stdout":"done"});
        store.complete_approved_command(&pending, &output).unwrap();
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        assert_eq!(
            store
                .read_approved_command_result(1, "task", &request, ACTION)
                .unwrap(),
            Some(output.clone())
        );
        assert!(matches!(
            store.claim_approved_command(1, "task", &request, ACTION).unwrap(),
            ApprovedCommandClaim::Completed(value) if value == output
        ));
        assert!(store
            .read_approved_command_result(1, "task", &request, OTHER)
            .is_err());
        let independent = started(
            store
                .claim_approved_command(1, "task", &different, ACTION)
                .unwrap(),
        );
        store.abandon_unstarted_command(&independent).unwrap();
    }

    #[test]
    fn unstarted_retry_keeps_the_action_binding_and_uses_a_fresh_attempt() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(&root.path().join("store.sqlite")).unwrap();
        let request = Uuid::new_v4().to_string();
        let first = started(
            store
                .claim_approved_command(1, "task", &request, ACTION)
                .unwrap(),
        );
        store.abandon_unstarted_command(&first).unwrap();
        assert!(store
            .claim_approved_command(1, "task", &request, OTHER)
            .is_err());
        assert!(store
            .read_approved_command_result(1, "task", &request, ACTION)
            .unwrap()
            .is_none());
        let retry = started(
            store
                .claim_approved_command(1, "task", &request, ACTION)
                .unwrap(),
        );

        assert!(store.abandon_unstarted_command(&first).is_err());
        assert!(store
            .complete_approved_command(&first, &Value::Null)
            .is_err());
        assert!(store
            .claim_approved_command(1, "task", &Uuid::new_v4().to_string(), ACTION)
            .is_err());
        store
            .complete_approved_command(&retry, &Value::Null)
            .unwrap();
        assert_eq!(
            store
                .read_approved_command_result(1, "task", &request, ACTION)
                .unwrap(),
            Some(Value::Null)
        );
    }
}
