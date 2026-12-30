//! New project-pool sessions may move after the previous Runner goes offline.

use anyhow::Result;
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json};
use brz_redis::Redis;
use brz_redis::RedisService;
use serde_json::Value;

use crate::{
    device_identity::{DeviceKindRow, identity_from_device},
    device_online_state::online_key,
};

use super::runner_recovery;
use crate::background_jobs::robot::model::{Execution, runner_routes};

#[derive(FromMysqlRow)]
struct BoundDevice {
    id: i64,
    user_id: i64,
    name: String,
    json: Json<Value>,
}

pub(crate) async fn bound_device_offline(
    redis: Option<&RedisService>,
    query: &mut impl MysqlExecutor,
    bound: &str,
) -> Result<bool> {
    let (Some(redis), Ok(id)) = (redis, bound.parse::<i64>()) else {
        return Ok(false);
    };
    let device: Option<BoundDevice> = query.fetch_optional(
        "SELECT id,user_id,name,json FROM kinds WHERE id=? AND kind='Device' AND namespace='default'",
        (id,),
    ).await?;
    let Some(device) = device else {
        return Ok(false);
    };
    let kind = DeviceKindRow {
        id: device.id,
        name: device.name,
        json: device.json.0,
    };
    let Some(identity) = identity_from_device(&kind) else {
        return Ok(false);
    };
    // Use the Redis primary. A lagging replica or a read error cannot
    // establish that a Runner has gone offline.
    let key = online_key(device.user_id, &identity.runtime_device_id);
    let exists: Result<i64, _> = redis
        .eval(
            "return redis.call('EXISTS', KEYS[1])",
            [key],
            [] as [&str; 0],
        )
        .await;
    Ok(matches!(exists, Ok(0)))
}

pub(crate) async fn permits_on(
    redis: Option<&RedisService>,
    query: &mut impl MysqlExecutor,
    execution: &Execution,
    bound: &str,
) -> Result<bool> {
    let selection = execution.selection();
    if !execution.routed()
        || runner_recovery::original_session(execution)
        || !execution.execution_device_id.is_empty()
        || selection["resolved_environment_id"].as_str().is_some()
        || !runner_routes(&execution.agent_id, &selection)
            .all(|(_, route)| route["execution_policy"]["mode"] == "project_pool")
        || !bound_device_offline(redis, query, bound).await?
    {
        return Ok(false);
    }
    let active: Option<(i64,)> = query.fetch_optional(
        "SELECT id FROM loop_item_executions WHERE loop_item_id=? AND status IN ('claimed','running','cancel_requested') LIMIT 1",
        (execution.loop_item_id.as_str(),),
    ).await?;
    Ok(active.is_none())
}
