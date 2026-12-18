// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Only the trusted host sees the approval challenge. Claim a write once before
//! dispatch; a lost response must never result in another external side effect.
use super::super::{Member, conflict, db, denied, storage::LIVE};
use super::{
    FastApiError, Gateway, Method, ProjectState, ResultValue, Value, field, invalid, json,
    unavailable,
};
use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_mysql::FromMysqlRow;
use chrono::Utc;
use sha2::{Digest, Sha256};

#[derive(FromMysqlRow)]
struct Record {
    digest: String,
    status: String,
    updated_at: i64,
}

struct Request<'a> {
    connection: &'a str,
    operation: &'a str,
    name: &'a str,
    args: &'a Value,
    installation: &'a str,
    user: i32,
    digest: String,
}

type Api<T> = Result<T, FastApiError>;

impl<'a> Request<'a> {
    fn parse(p: &'a Value, settings: &'a Value, installation: &'a str, user: i32) -> Api<Self> {
        let connection = field(p, "connection", 128)?;
        let operation = field(p, "operation", 128)?;
        let name = settings["connectors"][connection][operation]
            .as_str()
            .ok_or_else(unavailable)?;
        let args = &p["input"];
        if !args.is_object() {
            return Err(invalid());
        }
        let payload =
            serde_json::to_vec(&(connection, operation, name, args)).map_err(|_| invalid())?;
        if payload.len() > 128 * 1024 {
            return Err(invalid());
        }
        let digest = format!("{:x}", Sha256::digest(payload));
        Ok(Self {
            connection,
            operation,
            name,
            args,
            installation,
            user,
            digest,
        })
    }

    async fn lookup(&self, state: &ProjectState, key: &str) -> Api<Option<Value>> {
        let row: Option<Record> = state.mysql.fetch_optional(
            "SELECT sha256 COLLATE utf8mb4_unicode_ci AS digest,status COLLATE utf8mb4_unicode_ci AS status,
             CAST(UNIX_TIMESTAMP(updated_at) AS SIGNED) AS updated_at FROM loop_items
             WHERE resource_type='wb_operation' AND storage_prefix=CONCAT('wb:o:',?,':',?,':',SHA2(?,256))",
            (self.installation,self.user,key),
        ).await.map_err(db)?;
        row.map(|row| row.outcome(&self.digest, Utc::now().timestamp()))
            .transpose()
    }

    async fn call(&self, connector: &Gateway) -> ResultValue {
        let mut result = connector
            .send(
                Method::POST,
                "/api/connector-runtime/call",
                &json!({"name":self.name,"arguments":self.args}),
            )
            .await?;
        // Never reflect host approval fields from a provider.
        let fields = result.as_object_mut().ok_or_else(unavailable)?;
        fields
            .retain(|key, _| matches!(key.as_str(), "content" | "structured_content" | "is_error"));
        Ok(result)
    }

    async fn commit(
        &self,
        state: &ProjectState,
        key: &str,
        session: &str,
        approved_connector: Option<&Gateway>,
    ) -> ResultValue {
        let status = if approved_connector.is_some() {
            "pending"
        } else {
            "rejected"
        };
        // Discovery can take time. Claim only while this session, release,
        // installation revision and distribution grant are all still live.
        let sql = format!(
            "INSERT IGNORE INTO loop_items(id,resource_type,description,created_at,updated_at,parent_id,user_id,storage_prefix,sha256,status)
             SELECT UUID(),'wb_operation','',NOW(),NOW(),i.id,s.user_id,CONCAT('wb:o:',i.id,':',s.user_id,':',SHA2(?,256)),?,? {LIVE}
             WHERE s.id=? AND s.user_id=? AND i.id=?"
        );
        let inserted = state
            .mysql
            .execute(
                sql,
                (
                    key,
                    self.digest.as_str(),
                    status,
                    session,
                    self.user,
                    self.installation,
                ),
            )
            .await
            .map_err(db)?;
        if inserted.rows_affected != 1 {
            return self.lookup(state, key).await?.ok_or_else(conflict);
        }
        let Some(connector) = approved_connector else {
            return Ok(json!({"status":"rejected"}));
        };
        let result = self.call(connector).await.ok();
        let outcome = if result.as_ref().is_some_and(|v| v["is_error"] == false) {
            "completed"
        } else {
            "uncertain"
        };
        let saved = state.mysql.execute(
            "UPDATE loop_items SET status=?,updated_at=NOW()
             WHERE resource_type='wb_operation' AND storage_prefix=CONCAT('wb:o:',?,':',?,':',SHA2(?,256))
             AND sha256=? AND status='pending'",
            (outcome,self.installation,self.user,key,self.digest.as_str()),
        ).await.map_err(db)?;
        if saved.rows_affected != 1 {
            return Err(conflict());
        }
        Ok(json!({"status":outcome,"result":result}))
    }

