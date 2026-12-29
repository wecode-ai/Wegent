// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Admin device monitoring. SQL filters the static fields. Presence and
//! executor version are live Redis data, so they precede pagination when used.
mod stats;
use super::{
    DevicesState, FastApiError, OnlineStateInput, online_key, online_status,
    runtime_capacity_slot_values,
};
use brz_collections::BrzHashSet;
use brz_http_server::StatusCode;
use brz_json::JsonProjection;
use brz_mysql::MysqlService;
use brz_redis::{Redis, RedisBytes};
use pep440_rs::Version;
use serde::{Deserialize, Serialize};
use serde_json::json;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_device_identity::{DeviceKindRow, device_connection_route_id};
use wegent_identity::auth::AdminUser;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

#[derive(Default, Deserialize)]
struct Filters {
    page: Option<i64>,
    limit: Option<i64>,
    status: Option<String>,
    device_type: Option<String>,
    bind_shell: Option<String>,
    search: Option<String>,
    version: Option<String>,
    version_op: Option<String>,
}

#[derive(Serialize)]
struct DevicePage {
    items: Vec<AdminDevice>,
    total: usize,
}

#[derive(Serialize)]
struct AdminDevice {
    id: i64,
    device_id: String,
    name: String,
    status: String,
    device_type: String,
    bind_shell: String,
    user_id: i64,
    user_name: String,
    client_ip: Option<String>,
    executor_version: Option<String>,
    slot_used: i64,
    slot_max: i64,
    created_at: Option<String>,
}

#[derive(brz_mysql::FromMysqlRow)]
struct Owner {
    users_id: i64,
    users_user_name: String,
}

struct Device {
    row: DeviceKindRow,
    owner: i64,
    created_at: Option<chrono::NaiveDateTime>,
    online: Option<JsonProjection<OnlineStateInput>>,
}

impl From<KindRow> for Device {
    fn from(kind: KindRow) -> Self {
        Self {
            owner: kind.user_id,
            created_at: kind.created_at,
            online: None,
            row: DeviceKindRow {
                id: kind.id,
                name: kind.name,
                json: kind.json.0,
            },
        }
    }
}

impl Device {
    fn field(&self, name: &str) -> Option<&str> {
        self.row.json.get("spec")?.get(name)?.as_str()
    }
    fn device_type(&self) -> &str {
        self.field("deviceType").unwrap_or("local")
    }
    fn shell(&self) -> &str {
        self.field("bindShell").unwrap_or("claudecode")
    }
    fn status(&self) -> String {
        online_status(self.online.as_ref())
    }
    fn version(&self) -> Option<&str> {
        self.online
            .as_ref()?
            .value
            .as_ref()?
            .executor_version
            .as_deref()
    }
    fn render(&self, owners: &[Owner]) -> AdminDevice {
        let device_id = self.field("deviceId").unwrap_or(&self.row.name);
        let (slot_used, slot_max) = runtime_capacity_slot_values(self.online.as_ref());
        AdminDevice {
            id: self.row.id,
            device_id: device_id.to_owned(),
            name: self.field("displayName").unwrap_or(device_id).to_owned(),
            status: self.status(),
            device_type: self.device_type().into(),
            bind_shell: self.shell().into(),
            user_id: self.owner,
            user_name: owners
                .iter()
                .find(|o| o.users_id == self.owner)
                .map(|o| o.users_user_name.as_str())
                .unwrap_or("Unknown")
                .to_owned(),
            client_ip: self.field("clientIp").map(str::to_owned),
            executor_version: self.version().map(str::to_owned),
            slot_used,
            slot_max,
            created_at: self
                .created_at
                .map(|d| d.format("%Y-%m-%dT%H:%M:%S").to_string()),
        }
    }
}

fn base_query() -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active = true"
    )
}

fn ids_list(ids: impl Iterator<Item = i64>) -> String {
    ids.map(|n| n.to_string()).collect::<Vec<_>>().join(", ")
}

type VersionFilter<'a> = (&'a str, Version);

