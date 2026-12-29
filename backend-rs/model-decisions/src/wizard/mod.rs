// SPDX-License-Identifier: Apache-2.0
//! Test assistant prompts and refine them using a server-selected model.

mod completion;
mod prompt;
mod stream;

use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use serde::{Deserialize, Serialize};
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;
use wegent_llm_proxy::model_config::extract_and_process_model_config;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

#[derive(Deserialize)]
struct IteratePromptRequest {
    current_prompt: String,
    test_message: String,
    model_response: String,
    user_feedback: String,
    selected_text: Option<String>,
    // The wizard, not the model under test, performs this review.
    #[serde(rename = "model_name")]
    _model_name: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
struct IteratePromptResponse {
    improved_prompt: String,
    changes_summary: String,
}

impl IteratePromptRequest {
    fn message(&self) -> String {
        let selected = self
            .selected_text
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| {
                format!(
                    "
The user selected this specific part of the AI response:
>>> {s} <<<

This selection helps you understand which part of the response the user's feedback refers to.
"
                )
            })
            .unwrap_or_default();
        format!(
            r#"Here is the current system prompt:
---
{}
---

The user tested it with this message:
"{}"

The AI responded with:
---
{}
---
{selected}
The user's feedback/request for changes:
"{}"

Please improve the system prompt based on this feedback. The full response context above helps you understand the structure and location of the selected content."#,
            self.current_prompt, self.test_message, self.model_response, self.user_feedback
        )
    }

    fn improved(self, text: &str) -> IteratePromptResponse {
        #[derive(Deserialize)]
        struct Improvement {
            improved_prompt: Option<String>,
            changes_summary: Option<String>,
        }
        let json = match (text.find('{'), text.rfind('}')) {
            (Some(start), Some(end)) if end >= start => &text[start..=end],
            _ => text,
        };
        match serde_json::from_str::<Improvement>(json) {
            Ok(r) => IteratePromptResponse {
                improved_prompt: r.improved_prompt.unwrap_or(self.current_prompt),
                changes_summary: r
                    .changes_summary
                    .unwrap_or_else(|| "Prompt updated based on feedback.".to_owned()),
            },
            Err(_) => IteratePromptResponse {
                improved_prompt: self.current_prompt,
                changes_summary:
                    "Could not parse the improvement. Please try again with different feedback."
                        .to_owned(),
            },
        }
    }
}

async fn find_wizard_model(
    mysql: &MysqlService,
    uid: i64,
) -> Result<Option<KindRow>, FastApiError> {
    let name = std::env::var("WIZARD_MODEL_NAME").unwrap_or_default();
    if !name.is_empty() {
        let sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.name = ? AND kinds.is_active = true LIMIT 1"
        );
        if let Some(model) = mysql
            .fetch_optional(sql, (name,))
            .await
            .map_err(|_| FastApiError::unhandled())?
        {
            return Ok(Some(model));
        }
    }
    for owner in [uid, 0] {
        let sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.is_active = true"
        );
        let rows: Vec<KindRow> = mysql
            .fetch_all(sql, (owner,))
            .await
            .map_err(|_| FastApiError::unhandled())?;
        if let Some(model) = rows.into_iter().next() {
            return Ok(Some(model));
        }
    }
    Ok(None)
}

async fn wizard_model(mysql: &MysqlService, uid: i64) -> Result<KindRow, FastApiError> {
    find_wizard_model(mysql, uid).await?.ok_or_else(|| FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to iterate prompt: 400: No available models found. Please configure a model first, or set WIZARD_MODEL_NAME in environment variables.",
    ))
}

#[brz_http_server::post("/api/wizard/iterate-prompt")]
async fn iterate_prompt(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[auth] user: SessionUser,
    body: IteratePromptRequest,
) -> Result<IteratePromptResponse, FastApiError> {
    let uid = i64::from(user.id);
    let model = wizard_model(mysql, uid).await?;
    let spec = &model.json.0["spec"];
    let config = extract_and_process_model_config(spec, uid, &user.user_name)?;
    if matches!(
        spec["modelConfig"]["env"]["model"].as_str(),
        Some("claude" | "gemini")
    ) {
        return Err(FastApiError::detail(
            StatusCode::NOT_IMPLEMENTED,
            "Prompt iteration requires an OpenAI-compatible wizard model",
        ));
    }
    let text = completion::generate(http, &config, &body.message()).await?;
    Ok(body.improved(&text))
}

#[cfg(test)]
mod tests;
