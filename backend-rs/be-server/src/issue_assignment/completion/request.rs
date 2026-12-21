// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Completion accepts a partial schedule. Missing fields retain their values
//! while explicit nulls clear the respective endpoint.
use super::super::content::due_at;
use super::{FastApiError, LoopNodeSchema, StatusCode, Value, quote_sql_literal};
use chrono::NaiveDateTime;
use wegent_project_coordination::loop_node_storage::MYSQL_UNSET_DATETIME_SQL;

#[derive(Debug)]
pub(in crate::issue_assignment) struct Request {
    pub(super) version: i64,
    pub(in crate::issue_assignment) extra: Value,
    pub(in crate::issue_assignment) assignment: Option<super::super::AssignmentInput>,
    pub(super) status: String,
    pub(super) position: Option<super::super::request::Position>,
    start: Option<Option<NaiveDateTime>>,
    due: Option<Option<NaiveDateTime>>,
}
impl Request {
    pub(in crate::issue_assignment) fn parse_patch(
        body: &Value,
    ) -> Result<Option<Self>, FastApiError> {
        if body.get("status").is_none() {
            return Ok(None);
        }
        let mut status = body.clone();
        let mut extra = serde_json::json!({});
        for key in [
            "title",
            "description",
            "priority",
            "parent_id",
            "tags",
            "automation_rule_id",
            "milestone_id",
            "workflow",
            "execution_config",
            "security_level",
            "archived",
            "notify_assignee",
        ] {
            if let Some(value) = status.as_object_mut().and_then(|obj| obj.remove(key)) {
                extra[key] = value;
            }
        }
        Ok(Self::parse(&status)?.map(|mut value| {
            value.extra = extra;
            value
        }))
    }

    pub(in crate::issue_assignment) fn parse(body: &Value) -> Result<Option<Self>, FastApiError> {
        if !body["status"]
            .as_str()
            .is_some_and(|status| !status.is_empty() && status.chars().count() <= 32)
            || !body.as_object().is_some_and(|fields| {
                fields.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "version" | "status" | "start_at" | "due_at" | "position"
                    )
                })
            })
        {
            return Ok(None);
        }
        let version = body["version"].as_i64().ok_or_else(|| {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Missing version")
        })?;
        let invalid =
            || FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid issue position");
        let position = match &body["position"] {
            Value::Null => None,
            value
                if value
                    .get("beforeItemId")
                    .or_else(|| value.get("before_item_id"))
                    .is_some() =>
            {
                let position: super::super::request::Position =
                    serde_json::from_value(value.clone()).map_err(|_| invalid())?;
                if position
                    .before_item_id
                    .as_ref()
                    .is_some_and(|id| id.chars().count() > 64)
                {
                    return Err(invalid());
                }
                Some(position)
            }
            _ => return Err(invalid()),
        };
        Ok(Some(Self {
            extra: Value::Null,
            assignment: None,
            status: body["status"].as_str().unwrap().into(),
            position,
            version,
            start: body.get("start_at").map(due_at).transpose()?,
            due: body.get("due_at").map(due_at).transpose()?,
        }))
    }

    pub(super) fn validate(
        &self,
        start: Option<NaiveDateTime>,
        due: Option<NaiveDateTime>,
    ) -> Result<bool, FastApiError> {
        let next_start = self.start.unwrap_or(start);
        let next_due = self.due.unwrap_or(due);
        if matches!((next_start,next_due),(Some(a),Some(b)) if a>b) {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "start_at cannot be after due_at",
            ));
        }
        Ok((start, due) != (next_start, next_due))
    }

    pub(super) fn assignments(&self, schema: &LoopNodeSchema) -> Vec<String> {
        self.date_columns(|column| schema.unset(column, MYSQL_UNSET_DATETIME_SQL))
    }

    fn date_columns(&self, unset: impl Fn(&str) -> &'static str) -> Vec<String> {
        [("start_at", self.start), ("due_at", self.due)]
            .into_iter()
            .filter_map(|(name, value)| {
                let value = value?;
                let sql = value
                    .map(|dt| quote_sql_literal(&dt.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
                    .unwrap_or_else(|| unset(name).to_owned());
                Some(format!("{name}={sql}"))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn pending_position_distinguishes_append_and_omission() {
        let r = Request::parse(
            &json!({"status":"pending","version":1,"position":{"beforeItemId":null}}),
        )
        .unwrap()
        .unwrap();
        assert!(r.position.unwrap().before_item_id.is_none());
        assert!(Request::parse(&json!({"status":"pending","version":1,"position":{}})).is_err());
        assert!(
            Request::parse(&json!({"status":"pending","version":1}))
                .unwrap()
                .unwrap()
                .position
                .is_none()
        );
    }
    #[test]
    fn completion_schedule_preserves_order_and_normalizes_offsets() {
        let req=Request::parse(&json!({"version":4,"status":"completed","start_at":"2026-12-01T09:00:00+08:00","due_at":"2026-12-02T13:00:00"})).unwrap().unwrap();
        assert!(req.validate(None, None).unwrap());
        assert_eq!(
            req.date_columns(|_| "NULL"),
            [
                "start_at='2026-12-01 01:00:00'",
                "due_at='2026-12-02 13:00:00'"
            ]
        );
    }
    #[test]
    fn completion_schedule_distinguishes_missing_null_and_invalid() {
        let req = Request::parse(&json!({"version":1,"status":"completed","due_at":null}))
            .unwrap()
            .unwrap();
        assert_eq!(req.date_columns(|_| "NULL"), ["due_at=NULL"]);
        let req = Request::parse(
            &json!({"version":1,"status":"completed","start_at":"2026-11-02T11:00:00"}),
        )
        .unwrap()
        .unwrap();
        assert!(
            req.validate(None, Some("2026-11-01T00:00:00".parse().unwrap()))
                .is_err()
        );
        assert!(
            Request::parse(&json!({"version":1,"status":"completed","start_at":"invalid"}))
                .is_err()
        );
        assert!(
            Request::parse(&json!({"version":1,"status":"completed","assignee_user_id":2}))
                .unwrap()
                .is_none()
        );
        let unchanged = Request::parse(&json!({"version":1,"status":"completed"}))
            .unwrap()
            .unwrap();
        assert!(!unchanged.validate(None, None).unwrap());
        assert!(unchanged.date_columns(|_| "NULL").is_empty());
    }
}
