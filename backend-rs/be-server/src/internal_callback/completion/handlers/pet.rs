// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/services/pet/event_handlers.py` + `app/services/pet/manager.py`.
//!
//! A completed task grants the owner one chat of experience: the Pet Kind row
//! is read (and created when absent), its spec advanced, and the Socket.IO
//! `pet:experience_gained` frame published to the owner's room.
use brz_mysql::{Json, Mysql, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Map, Value, json};

use crate::internal_callback::py_json::python_dumps;
use crate::sql_support::{StatementArg, render_source_text};
use chrono::{Datelike, Local, NaiveDate};

use crate::internal_callback::completion::Completion;
use crate::internal_callback::completion::TaskCompletedEvent;
use crate::internal_callback::completion::sql;
use crate::internal_callback::socketio::publish_emit_in_room;

/// `EXP_PER_CHAT`.
const EXP_PER_CHAT: i64 = 1;
/// `STAGE_THRESHOLDS`.
const STAGE_THRESHOLDS: [(i64, i64); 3] = [(1, 0), (2, 1000), (3, 5000)];

/// `handle_task_completed_for_pet`.
pub(crate) async fn handle_task_completed_for_pet<M: Mysql, R: Redis>(
    ctx: &Completion<'_, M, R>,
    event: &TaskCompletedEvent<'_>,
) {
    if event.status != "COMPLETED" {
        return;
    }
    let user_id = event.user_id;
    let mysql = ctx
        .mysql
        .route(crate::task_routing::ByTaskId(user_id as u64));
    let ChatReward {
        exp_gained,
        experience,
        multiplier,
        new_stage,
        evolved,
    } = match add_chat_experience(&mysql, user_id).await {
        Ok(reward) => reward,
        Err(error) => {
            tracing::warn!(%error, "pet experience update failed");
            return;
        }
    };

    // `emit_pet_experience_gained`
    let room = format!("user:{user_id}");
    let payload = json!({
        "amount": exp_gained,
        "total": experience,
        "source": "chat",
        "multiplier": multiplier,
    });
    if let Err(error) =
        publish_emit_in_room(ctx.redis, "pet:experience_gained", &room, payload).await
    {
        tracing::warn!(%error, "pet experience emit failed");
    }

    if evolved {
        // `emit_pet_stage_evolved`: the stage-evolution frame published when a
        // threshold is crossed.
        let old_stage = new_stage - 1;
        let mut payload = Map::new();
        payload.insert("old_stage".into(), json!(old_stage));
        payload.insert("new_stage".into(), json!(new_stage));
        payload.insert(
            "old_stage_name".into(),
            Value::String(stage_name(old_stage).to_string()),
        );
        payload.insert(
            "new_stage_name".into(),
            Value::String(stage_name(new_stage).to_string()),
        );
        let room = format!("user:{user_id}");
        if let Err(error) = publish_emit_in_room(
            ctx.redis,
            "pet:stage_evolved",
            &room,
            Value::Object(payload),
        )
        .await
        {
            tracing::warn!(%error, "pet stage evolved emit failed");
        }
    }
}

struct ChatReward {
    exp_gained: i64,
    experience: i64,
    multiplier: f64,
    new_stage: i64,
    evolved: bool,
}

fn clock_error(error: impl std::fmt::Display) -> MysqlError {
    MysqlError::Database {
        code: None,
        sql_state: None,
        message: error.to_string(),
    }
}