impl Filters {
    fn validate(&self) -> Result<(usize, usize, Option<VersionFilter<'_>>), FastApiError> {
        let page = self.page.unwrap_or(1);
        let limit = self.limit.unwrap_or(20);
        let mut errors = vec![];
        for (name, value) in [("page", page), ("limit", limit)] {
            if value < 1 {
                errors.push(json!({"type":"greater_than_equal","loc":["query",name],"msg":"Input should be greater than or equal to 1","input":value.to_string(),"ctx":{"ge":1}}));
            } else if name == "limit" && value > 100 {
                errors.push(json!({"type":"less_than_equal","loc":["query",name],"msg":"Input should be less than or equal to 100","input":value.to_string(),"ctx":{"le":100}}));
            }
        }
        if let Some(status) = self.status.as_deref()
            && !matches!(status, "online" | "offline" | "busy")
        {
            errors.push(json!({"type":"enum","loc":["query","status"],"msg":"Input should be 'online', 'offline' or 'busy'","input":status,"ctx":{"expected":"'online', 'offline' or 'busy'"}}));
        }
        let op = self.version_op.as_deref().unwrap_or("gte");
        if !matches!(op, "gt" | "gte" | "eq" | "lt" | "lte") {
            errors.push(json!({"type":"literal_error","loc":["query","version_op"],"msg":"Input should be 'gt', 'gte', 'eq', 'lt' or 'lte'","input":op,"ctx":{"expected":"'gt', 'gte', 'eq', 'lt' or 'lte'"}}));
        }
        if !errors.is_empty() {
            return Err(FastApiError::request_validation(errors));
        }
        let version = self
            .version
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty() && self.status.as_deref() != Some("offline"))
            .map(|v| {
                v.parse::<Version>()
                    .map(|version| (op, version))
                    .map_err(|_| {
                        FastApiError::detail(
                            StatusCode::BAD_REQUEST,
                            format!("Invalid version filter: {v}"),
                        )
                    })
            })
            .transpose()?;
        Ok((
            ((page - 1) as usize).saturating_mul(limit as usize),
            limit as usize,
            version,
        ))
    }

    async fn query(&self, mysql: &MysqlService) -> Result<String, FastApiError> {
        let mut sql = base_query();
        for (key, default, value) in [
            ("deviceType", "local", &self.device_type),
            ("bindShell", "claudecode", &self.bind_shell),
        ] {
            if let Some(value) = value.as_deref().filter(|s| !s.is_empty()) {
                sql.push_str(&format!(" AND coalesce(json_unquote(json_extract(kinds.json, '$.spec.{key}')), '{default}') = {}",quote_sql_literal(value)));
            }
        }
        if let Some(search) = self.search.as_deref().filter(|s| !s.is_empty()) {
            let like = quote_sql_literal(&format!("%{search}%"));
            let users:Vec<(i64,)> = mysql.fetch_all(format!("SELECT users.id AS users_id FROM users WHERE lower(users.user_name) LIKE lower({like})"),()).await.map_err(|_|FastApiError::unhandled())?;
            let pattern = |key: &str| {
                format!(
                    "lower(coalesce(json_unquote(json_extract(kinds.json, '$.spec.{key}')), kinds.name)) LIKE lower({like})"
                )
            };
            sql.push_str(&format!(
                " AND ({} OR {}",
                pattern("displayName"),
                pattern("deviceId")
            ));
            if !users.is_empty() {
                sql.push_str(&format!(
                    " OR kinds.user_id IN ({})",
                    ids_list(users.into_iter().map(|(id,)| id))
                ));
            }
            sql.push(')');
        }
        Ok(sql)
    }
}

fn matches_version(value: Option<&str>, filter: &VersionFilter<'_>) -> bool {
    let Some(v) = value.and_then(|raw| raw.trim().parse::<Version>().ok()) else {
        return false;
    };
    match filter.0 {
        "gt" => v > filter.1,
        "gte" => v >= filter.1,
        "eq" => v == filter.1,
        "lt" => v < filter.1,
        _ => v <= filter.1,
    }
}

async fn read_devices(mysql: &MysqlService, sql: String) -> Result<Vec<Device>, FastApiError> {
    let rows: Vec<KindRow> = mysql
        .fetch_all(sql, ())
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(rows.into_iter().map(Device::from).collect())
}

async fn read_owners(mysql: &MysqlService, devices: &[Device]) -> Result<Vec<Owner>, FastApiError> {
    if devices.is_empty() {
        return Ok(vec![]);
    }
    let ids = devices.iter().map(|d| d.owner).collect::<BrzHashSet<_>>();
    let columns = wegent_identity::user_reader::users_projection();
    mysql
        .fetch_all(
            format!(
                "SELECT {columns} FROM users WHERE users.id IN ({})",
                ids_list(ids.into_iter())
            ),
            (),
        )
        .await
        .map_err(|_| FastApiError::unhandled())
}

