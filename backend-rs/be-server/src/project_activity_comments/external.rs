// SPDX-License-Identifier: Apache-2.0

use super::mentions::Issue;
use crate::{config::AuthConfig, http_compat::FastApiError};
use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;

pub(super) struct ExternalIssue<'a> {
    pub(super) auth: &'a AuthConfig,
    pub(super) http: &'a brz_http::RequestHttp<'a>,
    pub(super) project_id: &'a str,
    pub(super) item_id: &'a str,
}

impl ExternalIssue<'_> {
    /// An author's access does not imply the recipient may see the provider's Issue.
    pub(super) async fn for_recipient(
        &self,
        tx: &mut impl MysqlTransaction,
        recipient: i32,
        provider_issue: &mut Option<wegent_project_coordination::loop_item_pages::PageIssue>,
    ) -> Result<Issue, FastApiError> {
        let item = super::read::visible_external_on(
            &mut &mut *tx,
            self.auth,
            self.http,
            self.project_id,
            self.item_id,
            recipient,
            None,
            provider_issue,
        )
        .await
        .map_err(recipient_error)?;
        Ok(Issue {
            name: Some(self.item_id.to_owned()),
            status: Some(item.status),
            priority: (item.priority != "none").then_some(item.priority),
            title: Some(if item.title.is_empty() {
                self.item_id.to_owned()
            } else {
                item.title
            }),
            due_at: None,
            metadata: None,
            assignee: None,
        })
    }
}

fn recipient_error(error: FastApiError) -> FastApiError {
    match error.status() {
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Mentioned user cannot view this issue",
        ),
        _ => error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recipient_visibility_errors_do_not_disclose_issue_existence() {
        for code in [
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::BAD_GATEWAY,
        ] {
            let error = recipient_error(FastApiError::detail(code, "test"));
            assert_eq!(
                error.status(),
                if code == StatusCode::BAD_GATEWAY {
                    code
                } else {
                    StatusCode::UNPROCESSABLE_ENTITY
                }
            );
        }
    }
}