    fn cipher(&self, secret: &str, session: &str, key: &str) -> Api<Aes256Gcm> {
        if secret.is_empty() {
            return Err(unavailable());
        }
        let context =
            serde_json::to_vec(&(session, self.installation, self.user, key, &self.digest))
                .map_err(|_| invalid())?;
        let mut hash = Sha256::new();
        hash.update(b"workbench-connector-approval/v2/");
        hash.update(context);
        hash.update(secret);
        Ok(Aes256Gcm::new(&hash.finalize()))
    }
}

impl Record {
    fn outcome(&self, digest: &str, now: i64) -> ResultValue {
        if self.digest != digest {
            return Err(conflict());
        }
        // The transport timeout is 60s. A process death may leave a dangling claim.
        let status = if self.status == "pending" && now.saturating_sub(self.updated_at) > 90 {
            "uncertain"
        } else {
            &self.status
        };
        Ok(json!({"status":status,"updatedAt":self.updated_at}))
    }
}

fn tool_digest(tool: &Value) -> Api<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(tool).map_err(|_| invalid())?).into())
}

// Encrypt the exact tool fingerprint alongside the timestamp. Rejecting an
// offer can now be authenticated even if the provider is already offline.
fn challenge(cipher: &Aes256Gcm, tool: &Value, now: i64) -> Api<String> {
    let mut payload = [0u8; 40];
    payload[..8].copy_from_slice(&now.to_be_bytes());
    payload[8..].copy_from_slice(&tool_digest(tool)?);
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|_| unavailable())?;
    let encrypted = cipher
        .encrypt((&nonce).into(), payload.as_slice())
        .map_err(|_| unavailable())?;
    Ok(URL_SAFE_NO_PAD.encode([nonce.as_slice(), &encrypted].concat()))
}

fn verify(cipher: &Aes256Gcm, token: &str, now: i64, tool: Option<&Value>) -> Api<()> {
    if token.len() > 128 {
        return Err(denied());
    }
    let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| denied())?;
    let (nonce, body) = bytes.split_at_checked(12).ok_or_else(denied)?;
    let nonce: &[u8; 12] = nonce.try_into().map_err(|_| denied())?;
    let plain = cipher.decrypt(nonce.into(), body).map_err(|_| denied())?;
    let (stamp, fingerprint) = plain.split_at_checked(8).ok_or_else(denied)?;
    if let Some(current) = tool
        && fingerprint != tool_digest(current)?
    {
        return Err(denied());
    }
    let issued = i64::from_be_bytes(stamp.try_into().map_err(|_| denied())?);
    if !(0..=120).contains(&now.saturating_sub(issued)) {
        return Err(denied());
    }
    Ok(())
}

fn is_read(tool: &Value) -> bool {
    tool["annotations"]["readOnlyHint"] == true
        && tool["risk_hints"]["destructive"] == false
        && tool["risk_hints"]["open_world"] == false
}

