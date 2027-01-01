// SPDX-License-Identifier: Apache-2.0

use crate::plugins_installed::test_support::authenticated_user;
pub(super) use crate::plugins_installed::test_support::{ObservedMysql, installed_document};
use brz_mysql::Mysql;
use serde_json::Value;

pub(super) async fn authenticated_list<M: Mysql>(mysql: &M, device: Option<&str>) -> Value {
    let user = authenticated_user(mysql, "list-fixture").await;
    let response = super::list_installed(mysql, user.id, device).await.unwrap();
    serde_json::to_value(response).unwrap()
}
