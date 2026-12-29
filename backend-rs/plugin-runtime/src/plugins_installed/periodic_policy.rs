// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Business writes advance the account revision in their existing transaction.
//! The bounded projection also detects old writers and independent catalog changes.

use super::write_coordination::coordination_error;
use crate::device_identity::DeviceBinding;
use brz_mysql::{FromMysqlRow, MysqlExecutor, MysqlResult};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Extra JSON_SET pair for merge writes. Keep the account CAS field separate.
pub(super) const ADVANCE_DESIRED: &str = "'$.spec.desiredRevision',COALESCE(CAST(JSON_EXTRACT(json,'$.spec.desiredRevision') AS SIGNED),0)+1";

/// Whole-document writes are already protected by the account CAS.
pub(super) fn advance(document: &mut Value) -> MysqlResult<()> {
    let next = match document.pointer("/spec/desiredRevision") {
        None => 1,
        Some(value) => {
            value
                .as_i64()
                .filter(|r| (0..i64::MAX).contains(r))
                .ok_or_else(|| coordination_error("plugin_write_conflict"))?
                + 1
        }
    };
    document["spec"]["desiredRevision"] = Value::from(next);
    Ok(())
}

// Bound both the index range read and all subsequent primary/unique key lookups.
// Dynamic grants, untracked sources and larger accounts use full reconciliation.
const POLICY_LIMIT: usize = 32;
const POLICY_QUERY: &str = r#"
SELECT CAST(JSON_ARRAY(i.id,i.revision,p.id,p.name,p.slug,p.catalog_namespace,
           p.owner_user_id,p.visibility,r.id,r.sha256) AS CHAR CHARACTER SET utf8mb4) AS policy_key,
       d.id IS NULL AS missing_device,
       IF(i.builtin AND p.owner_user_id=0 AND p.catalog_namespace='wework-official',
          p.slug, NULL) AS builtin_slug,
       IF(p.status='published' AND r.status='ready' AND r.scan_status='passed'
          AND (p.visibility='public' OR p.owner_user_id=i.user_id OR
               (p.visibility='workspace' AND NOT EXISTS (
                 SELECT 1 FROM resource_members m WHERE m.resource_type IN ('Plugin','PLUGIN')
                   AND m.resource_id=p.id AND m.status IN ('approved','APPROVED'))))
          AND (d.id IS NULL OR (d.state='pending' AND ?)
               OR (d.state='installed' AND d.actual_release_id=r.id AND d.desired_release_id=r.id)
               OR (d.state='source' AND p.owner_user_id=i.user_id AND p.visibility='personal'
                   AND d.actual_release_id=0 AND d.desired_release_id=r.id)),1,0) AS eligible
FROM (
    SELECT id,user_id,JSON_EXTRACT(json,'$.spec.revision') AS revision,
           JSON_EXTRACT(json,'$.spec.sourcePayload.builtinCloud')=CAST('true' AS JSON) AS builtin,
           CAST(JSON_EXTRACT(json,'$.spec.pluginId') AS SIGNED) AS plugin_id,
           CAST(JSON_EXTRACT(json,'$.spec.releaseId') AS SIGNED) AS release_id
      FROM kinds WHERE user_id=? AND kind='InstalledPlugin'
       AND namespace='default' AND is_active=true LIMIT ?
) i
LEFT JOIN plugins p ON p.id=i.plugin_id
LEFT JOIN plugin_releases r ON r.id=i.release_id AND r.plugin_id=p.id
LEFT JOIN plugin_device_installations d ON d.installed_kind_id=i.id AND d.device_id=? AND d.user_id=i.user_id
ORDER BY i.id"#;

#[derive(FromMysqlRow)]
struct PolicyRow {
    policy_key: String,
    eligible: bool,
    missing_device: bool,
    builtin_slug: Option<String>,
}

pub(super) async fn stamp<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    binding: &DeviceBinding,
    preparing: bool,
) -> MysqlResult<Option<String>> {
    let rows: Vec<PolicyRow> = query
        .fetch_all(
            POLICY_QUERY,
            (
                preparing,
                user_id,
                (POLICY_LIMIT + 1) as i64,
                binding.canonical_id(),
            ),
        )
        .await?;
    Ok(policy_key(&rows, binding.is_cloud(), preparing))
}

fn policy_key(rows: &[PolicyRow], cloud: bool, preparing: bool) -> Option<String> {
    if rows.len() > POLICY_LIMIT {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update([u8::from(cloud)]);
    if !cloud {
        for name in super::builtin_cloud::builtin_plugin_names() {
            hash.update(name.as_bytes());
            hash.update([0]);
        }
    }
    for row in rows {
        let hidden = !cloud
            && row
                .builtin_slug
                .as_ref()
                .is_some_and(|slug| super::builtin_cloud::builtin_plugin_names().contains(slug));
        if !row.eligible || (!preparing && row.missing_device != hidden) {
            return None;
        }
        hash.update(row.policy_key.as_bytes());
    }
    Some(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn old_accounts_start_at_one_and_invalid_counters_cannot_wrap() {
        let mut document = json!({"spec":{"revision":9,"generation":4}});
        advance(&mut document).unwrap();
        advance(&mut document).unwrap();
        assert_eq!(
            document,
            json!({"spec":{"revision":9,"generation":4,"desiredRevision":2}})
        );
        for invalid in [json!(null), json!(-1), json!(i64::MAX)] {
            document["spec"]["desiredRevision"] = invalid;
            assert!(advance(&mut document).is_err());
        }
    }

    #[test]
    fn untracked_or_partial_policy_never_produces_a_stamp() {
        let mut rows: Vec<_> = (0..POLICY_LIMIT)
            .map(|id| PolicyRow {
                policy_key: id.to_string(),
                eligible: true,
                missing_device: false,
                builtin_slug: None,
            })
            .collect();
        let original = policy_key(&rows, true, false).unwrap();
        rows[0].policy_key = "changed".to_string();
        assert_ne!(policy_key(&rows, true, false).unwrap(), original);
        rows[0].eligible = false;
        assert!(policy_key(&rows, true, false).is_none());
        rows[0].eligible = true;
        rows.push(PolicyRow {
            policy_key: "extra".to_string(),
            eligible: true,
            missing_device: false,
            builtin_slug: None,
        });
        assert!(policy_key(&rows, true, false).is_none());
    }
}