pub(super) async fn invoke(
    state: &ProjectState,
    member: &Member,
    installation: &str,
    session: &str,
    gateway: &Gateway,
    settings: &Value,
    p: &Value,
) -> ResultValue {
    let request = Request::parse(p, settings, installation, member.user)?;
    let approval = p.get("hostApproval");
    let rejection = p.get("hostRejection");
    if approval.is_some() && rejection.is_some() {
        return Err(invalid());
    }
    let check = p["checkOnly"] == true;
    let key = if p.get("idempotencyKey").is_some() {
        let key = field(p, "idempotencyKey", 256)?;
        let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
        if let Some(previous) = request.lookup(state, &hash).await? {
            return Ok(previous);
        }
        Some(hash)
    } else {
        None
    };
    if check {
        key.ok_or_else(invalid)?;
        return Ok(json!({"status":"not_found"}));
    }
    if let Some(token) = rejection {
        if !member.write() {
            return Err(denied());
        }
        let key = key.ok_or_else(invalid)?;
        let cipher = request.cipher(&state.jwt_key, session, &key)?;
        verify(
            &cipher,
            token.as_str().ok_or_else(denied)?,
            Utc::now().timestamp(),
            None,
        )?;
        return request.commit(state, &key, session, None).await;
    }
    let (connector, tool) = gateway
        .connector_tool(request.connection, request.name)
        .await?;
    if is_read(&tool) {
        if approval.is_some() {
            return Err(denied());
        }
        return request.call(&connector).await;
    }
    if !member.write() {
        return Err(denied());
    }
    let key = key.ok_or_else(invalid)?;
    let cipher = request.cipher(&state.jwt_key, session, &key)?;
    let now = Utc::now().timestamp();
    if let Some(token) = approval {
        verify(
            &cipher,
            token.as_str().ok_or_else(denied)?,
            now,
            Some(&tool),
        )?;
        return request.commit(state, &key, session, Some(&connector)).await;
    }
    Ok(
        json!({"approvalRequired":true,"challenge":challenge(&cipher,&tool,now)?,"connection":request.connection,
        "operation":request.operation,"tool":request.name,"input":request.args,"risks":tool["risk_hints"]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_matches_exact_operation_and_expires() {
        let settings = json!({"connectors":{"orders":{"update":"orders__set"}}});
        let p = json!({"connection":"orders","operation":"update","input":{"id":"a"}});
        let mut request = Request::parse(&p, &settings, "app-1", 7).unwrap();
        let tool = json!({"name":"orders__set","app_id":1});
        let cipher = request.cipher("secret", "session", "key").unwrap();
        let token = challenge(&cipher, &tool, 100).unwrap();
        assert!(verify(&cipher, &token, 101, Some(&tool)).is_ok());
        assert!(verify(&cipher, &token, 101, None).is_ok());
        assert!(verify(&cipher, &token, 221, None).is_err());
        assert!(verify(&cipher, &token, 101, Some(&json!({"app_id":2}))).is_err());
        assert!(verify(&cipher, "approved", 101, None).is_err());
        let changed = json!({"connection":"orders","operation":"update","input":{"id":"b"}});
        let other = Request::parse(&changed, &settings, "app-1", 7).unwrap();
        for invalid in [
            request.cipher("secret", "session", "different"),
            request.cipher("secret", "different", "key"),
            other.cipher("secret", "session", "key"),
        ] {
            assert!(verify(&invalid.unwrap(), &token, 101, None).is_err());
        }
        request.user = 8;
        assert!(
            verify(
                &request.cipher("secret", "session", "key").unwrap(),
                &token,
                101,
                None
            )
            .is_err()
        );
    }

    #[test]
    fn incomplete_claim_is_never_available_for_retry() {
        let claim = Record {
            digest: "a".into(),
            status: "pending".into(),
            updated_at: 100,
        };
        assert_eq!(claim.outcome("a", 101).unwrap()["status"], "pending");
        assert_eq!(claim.outcome("a", 201).unwrap()["status"], "uncertain");
        assert!(claim.outcome("b", 101).is_err());
    }

    #[test]
    fn missing_or_risky_hints_require_approval() {
        let mut tool = json!({"annotations":{"readOnlyHint":true}});
        assert!(!is_read(&tool));
        tool["risk_hints"] = json!({"destructive":false,"open_world":false});
        assert!(is_read(&tool));
        tool["risk_hints"]["open_world"] = json!(true);
        assert!(!is_read(&tool));
    }
}
