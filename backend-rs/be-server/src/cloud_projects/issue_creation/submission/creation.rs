// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_project_coordination::{
    board_snapshot::external_provider as provider, loop_item_pages::PageIssue,
};

type Outcome = (Destination, Receipt, Option<Created>, Option<String>);

enum Plan {
    Preview(Value),
    Complete(Box<Outcome>),
    Publish(Box<Publication>),
}

enum Published {
    Current(PageIssue),
    Historical(PageIssue),
}

struct Publication {
    dest: Destination,
    receipt: Receipt,
    draft: external::Draft,
    input: Input,
    recover: bool,
}

pub(super) async fn process(
    state: &Feedback<'_>,
    http: &RequestHttp<'_>,
    project: i64,
    reporter: Option<Arc<UserRow>>,
    form: &Form,
    preview: bool,
    file: Option<&Upload>,
) -> Result<Value, FastApiError> {
    let bundle = file.is_some();
    let plan = transaction_outcome::run_with_options(
        &state.automation.queue.mysql,
        store::automation_write_options(),
        async |tx| {
            let dest =
                Destination::resolve(tx, project, reporter, form, state.public_feedback_channel)
                    .await?;
            // A desktop client which lost a response only queries its receipt.
            // A normal preview is read-only. Only a proven, abandoned external
            // creation can resume here, and recovery never sends another POST.
            let mut receipt = if preview {
                match dest.lookup(tx, form).await? {
                    Some(found) if found.status == "creating" => {
                        found.lock_claim(tx, &dest).await?
                    }
                    found => {
                        return Ok(Completion::Rollback(Plan::Preview(
                            dest.preview(found.as_ref()),
                        )));
                    }
                }
            } else {
                Receipt::reserve(tx, &dest, form).await?
            };
            let recover = receipt.status == "creating";
            let (created, event) = if !recover && receipt.status != "reserved" {
                receipt.replay(tx, &dest, bundle).await?;
                (None, None)
            } else if dest.provider == "local" {
                native(state, tx, &dest, &mut receipt, form, bundle).await?
            } else {
                let plan =
                    Publication::prepare(state, tx, dest, receipt, form, preview, bundle).await?;
                return Ok(Completion::Commit(Plan::Publish(Box::new(plan))));
            };
            Ok(Completion::Commit(Plan::Complete(Box::new((
                dest, receipt, created, event,
            )))))
        },
        FastApiError::internal,
    )
    .await?;
    let (dest, mut receipt, created, event) = match plan {
        Plan::Preview(body) => return Ok(body),
        Plan::Complete(done) => *done,
        Plan::Publish(plan) => Box::pin(plan.commit(state, http, form, preview)).await?,
    };
    let duplicate = created.is_none();
    deliver(state, created, event).await;
    if preview {
        return Ok(dest.preview(Some(&receipt)));
    }
    if let Some(file) = file
        && receipt.status == "uploading"
    {
        upload::complete(state, http, &dest, form, &mut receipt, file).await?;
    }
    let mut result = json!({"report_id":form.report_id,"project_id":dest.id,"item_id":receipt.item,"duplicate":duplicate});
    if let Some(error) = receipt.error() {
        result["attachment_error"] = json!(error);
    }
    Ok(result)
}

async fn native(
    state: &Feedback<'_>,
    tx: &mut Tx,
    dest: &Destination,
    receipt: &mut Receipt,
    form: &Form,
    bundle: bool,
) -> Result<(Option<Created>, Option<String>), FastApiError> {
    let mut input = form.input(dest.report_only)?;
    input.require_native_project = true;
    let (saved, rule) = Box::pin(write_issue(
        state.automation.queue.resource_lookup(),
        &state.automation.queue.erp,
        tx,
        dest.project,
        dest.actor.clone(),
        &input,
        dest.security,
        None,
    ))
    .await
    .map_err(HttpError::internal)??;
    let created = Created::Local(saved);
    receipt.metadata.0.rule = rule;
    let event = receipt.record(tx, dest, &created, bundle, false).await?;
    Ok((Some(created), event))
}

impl Publication {
    async fn prepare(
        state: &Feedback<'_>,
        tx: &mut Tx,
        dest: Destination,
        mut receipt: Receipt,
        form: &Form,
        preview: bool,
        bundle: bool,
    ) -> Result<Self, FastApiError> {
        let recover = receipt.status == "creating";
        if recover && !preview && receipt.metadata.0.with_bundle != Some(bundle) {
            return Err(conflict("Feedback attachment choice changed"));
        }
        let input = if recover {
            // Receipt lookups contain no title or free-form content.
            // The provider supplies both when its Issue is found.
            Form {
                title: form.report_id.clone(),
                report_id: form.report_id.clone(),
                ..Default::default()
            }
            .input(false)?
        } else {
            form.input(false)?
        };
        let draft = external::prepare(
            state.automation.queue.resource_lookup(),
            tx,
            dest.project,
            &dest.actor,
            &input,
        )
        .await?;
        if draft.project.task_provider() != dest.provider {
            return Err(conflict("The feedback destination changed"));
        }
        if !recover {
            receipt.metadata.0.rule = draft.select(tx, dest.project, &input).await?;
            receipt.metadata.0.with_bundle = Some(bundle);
        }
        // Clients predating receipt tokens may already have an Issue. Keep
        // their lookup retryable until we actually intend to send the POST.
        receipt.claim(if !recover && form.receipt_token.is_none() {
            "reserved"
        } else {
            "creating"
        });
        receipt.save(tx, &dest).await?;
        Ok(Self {
            dest,
            receipt,
            draft,
            input,
            recover,
        })
    }

