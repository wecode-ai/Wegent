// SPDX-License-Identifier: Apache-2.0

use brz_mysql::MysqlService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;

fn required<'a>(body: &'a Value, key: &str) -> Result<&'a str, FastApiError> {
    let value = body[key].as_str().map(str::trim).filter(|s| !s.is_empty());
    value.ok_or_else(|| {
        let error = match body.get(key) {
            None => json!({"type":"missing",
                "loc":["body",key],
                "msg":"Field required",
                "input":body}),
            Some(Value::String(_)) => json!({"type":"string_too_short",
                "loc":["body",key],
                "msg":"String should have at least 1 character",
                "input":body[key],
                "ctx":{"min_length":1}}),
            Some(v) => json!({"type":"string_type",
                "loc":["body",key],
                "msg":"Input should be a valid string",
                "input":v}),
        };
        FastApiError::request_validation([error])
    })
}

#[brz_http_server::post("/api/users/quick-launch/prepare-preset")]
async fn prepare_quick_launch_preset(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(attachment_http)] attachment_http: &brz_http::Client,
    #[inject(external_playback)] external_playback: &Arc<dyn crate::ExternalPlaybackResolver>,
    #[inject(attachment_upload)] attachment_upload: &Arc<
        dyn crate::attachments::upload::AttachmentUploadBackend,
    >,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let function_id = required(&body, "function_id")?;
    let preset_id = required(&body, "preset_id")?;
    let ids = wegent_teams::preset_attachment_ids(mysql, function_id, preset_id).await?;
    let metadata = json!({"source":"quick_launch_preset",
                "quick_launch_function_id":function_id,
                "quick_launch_preset_id":preset_id});
    let mut attachments = Vec::with_capacity(ids.len());
    for source in ids {
        attachments.push(
            wegent_attachments::upload::copy_preset_attachment(
                crate::attachment_access::upload_services(mysql, attachment_upload),
                attachment_http,
                external_playback.as_ref(),
                source,
                user.id,
                &metadata,
            )
            .await?,
        );
    }
    Ok(json!({"function_id":function_id,
                "preset_id":preset_id,
                "attachments":attachments}))
}

#[test]
fn trims_required_ids_and_rejects_blank_values() {
    assert_eq!(required(&json!({"id":" x "}), "id").unwrap(), "x");
    assert!(required(&json!({"id":"  "}), "id").is_err());
}
