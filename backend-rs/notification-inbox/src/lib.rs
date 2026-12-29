// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Desktop notifications and notification preferences over the user inbox.

#![forbid(unsafe_code)]

mod inbox;
mod preferences;

pub use inbox::NOTIFICATION_COLUMNS;

use std::sync::Arc;

use brz_mysql::MysqlService;
use wegent_identity::auth::AppAuthenticator;
use wegent_identity::user_reader::UserByIdReader;

/// The inbox routes' application state: the retained MySQL service plus the
/// deployment `userReader`, whose `invalidate_user_cache` is the source
/// `User` `after_update` listener for preference writes.
pub struct NotificationInboxState {
    pub mysql: MysqlService,
    pub user_reader: Arc<dyn UserByIdReader>,
}

brz_http_server::registry!(
    dependencies(state: Arc<NotificationInboxState>),
    auth = AppAuthenticator
);

pub fn routes(
    mysql: MysqlService,
    user_reader: Arc<dyn UserByIdReader>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    let state = Arc::new(NotificationInboxState { mysql, user_reader });
    brz_http_server::handlers!(state = state)
}

wegent_http_compat::define_registered_routes!(__http_registry_http_apis);
