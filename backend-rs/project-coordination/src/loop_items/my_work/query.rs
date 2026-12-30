//! My Work filters and database keyset order, shared by both page boundaries.
use crate::{
    cloud_projects::LOOP_ITEMS_COLUMNS,
    http_compat::FastApiError,
    loop_tasks::{http_error::HttpError, loop_repository::related_item_predicate_sql},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

#[derive(Default, Deserialize)]
pub(super) struct Query {
    pub limit: Option<u32>,
    pub cursor: Option<String>,
    pub scope: Option<String>,
    pub include_completed: Option<bool>,
    pub order: Option<String>,
    pub unlinked: Option<bool>,
    pub archived: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {
    pub v: u8,
    pub user_id: i32,
    pub updated_at: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attention: Option<[u8; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<String>,
}
impl Cursor {
    pub fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).expect("cursor fields are serializable"))
    }
    pub fn timestamp(&self) -> Option<chrono::NaiveDateTime> {
        if !(self.updated_at.len() == 19 || (21..=26).contains(&self.updated_at.len()))
            || self.updated_at.as_bytes()[0] == b'0'
        {
            return None;
        }
        chrono::NaiveDateTime::parse_from_str(&self.updated_at, "%Y-%m-%d %H:%M:%S%.f").ok()
    }
}
impl Query {
    pub fn order(&self) -> &str {
        self.order.as_deref().unwrap_or("recent")
    }
    pub fn limit(&self) -> usize {
        self.limit.unwrap_or(100) as usize
    }
    pub fn validate(&self, user: i32) -> Result<Option<Cursor>, FastApiError> {
        let mut errors = vec![];
        for (field, input, allowed) in [
            (
                "scope",
                self.scope.as_deref(),
                &["assigned", "created", "participating"][..],
            ),
            (
                "order",
                self.order.as_deref(),
                &["recent", "attention", "activity", "assignment", "priority"][..],
            ),
        ] {
            if let Some(value) = input
                && !allowed.contains(&value)
            {
                let expected = format!(
                    "'{}' or '{}'",
                    allowed[..allowed.len() - 1].join("', '"),
                    allowed.last().unwrap()
                );
                errors.push(serde_json::json!({"type":"literal_error","input":value,"loc":["query",field],"msg":format!("Input should be {expected}"),"ctx":{"expected":expected}}));
            }
        }
        if !(1..=100).contains(&self.limit()) {
            let (kind, msg, ctx) = if self.limit() == 0 {
                (
                    "greater_than_equal",
                    "Input should be greater than or equal to 1",
                    serde_json::json!({"ge":1}),
                )
            } else {
                (
                    "less_than_equal",
                    "Input should be less than or equal to 100",
                    serde_json::json!({"le":100}),
                )
            };
            errors.push(serde_json::json!({"type":kind,"msg":msg,"ctx":ctx,"loc":["query","limit"],"input":self.limit().to_string()}));
        }
        if let Some(value) = &self.cursor
            && value.len() > 2048
        {
            errors.push(serde_json::json!({"type":"string_too_long","msg":"String should have at most 2048 characters","loc":["query","cursor"],"ctx":{"max_length":2048},"input":value}));
        }
        if !errors.is_empty() {
            return Err(FastApiError::request_validation(errors));
        }
        let Some(raw) = &self.cursor else {
            return Ok(None);
        };
        let sorted = self.order() != "recent";
        URL_SAFE_NO_PAD
            .decode(raw.trim_end_matches('='))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Cursor>(&bytes).ok())
            .filter(|c| {
                c.v == 1
                    && c.user_id == user
                    && c.order.as_deref() == sorted.then_some(self.order())
                    && c.attention.is_some() == sorted
                    && c.attention.unwrap_or_default().iter().all(|v| *v <= 4)
                    && c.timestamp().is_some()
                    && (1..=64).contains(&c.id.chars().count())
                    && !c.id.contains('\0')
            })
            .map(Some)
            .ok_or_else(|| HttpError::new(StatusCode::BAD_REQUEST, "Invalid My Work cursor").into())
    }

    fn keys(&self, user: i32) -> (String, String, String) {
        let zero = "CAST(0 AS SIGNED INTEGER)";
        let terminal =
            "CASE WHEN (loop_items.status IN ('completed', 'cancelled', 'archived')) THEN 4";
        let render = |sql: &str| sql.trim().replace("{user_id}", &user.to_string());
        let assigned = self.scope.as_deref() == Some("assigned");
        let rank = match self.order() {
            "recent" => {
                return (
                    zero.into(),
                    zero.into(),
                    "CAST(loop_items.updated_at AS CHAR)".into(),
                );
            }
            "assignment" => {
                let at = render(include_str!("assignment.sql"));
                return (
                    format!("{terminal} WHEN ({at} IS NULL) THEN 3 ELSE 0 END"),
                    zero.into(),
                    format!("CAST(coalesce({at}, '9999-01-01 00:00:00') AS CHAR)"),
                );
            }
            "attention" => format!(
                "{}{} ELSE 3 END",
                render(include_str!("attention.sql")),
                if assigned {
                    format!(" {}", render(include_str!("assigned.sql")))
                } else {
                    String::new()
                }
            ),
            _ => format!("{terminal} ELSE 0 END"),
        };
        let priority = if self.order() == "priority" || self.order() == "attention" && assigned {
            "CASE WHEN (loop_items.priority = 'urgent') THEN 0 WHEN (loop_items.priority = 'high') THEN 1 WHEN (loop_items.priority = 'medium') THEN 2 WHEN (loop_items.priority = 'low') THEN 3 ELSE 4 END"
        } else {
            zero
        };
        (
            rank,
            priority.into(),
            include_str!("activity.sql").trim().into(),
        )
    }
    pub fn sql(&self, user: i32, projects: &[&str], before: Option<&Cursor>) -> String {
        let (rank, priority, activity) = self.keys(user);
        let mut sql = format!(
            "SELECT {LOOP_ITEMS_COLUMNS}, {activity} AS cursor_updated_at, {rank} AS attention_rank, {priority} AS attention_priority \nFROM loop_items \nWHERE (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))"
        );
        if self.unlinked == Some(true) {
            let archived = self.archived.unwrap_or(false);
            sql.push_str(&format!(" AND (loop_items.cloud_project_id IS NULL OR loop_items.cloud_project_id = '') AND (loop_items.created_by_user_id = {user} OR loop_items.id IN (SELECT loop_items.loop_item_id FROM loop_items WHERE loop_items.user_id = {user} AND loop_items.resource_type IN ('collaborator'))) AND coalesce(CASE JSON_EXTRACT(loop_items.metadata, '$.\\\"archived\\\"') WHEN 'null' THEN NULL WHEN true THEN true ELSE false END, false) = {archived}"));
        } else {
            let ids = projects
                .iter()
                .map(|id| quote(id))
                .collect::<Vec<_>>()
                .join(", ");
            let visible = if ids.is_empty() {
                "FALSE".to_owned()
            } else {
                format!(
                    "loop_items.cloud_project_id IN ({ids}) AND ({})",
                    related_item_predicate_sql(user)
                )
            };
            if matches!(self.scope.as_deref(), None | Some("participating")) {
                let invited = crate::loop_tasks::issue_invitation::invited_project_issue(user);
                sql.push_str(&format!(" AND (({visible}) OR EXISTS ({invited}))"));
            } else {
                sql.push_str(&format!(" AND {visible}"));
            }
        }
        match self.scope.as_deref() {
            Some("assigned") => sql.push_str(&format!(" AND loop_items.assignee_user_id = {user}")),
            Some("created") => {
                sql.push_str(&format!(" AND loop_items.created_by_user_id = {user}"))
            }
            _ => {}
        }
        if self.include_completed == Some(false) {
            sql.push_str(" AND (loop_items.status NOT IN ('completed', 'cancelled'))")
        }
        let (cmp, dir) = if self.order() == "assignment" {
            (">", "ASC")
        } else {
            ("<", "DESC")
        };
        if let Some(cursor) = before {
            let [r, p] = cursor.attention.unwrap_or_default();
            let t = quote(&cursor.updated_at);
            let id = quote(&cursor.id);
            sql.push_str(&format!(" AND ({rank} > {r} OR {rank} = {r} AND {priority} > {p} OR {rank} = {r} AND {priority} = {p} AND ({activity} {cmp} {t} OR {activity} = {t} AND loop_items.id < {id}))"));
        }
        format!(
            "{sql} AND loop_items.resource_type IN ('task') ORDER BY {rank}, {priority}, {activity} {dir}, loop_items.id DESC \n LIMIT {}",
            self.limit() + 1
        )
    }
}
