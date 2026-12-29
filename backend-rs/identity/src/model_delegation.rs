// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Live authorization predicate shared by consent, exchange, refresh and inference.

use crate::user_reader::users_projection;

pub const ACCESS_PREFIX: &str = "wgma_";

// A new developer approval cannot revive prior app reviews. Likewise edits to
// a registered client invalidate the exact configuration the admin reviewed.
pub const REVIEW: &str = " FROM oauth_reviews a
 JOIN oauth_reviews d ON d.owner_id=a.owner_id AND d.client_kind_id=0
   AND d.status='approved' AND d.version=a.developer_version
 JOIN users owner ON owner.id=a.owner_id AND owner.is_active=1
 JOIN kinds k ON k.id=a.client_kind_id AND k.user_id=a.owner_id
   AND k.kind='OAuthClient' AND k.namespace='system' AND k.is_active=1
   AND JSON_EXTRACT(k.json,'$.spec.enabled')=true
   AND SHA2(CAST(k.json AS CHAR),256)=a.fingerprint ";

pub const GRANT: &str = " JOIN oauth_model_grants g ON g.review_version=a.version
 JOIN oauth_model_sessions s ON s.grant_id=g.id
 JOIN users ON users.id=g.user_id AND users.is_active=1 ";

pub fn access_query() -> String {
    format!(
        "SELECT {},a.client_kind_id AS usage_client,g.id AS usage_grant {REVIEW} {GRANT}
        WHERE s.access_hash=? AND s.expires_at>UTC_TIMESTAMP() AND a.status='approved'",
        users_projection()
    )
}
