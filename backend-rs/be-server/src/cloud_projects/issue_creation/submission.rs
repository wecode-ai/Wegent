// SPDX-License-Identifier: Apache-2.0

//! Manual feedback is an Issue creation entry point. The reporter cannot supply
//! an assignee, automation, workflow, or arbitrary project.
use super::*;
use crate::responses::rate_limit::{self, RateLimit};
use brz_http::RequestHttp;
use brz_http_server::{Body, Multipart, Query, Upload};
use brz_mysql::{FromMysqlRow, Json, MysqlTransactionService as Tx};
use serde::{Deserialize, Serialize};
use wegent_identity::auth::OptionalSessionUser;
use wegent_project_coordination::project_store::{self as store, LIVE};
use wegent_storage::s3_signing::hex_sha256;

struct Feedback<'a> {
    automation: &'a AutomationGateway,
    notices: &'a delivery::Queue,
    events: &'a delivery::Queue<String>,
    public_feedback_channel: bool,
}

mod access;
mod creation;
mod receipt;
mod upload;
use access::Destination;
use receipt::Receipt;

pub(crate) fn bundle_limit() -> usize {
    crate::config::env_or_dotenv("WEWORK_FEEDBACK_MAX_BUNDLE_SIZE_MB")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(250)
        .saturating_mul(1024 * 1024)
}

#[derive(Deserialize)]
struct Options {
    preview: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Form {
    report_id: String,
    receipt_token: Option<String>,
    expected_project_id: Option<String>,
    title: String,
    description: String,
    context: String,
}

impl Form {
    fn validate(&self, preview: bool, bundle: bool) -> Result<(), FastApiError> {
        if self.report_id.len() > 64
            || !self
                .report_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return Err(invalid("Invalid feedback report ID"));
        }
        if let Some(token) = &self.receipt_token
            && (token.len() != 64
                || !token
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
        {
            return Err(invalid("Invalid feedback receipt token"));
        }
        if preview {
            return Ok(());
        }
        if !bundle
            && self
                .expected_project_id
                .as_deref()
                .is_none_or(str::is_empty)
        {
            return Err(invalid("bundle is required"));
        }
        if self.report_id.is_empty()
            || !(1..=255).contains(&self.title.chars().count())
            || self.description.chars().count() > 20000
        {
            return Err(invalid("Invalid feedback report, title or description"));
        }
        if !self.context.is_empty()
            && !serde_json::from_str::<Value>(&self.context).is_ok_and(|v| v.is_object())
        {
            return Err(invalid("context must be an object"));
        }
        Ok(())
    }

    fn proof(&self) -> Option<String> {
        self.receipt_token
            .as_ref()
            .map(|t| hex_sha256(t.as_bytes()))
    }

