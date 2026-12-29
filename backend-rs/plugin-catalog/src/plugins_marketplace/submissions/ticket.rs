// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::FastApiError;
use wegent_identity::marketplace_upload::{self, Marketplace};

pub(super) async fn issue_upload(
    submission_id: i64,
    user_id: i64,
) -> Result<(String, String), FastApiError> {
    marketplace_upload::issue_upload(Marketplace::Plugin, submission_id, user_id).await
}
pub(super) fn verify(token: &str, id: i64) -> Result<i64, FastApiError> {
    marketplace_upload::verify(Marketplace::Plugin, token, id)
}