/// The owner lookup and update share the source session. A new pet is
/// committed first, then refreshed before applying its initial reward.
async fn add_chat_experience(mysql: &impl Mysql, user_id: i64) -> MysqlResult<ChatReward> {
    let lookup = sql::pet_kind().replacen('?', &user_id.to_string(), 1);
    let (pet_id, reward) = mysql
        .with_transaction(async |tx| {
            let row: Option<MysqlRow> = tx.fetch_optional(lookup.as_str(), ()).await?;
            if let Some(row) = row {
                let id = row.get_required("kinds_id")?;
                let resource = row.get_required::<Json<Value>>("kinds_json")?.0;
                return Ok((id, Some(update_pet(tx, id, resource).await?)));
            }
            Ok((create_pet(tx, user_id).await?, None))
        })
        .await?;
    let refresh = sql::kind_refresh_by_id().replace('?', &pet_id.to_string());
    let reward = match reward {
        Some(reward) => reward,
        None => {
            mysql
                .with_transaction(async |tx| {
                    let row: MysqlRow = tx.fetch_one(refresh.as_str(), ()).await?;
                    update_pet(tx, pet_id, row.get_required::<Json<Value>>("json")?.0).await
                })
                .await?
        }
    };
    let _: MysqlRow = mysql.fetch_one(refresh, ()).await?;
    Ok(reward)
}

async fn update_pet(
    tx: &mut impl MysqlTransaction,
    id: i64,
    mut resource: Value,
) -> MysqlResult<ChatReward> {
    // Python date.today() has day precision, independent of the later audit clock.
    let ordinal = i64::from(Local::now().date_naive().num_days_from_ce());
    let today = i32::try_from(ordinal)
        .ok()
        .and_then(NaiveDate::from_num_days_from_ce_opt)
        .ok_or_else(|| clock_error("invalid pet activity day"))?;
    let spec = resource
        .get_mut("spec")
        .and_then(Value::as_object_mut)
        .ok_or(MysqlError::RowNotFound)?;
    let reward = apply_chat(spec, today);
    let updated = Local::now();
    let statement = pet_update(id, &resource, updated.naive_local())?;
    tx.execute(statement, ()).await?;
    Ok(reward)
}

fn pet_update(id: i64, resource: &Value, updated: chrono::NaiveDateTime) -> MysqlResult<String> {
    render_source_text(
        sql::update_kind_json(),
        &[
            StatementArg::Str(python_dumps(resource)),
            StatementArg::DateTime(updated),
            StatementArg::Int(id),
        ],
    )
}

fn apply_chat(spec: &mut Map<String, Value>, today: NaiveDate) -> ChatReward {
    // `_update_streak`
    let last_active = spec
        .get("lastActiveDate")
        .and_then(Value::as_str)
        .and_then(|value| chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").ok());
    let current_streak = spec
        .get("currentStreak")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let (new_streak, is_new_day) = match last_active {
        None => (1, true),
        Some(last) => match (today - last).num_days() {
            0 => (current_streak, false),
            1 => (current_streak + 1, true),
            _ => (1, true),
        },
    };
    if is_new_day {
        spec.insert("currentStreak".into(), json!(new_streak));
        spec.insert("lastActiveDate".into(), json!(today.to_string()));
        let longest = spec
            .get("longestStreak")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if new_streak > longest {
            spec.insert("longestStreak".into(), json!(new_streak));
        }
    }

    // `multiplier` and the gained experience.
    let multiplier = streak_multiplier(
        spec.get("currentStreak")
            .and_then(Value::as_i64)
            .unwrap_or(0),
    );
    let exp_gained = (EXP_PER_CHAT as f64 * multiplier).ceil() as i64;
    let total_chats = spec.get("totalChats").and_then(Value::as_i64).unwrap_or(0) + 1;
    let old_stage = spec.get("stage").and_then(Value::as_i64).unwrap_or(1);
    let experience = spec.get("experience").and_then(Value::as_i64).unwrap_or(0) + exp_gained;
    spec.insert("totalChats".into(), json!(total_chats));
    spec.insert("experience".into(), json!(experience));
    let new_stage = calculate_stage(experience);
    spec.insert("stage".into(), json!(new_stage));
    ChatReward {
        exp_gained,
        experience,
        multiplier,
        new_stage,
        evolved: new_stage > old_stage,
    }
}

/// `STAGE_NAMES` (`app/schemas/pet.py:218`).
fn stage_name(stage: i64) -> &'static str {
    match stage {
        1 => "baby",
        2 => "growing",
        3 => "mature",
        _ => "unknown",
    }
}