    fn input(&self, report_only: bool) -> Result<Input, FastApiError> {
        let marker = format!("Feedback report: {}", self.report_id);
        let description = [self.description.trim(), marker.as_str()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let mut input = Input::decode(
            json!({"title":self.title,"description":description,"tags":["feedback","wework"]}),
        )?;
        input.feedback_report_id = Some(self.report_id.clone());
        input.report_only = report_only;
        Ok(input)
    }
}

async fn parse(
    body: &[u8],
    content_type: Option<&str>,
) -> Result<(Form, Option<Upload>), FastApiError> {
    if body.is_empty() {
        return Ok((Form::default(), None));
    }
    let mime = content_type.unwrap_or_default();
    if mime.split(';').next().is_some_and(|s| {
        s.trim()
            .eq_ignore_ascii_case("application/x-www-form-urlencoded")
    }) {
        return brz_http_server::__private::form::<Form>(body, Some(mime.as_bytes()))
            .map(|form| (form.0, None))
            .map_err(|_| invalid("Invalid feedback form"));
    }
    let fields: Multipart = brz_http_server::__private::multipart(body, Some(mime.as_bytes()))
        .await
        .map_err(|_| invalid("Invalid multipart form"))?;
    let form = fields
        .form::<Form>()
        .map_err(|_| invalid("Invalid feedback form"))?;
    let bundle = fields
        .fields
        .into_iter()
        .rev()
        .find(|field| field.name == "bundle");
    if bundle.as_ref().is_some_and(|file| file.filename.is_none()) {
        return Err(invalid("Invalid feedback bundle"));
    }
    Ok((form, bundle))
}

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "反馈通道异常，请联系开发者",
    )
}
fn conflict(message: &str) -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, message)
}
fn response(status: StatusCode, body: Value) -> Result<Response, FastApiError> {
    Ok(Response::owned_bytes(
        status,
        serde_json::to_vec(&body).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}

async fn check_limit(
    redis: Option<&RedisService>,
    preview: bool,
    forwarded: Option<&str>,
) -> Result<(), FastApiError> {
    let (action, limit) = if preview {
        ("preview", RateLimit::per_minute(60))
    } else {
        (
            "submit",
            crate::config::env_or_dotenv("WEWORK_FEEDBACK_RATE_LIMIT")
                .and_then(|s| RateLimit::parse(&s))
                .unwrap_or(RateLimit {
                    amount: 5,
                    multiples: 1,
                    granularity: "hour",
                    expiry: 3600,
                }),
        )
    };
    let key = format!("{action}:{}", rate_limit::client_ip(forwarded));
    if rate_limit::hit(redis, limit, &key, "/api/v1/feedback").await {
        return Ok(());
    }
    Err(FastApiError::detail(
        StatusCode::TOO_MANY_REQUESTS,
        "Rate limit exceeded",
    ))
}

#[brz_http_server::post("/api/v1/feedback", access = optional)]
#[allow(clippy::too_many_arguments)]
async fn submit_feedback(
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(issue_notices)] notices: &delivery::Queue,
    #[inject(issue_events)] events: &delivery::Queue<String>,
    #[inject(public_feedback_channel)] public_feedback_channel: &bool,
    #[inject(attachment_http)] http: RequestHttp<'_>,
    #[auth] user: Option<OptionalSessionUser>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-forwarded-for")] forwarded: Option<&str>,
    #[header("content-type")] mime: Option<&str>,
    query: Query<Options>,
    body: Body<'_>,
) -> Result<Response, FastApiError> {
    if user.is_none() && (authorization.is_some() || !*public_feedback_channel) {
        return Err(FastApiError::unauthorized("Invalid feedback credentials"));
    }
    let preview = match query
        .preview
        .as_deref()
        .unwrap_or("false")
        .to_ascii_lowercase()
        .as_str()
    {
        "1" | "true" | "yes" | "on" | "t" | "y" => true,
        "0" | "false" | "no" | "off" | "f" | "n" => false,
        _ => return Err(invalid("Invalid preview flag")),
    };
    check_limit(automation.queue.redis.as_ref(), preview, forwarded).await?;
    let (form, bundle) = parse(&body, mime).await?;
    form.validate(preview, bundle.is_some())?;
    let id = crate::config::env_or_dotenv("WEWORK_FEEDBACK_PROJECT_ID").unwrap_or_default();
    if id.trim().is_empty() && preview {
        return response(StatusCode::OK, json!({"state":"unconfigured"}));
    }
    let project = id
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(unavailable)?;
    let reporter = user.map(|u| Arc::new(u.0));
    let result = creation::process(
        &Feedback {
            automation,
            notices,
            events,
            public_feedback_channel: *public_feedback_channel,
        },
        &http,
        project,
        reporter,
        &form,
        preview,
        bundle.as_ref(),
    )
    .await?;
    response(
        if preview {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        result,
    )
}

async fn deliver(state: &Feedback<'_>, created: Option<Created>, event: Option<String>) {
    match created {
        Some(Created::Local(mut saved)) => created_notices(
            &state.automation.queue.mysql,
            state.automation.queue.redis.as_ref(),
            state.automation.queue.socketio_redis.as_ref(),
            state.notices,
            &mut saved,
        ),
        Some(Created::External(_, notices, _)) => {
            notices
                .deliver(&state.automation.queue, state.notices)
                .await
        }
        None => {}
    }
    if let Some(id) = event {
        delivery::submit_event(state.events, id);
    }
}