    async fn commit(
        mut self,
        state: &Feedback<'_>,
        http: &RequestHttp<'_>,
        form: &Form,
        preview: bool,
    ) -> Result<Outcome, FastApiError> {
        // No SQL connection or row lock spans the non-idempotent provider POST.
        let result = self.publish(state, http, form).await;
        let Self {
            dest,
            receipt,
            draft,
            mut input,
            recover,
        } = self;
        transaction_outcome::run_with_options(
            &state.automation.queue.mysql,
            store::automation_write_options(),
            async |tx| {
                let mut current = receipt.lock_claim(tx, &dest).await?;
                let issue = match result {
                    Ok(Some(Published::Current(issue))) => issue,
                    Ok(Some(Published::Historical(issue))) => {
                        // An older client may predate indexed receipts. Import
                        // its existing Issue without replaying creation effects.
                        let key = draft
                            .project
                            .project_key
                            .as_deref()
                            .ok_or_else(unavailable)?;
                        current.item = format!("{key}-{}", issue.number());
                        current.status = match (current.metadata.0.with_bundle, &*dest.provider) {
                            (Some(true), "github") => "unsupported",
                            (Some(true), _) => "pending",
                            _ => "submitted",
                        }
                        .into();
                        current.metadata.0 = receipt::Metadata::default();
                        if current.status == "pending" {
                            current.claim("uploading");
                        }
                        current.save(tx, &dest).await?;
                        return Ok(Completion::Commit(Ok((dest, current, None, None))));
                    }
                    missing => {
                        current.metadata.0.upload_until = None;
                        current.save(tx, &dest).await?;
                        if preview && missing.is_ok() {
                            return Ok(Completion::Commit(Ok((dest, current, None, None))));
                        }
                        return Ok(Completion::Commit(Err(missing
                            .err()
                            .unwrap_or_else(unavailable))));
                    }
                };
                if recover {
                    input.title = issue.title().ok_or_else(unavailable)?.to_owned();
                    input.description = issue.raw_body(&dest.provider).to_owned();
                }
                let created = draft
                    .record(
                        state.automation.queue.resource_lookup(),
                        &state.automation.queue.erp,
                        tx,
                        dest.actor.clone(),
                        &input,
                        issue,
                    )
                    .await?;
                let bundle = current
                    .metadata
                    .0
                    .with_bundle
                    .ok_or_else(FastApiError::internal)?;
                let event = current.record(tx, &dest, &created, bundle, preview).await?;
                Ok(Completion::Commit(Ok((
                    dest,
                    current,
                    Some(created),
                    event,
                ))))
            },
            FastApiError::internal,
        )
        .await?
    }

    async fn publish(
        &mut self,
        state: &Feedback<'_>,
        http: &RequestHttp<'_>,
        form: &Form,
    ) -> Result<Option<Published>, FastApiError> {
        if self.recover {
            return Ok(self
                .find_report(state, http, &form.report_id)
                .await?
                .map(Published::Current));
        }
        if self.receipt.status == "reserved" {
            if let Some(issue) = self.find_report(state, http, &form.report_id).await? {
                return Ok(Some(Published::Historical(issue)));
            }
            self.receipt = transaction_outcome::run(
                &state.automation.queue.mysql,
                async |tx| {
                    let mut current = self.receipt.lock_claim(tx, &self.dest).await?;
                    current.claim("creating");
                    current.save(tx, &self.dest).await?;
                    Ok(Completion::Commit(current))
                },
                FastApiError::internal,
            )
            .await?;
        }
        self.draft
            .publish(
                &state.automation.queue.auth,
                &state.automation.issue_page_cache,
                http,
                &self.input,
            )
            .await
            .map(|issue| Some(Published::Current(issue)))
    }

    async fn find_report(
        &self,
        state: &Feedback<'_>,
        http: &RequestHttp<'_>,
        report: &str,
    ) -> Result<Option<PageIssue>, FastApiError> {
        let config_error = |msg: String| conflict(&msg);
        let (config, token) = provider::resolve_provider_config(
            &state.automation.queue.auth.jwt_key,
            &self.draft.project,
        )
        .map_err(config_error)?;
        let repo = provider::provider_repository(&config).map_err(config_error)?;
        let provider = &self.dest.provider;
        let base = provider::api_base(provider, &config);
        let repo = provider::url_encode_path(&repo);
        let url = if provider == "gitlab" {
            format!(
                "{base}/projects/{repo}/issues?scope=all&state=all&in=description&search={report}&per_page=10"
            )
        } else {
            format!(
                "{base}/search/issues?q=repo%3A{repo}+is%3Aissue+in%3Abody+%22{report}%22&per_page=10"
            )
        };
        let mut response = provider::request_json(http, &token, provider, &url)
            .await
            .map_err(provider::RequestError::into_fastapi)?;
        if provider == "github" {
            if response["incomplete_results"] == true {
                return Err(unavailable());
            }
            response = response["items"].take();
        }
        let issues: Vec<PageIssue> = serde_json::from_value(response).map_err(|_| unavailable())?;
        let marker = format!("Feedback report: {report}");
        let creator = format!("wegent:creator:{}:", self.dest.actor.id);
        // A truncated page cannot establish uniqueness. Only the final
        // generated marker identifies the report, never quoted user text.
        if issues.len() >= 10 {
            return Err(conflict("Feedback receipt unavailable"));
        }
        let mut hits = issues.into_iter().filter(|issue| {
            issue.number() > 0
                && issue
                    .raw_body(provider)
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|line| line.starts_with("Feedback report: "))
                    == Some(marker.as_str())
                && issue.labels().iter().any(|l| l.starts_with(&creator))
        });
        let found = hits.next();
        if hits.next().is_some() {
            return Err(conflict("Feedback receipt unavailable"));
        }
        Ok(found)
    }
}
