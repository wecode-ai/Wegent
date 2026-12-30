// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/// Records the source `User.after_update` cache invalidation calls.
#[derive(Default)]
pub(super) struct RecordingReader {
    pub(super) fail: bool,
    pub(super) calls: std::sync::Mutex<Vec<(i64, String)>>,
}

impl RecordingReader {
    pub(super) fn calls(&self) -> Vec<(i64, String)> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl wegent_identity::user_reader::UserByIdReader for RecordingReader {
    async fn get_by_id(
        &self,
        _user_id: i64,
    ) -> anyhow::Result<Option<wegent_identity::user_reader::UserRecord>> {
        Ok(None)
    }

    async fn get_by_name(
        &self,
        _user_name: &str,
    ) -> anyhow::Result<Option<wegent_identity::user_reader::UserRecord>> {
        Ok(None)
    }

    async fn get_entity_by_id(
        &self,
        _user_id: i64,
    ) -> anyhow::Result<Option<wegent_identity::user_reader::UserRecord>> {
        Ok(None)
    }

    async fn get_by_id_on(
        &self,
        _sql: &mut dyn wegent_identity::request_sql::RequestSql,
        _user_id: i64,
    ) -> anyhow::Result<Option<wegent_identity::user_reader::UserRecord>> {
        Ok(None)
    }

    async fn get_by_name_on(
        &self,
        _sql: &mut dyn wegent_identity::request_sql::RequestSql,
        _user_name: &str,
    ) -> anyhow::Result<Option<wegent_identity::user_reader::UserRecord>> {
        Ok(None)
    }

    async fn invalidate_user_cache(&self, user_id: i64, user_name: &str) -> anyhow::Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push((user_id, user_name.to_owned()));
        anyhow::ensure!(!self.fail, "cache unavailable");
        Ok(())
    }
}