/// The admin API propagates a failed MGET instead of counting devices as offline.
async fn presence(
    redis: Option<&brz_redis::RedisService>,
    devices: &mut [Device],
) -> Result<(), FastApiError> {
    if devices.is_empty() {
        return Ok(());
    }
    let keys: Vec<_> = devices
        .iter()
        .map(|d| online_key(d.owner, &device_connection_route_id(&d.row)))
        .collect();
    let values: Vec<Option<RedisBytes>> = redis
        .ok_or_else(FastApiError::unhandled)?
        .mget(keys)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    if values.len() != devices.len() {
        return Err(FastApiError::unhandled());
    }
    for (d, bytes) in devices.iter_mut().zip(values) {
        if let Some(bytes) = bytes {
            let value: serde_json::Value =
                serde_json::from_slice(bytes.as_ref()).map_err(|_| FastApiError::unhandled())?;
            if value.as_object().is_some_and(|map| !map.is_empty()) {
                d.online = Some(JsonProjection::from(value));
            }
        }
    }
    Ok(())
}

#[brz_http_server::get("/api/admin/device-monitor/devices")]
async fn devices(
    #[inject(state)] state: &DevicesState,
    #[auth] _admin: AdminUser,
    query: brz_http_server::Query<Filters>,
) -> Result<DevicePage, FastApiError> {
    let (offset, limit, version) = query.validate()?;
    let sql = query.query(&state.mysql).await?;
    let (devices, owners, total) = if version.is_none() && query.status.is_none() {
        let (total,): (i64,) = state
            .mysql
            .fetch_one(
                format!("SELECT count(*) AS count_1 FROM ({sql}) AS anon_1"),
                (),
            )
            .await
            .map_err(|_| FastApiError::unhandled())?;
        let mut page = read_devices(&state.mysql, format!("{sql} LIMIT {offset}, {limit}")).await?;
        let owners = read_owners(&state.mysql, &page).await?;
        presence(state.redis.as_ref(), &mut page).await?;
        (page, owners, total as usize)
    } else {
        let mut devices = read_devices(&state.mysql, sql).await?;
        presence(state.redis.as_ref(), &mut devices).await?;
        devices.retain(|d| {
            query.status.as_ref().is_none_or(|s| *s == d.status())
                && version
                    .as_ref()
                    .is_none_or(|f| matches_version(d.version(), f))
        });
        let total = devices.len();
        let page = devices
            .into_iter()
            .skip(offset)
            .take(limit)
            .collect::<Vec<_>>();
        let owners = read_owners(&state.mysql, &page).await?;
        (page, owners, total)
    };
    Ok(DevicePage {
        total,
        items: devices.iter().map(|d| d.render(&owners)).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn device(kind: &str) -> Device {
        Device {
            owner: 1,
            created_at: None,
            online: None,
            row: DeviceKindRow {
                id: 19,
                name: "name".into(),
                json: json!({"spec":{"deviceType":kind,"deviceId":"logical"}}),
            },
        }
    }

    #[test]
    fn admin_reads_are_registered() {
        for path in [
            "/api/admin/device-monitor/devices",
            "/api/admin/device-monitor/stats",
        ] {
            assert!(
                crate::registered_routes()
                    .iter()
                    .any(|(route, bits)| *route == path && bits & 2 != 0)
            );
        }
    }
    #[test]
    fn filter_bounds_and_offline_version_exception() {
        let mut filters = Filters {
            version: Some("invalid".into()),
            ..Default::default()
        };
        assert_eq!(
            filters.validate().unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );
        filters.status = Some("offline".into());
        assert_eq!(filters.validate().unwrap(), (0, 20, None));
        filters.page = Some(0);
        assert_eq!(
            filters.validate().unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let version: Version = "1.3".parse().unwrap();
        assert!(matches_version(Some("1.3.0rc1"), &("lt", version.clone())));
        assert!(!matches_version(None, &("gte", version)));
    }
    #[test]
    fn app_transport_id_is_independent_of_display_id_and_slots_are_validated() {
        let mut value = device("app");
        assert_eq!(device_connection_route_id(&value.row), "app-record-19");
        value.online = Some(JsonProjection::from(
            json!({"executor_version":"1.4","runtime_capacity":{"active":1,"limit":3,"active_task_ids":["x"]}}),
        ));
        let item = value.render(&[]);
        assert_eq!(item.status, "online");
        assert_eq!(item.device_id, "logical");
        assert_eq!(item.user_name, "Unknown");
        assert_eq!((item.slot_used, item.slot_max), (1, 3));
    }
}
