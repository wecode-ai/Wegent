// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! An owned Device resolved once, distinct from caller-supplied aliases.

use super::{DeviceKindRow, DeviceType, RuntimeRouteIdentity, identity_from_device};
use brz_mysql::MysqlExecutor;
use brz_mysql::MysqlResult;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceBinding {
    owner: i64,
    record_id: i64,
    identity: std::sync::Arc<RuntimeRouteIdentity>,
}

impl DeviceBinding {
    pub fn from_owned_record(owner: i64, row: &DeviceKindRow) -> Option<Self> {
        Some(Self {
            owner,
            record_id: row.id,
            identity: std::sync::Arc::new(identity_from_device(row)?),
        })
    }

    pub fn canonical_id(&self) -> &str {
        &self.identity.logical_device_id
    }

    pub fn runtime_identity(&self) -> &RuntimeRouteIdentity {
        &self.identity
    }

    pub fn record_id(&self) -> i64 {
        self.record_id
    }

    pub fn is_cloud(&self) -> bool {
        matches!(
            self.identity.device_type,
            DeviceType::Cloud | DeviceType::Remote
        )
    }

    /// Revalidate the exact owned record; never reinterpret its name as an alias.
    pub async fn validate_on<Q: MysqlExecutor>(
        &self,
        query: &mut Q,
        owner: i64,
    ) -> MysqlResult<bool> {
        if owner != self.owner {
            return Ok(false);
        }
        let row: Option<DeviceKindRow> = query.fetch_optional(
            "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default' AND is_active=true",
            (self.record_id,owner),
        ).await?;
        Ok(row
            .as_ref()
            .and_then(|row| Self::from_owned_record(owner, row))
            .as_ref()
            == Some(self))
    }

    pub fn pin_snapshot(&self, snapshot: &mut super::DeviceIdentitySnapshot) {
        for id in [
            self.canonical_id(),
            self.identity.runtime_device_id.as_str(),
        ] {
            snapshot.pin_bound_identity(self.owner, id, self.canonical_id(), self.is_cloud());
        }
    }
}
