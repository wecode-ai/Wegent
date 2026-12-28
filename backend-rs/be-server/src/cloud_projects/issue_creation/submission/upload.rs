// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_project_coordination::{
    ExternalIssueReads,
    loop_item_attachments::{self as attachments, AttachmentUpload, StagedAttachment},
};

pub(super) fn lost() -> FastApiError {
    FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, "Upload claim expired")
}

async fn renew(state: &Feedback<'_>, receipt: &Receipt) -> Result<(), FastApiError> {
    // A request can reach GitLab in the same second it acquired the claim.
    // Always advance the deadline, so a zero-row update means a lost claim.
    let updated = state
        .automation
        .queue
        .mysql
        .execute(
            format!(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.upload_until',
            GREATEST(UNIX_TIMESTAMP()+?, (metadata->>'$.upload_until')+1))
         WHERE id=? AND resource_type='feedback_receipt' AND version=?
            AND status='uploading' AND {LIVE}"
            ),
            (receipt::LEASE_SECONDS, receipt.id.as_str(), receipt.version),
        )
        .await
        .map_err(HttpError::internal)?;
    if updated.rows_affected != 1 {
        return Err(lost());
    }
    Ok(())
}

async fn stage(
    state: &Feedback<'_>,
    http: &RequestHttp<'_>,
    dest: &Destination,
    form: &Form,
    receipt: &Receipt,
    file: &Upload,
) -> Result<Option<StagedAttachment>, FastApiError> {
    let max = bundle_limit();
    let name = format!("wework-feedback-{}.zip", form.report_id);
    if file.bytes.len() > max {
        return Err(FastApiError::detail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Feedback bundle is too large",
        ));
    }
    if dest.provider == "gitlab" {
        let reads = ExternalIssueReads {
            mysql: &state.automation.queue.mysql,
            attachment_http: http,
            jwt_key: &state.automation.queue.auth.jwt_key,
        };
        Box::pin(attachments::upload_feedback(
            &reads,
            &dest.id,
            &receipt.item,
            dest.actor.id,
            &name,
            file,
            max,
            async || renew(state, receipt).await,
        ))
        .await?;
        state
            .automation
            .issue_page_cache
            .invalidate_project(&dest.id);
        return Ok(None);
    }
    let upload = AttachmentUpload {
        item_id: &receipt.item,
        user_id: dest.actor.id,
        project: dest.public_id.as_deref(),
        name: &name,
        mime: "application/zip",
        bytes: &file.bytes,
        max_bytes: max,
    };
    attachments::stage_attachment(http, upload).await.map(Some)
}

async fn finish(
    state: &Feedback<'_>,
    dest: &Destination,
    receipt: &Receipt,
    staged: Option<&StagedAttachment>,
    status: &str,
) -> Result<Option<String>, FastApiError> {
    transaction_outcome::run(
        &state.automation.queue.mysql,
        async |tx| {
            let mut current = receipt.lock_claim(tx, dest).await?;
            let event = if status == "attached" {
                if let Some(file) = staged {
                    file.insert(tx).await.map_err(HttpError::internal)?;
                }
                current.release(tx, dest).await?
            } else {
                None
            };
            current.status = status.to_owned();
            current.metadata.0.upload_until = None;
            current.save(tx, dest).await?;
            Ok(Completion::Commit(event))
        },
        FastApiError::internal,
    )
    .await
}

pub(super) async fn complete(
    state: &Feedback<'_>,
    http: &RequestHttp<'_>,
    dest: &Destination,
    form: &Form,
    receipt: &mut Receipt,
    file: &Upload,
) -> Result<(), FastApiError> {
    let stage = stage(state, http, dest, form, receipt, file).await;
    let status = match &stage {
        Ok(_) => "attached",
        Err(error) if error.status() == StatusCode::PAYLOAD_TOO_LARGE => "too_large",
        Err(_) => "failed",
    };
    let result = finish(
        state,
        dest,
        receipt,
        stage.as_ref().ok().and_then(Option::as_ref),
        status,
    )
    .await;
    match result {
        Ok(Some(id)) => {
            delivery::submit_event(state.events, id);
        }
        Ok(None) => {}
        Err(error) => {
            if let Ok(Some(file)) = stage {
                file.discard_unreferenced(&state.automation.queue.mysql, http)
                    .await;
            }
            return Err(error);
        }
    }
    receipt.status = status.to_owned();
    if let Err(error) = stage {
        if form.receipt_token.is_none() {
            return Err(error);
        }
        tracing::warn!(issue=%receipt.item,reason=status,"Feedback attachment unavailable");
    }
    Ok(())
}