/// `_get_streak_multiplier`.
fn streak_multiplier(current_streak: i64) -> f64 {
    if current_streak >= 30 {
        1.5
    } else if current_streak >= 7 {
        1.2
    } else if current_streak >= 3 {
        1.1
    } else {
        1.0
    }
}

/// `_calculate_stage`.
fn calculate_stage(experience: i64) -> i64 {
    if experience >= STAGE_THRESHOLDS[2].1 {
        3
    } else if experience >= STAGE_THRESHOLDS[1].1 {
        2
    } else {
        1
    }
}

/// Insert the default Pet CRD and return the primary key for db.refresh().
async fn create_pet(tx: &mut impl MysqlTransaction, user_id: i64) -> MysqlResult<i64> {
    let resource = json!({
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Pet",
        "metadata": {"name": "my-pet", "namespace": "default"},
        "spec": {
            "petName": "Wegi",
            "stage": 1,
            "experience": 0,
            "totalChats": 0,
            "currentStreak": 0,
            "longestStreak": 0,
            "lastActiveDate": Value::Null,
            "appearanceTraits": {
                "primary_domain": "general",
                "secondary_domain": Value::Null,
                "color_tone": "gray",
                "accessories": [],
            },
            "svgSeed": svg_seed(),
            "isVisible": true,
        },
        "status": {"state": "Available"},
    });
    let inserted = tx
        .execute(
            sql::insert_pet_kind(),
            (
                user_id,
                "Pet",
                "my-pet",
                "default",
                python_dumps(&resource),
                true,
            ),
        )
        .await?;
    i64::try_from(inserted.last_insert_id).map_err(|_| MysqlError::RowNotFound)
}

/// `_generate_svg_seed`: 32 random bytes as hex.
fn svg_seed() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS randomness is available");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_day_is_independent_of_the_sql_update_time() {
        let mut pet = json!({"spec":{"lastActiveDate":"2025-02-28","currentStreak":6,
            "longestStreak":6,"experience":998,"totalChats":20,"stage":1}});
        let day = NaiveDate::from_ymd_opt(2025, 2, 28).unwrap();
        let reward = apply_chat(pet["spec"].as_object_mut().unwrap(), day);
        assert_eq!(reward.exp_gained, 2);
        assert!(reward.evolved);
        assert_eq!(pet["spec"]["currentStreak"], 6);
        assert_eq!(pet["spec"]["longestStreak"], 6);
        assert_eq!(pet["spec"]["totalChats"], 21);
        let next = day.succ_opt().unwrap();
        let sql = pet_update(7, &pet, next.and_hms_micro_opt(0, 0, 0, 12).unwrap()).unwrap();
        assert!(sql.contains(r#""lastActiveDate": "2025-02-28""#));
        assert!(sql.ends_with("updated_at='2025-03-01 00:00:00.000012' WHERE kinds.id = 7"));
        let reward = apply_chat(pet["spec"].as_object_mut().unwrap(), next);
        assert_eq!(reward.multiplier, 1.2);
        assert_eq!(pet["spec"]["currentStreak"], 7);
        assert_eq!(pet["spec"]["longestStreak"], 7);
        assert_eq!(pet["spec"]["lastActiveDate"], "2025-03-01");
    }

    #[test]
    fn streak_multipliers_match_the_source_thresholds() {
        assert_eq!(streak_multiplier(0), 1.0);
        assert_eq!(streak_multiplier(2), 1.0);
        assert_eq!(streak_multiplier(3), 1.1);
        assert_eq!(streak_multiplier(7), 1.2);
        assert_eq!(streak_multiplier(30), 1.5);
    }

    #[test]
    fn stages_follow_the_experience_thresholds() {
        assert_eq!(calculate_stage(0), 1);
        assert_eq!(calculate_stage(999), 1);
        assert_eq!(calculate_stage(1000), 2);
        assert_eq!(calculate_stage(4999), 2);
        assert_eq!(calculate_stage(5000), 3);
    }
}
