//! Native jobs enabled independently of migrated Python job families.
use super::{BackgroundJobsClient, config::BackgroundJobsConfig};

pub(crate) fn client_from_env() -> anyhow::Result<BackgroundJobsClient> {
    let configuration = BackgroundJobsConfig::from_env()?;
    let explicit_allowlist =
        wegent_backend_config::env_or_dotenv("WEGENT_RS_JOB_ALLOWLIST").is_some();
    Ok(BackgroundJobsClient::new(application_defaults(
        configuration,
        explicit_allowlist,
        wegent_knowledge_jobs::web_auto_update_enabled(),
    )))
}

fn application_defaults(
    mut configuration: BackgroundJobsConfig,
    explicit_allowlist: bool,
    web_auto_update: bool,
) -> BackgroundJobsConfig {
    if !explicit_allowlist {
        configuration
            .job_allowlist
            .insert(super::device::RETENTION_JOB.to_owned());
        if web_auto_update {
            configuration.job_allowlist.extend([
                wegent_knowledge_jobs::WEB_SCAN.to_owned(),
                wegent_knowledge_jobs::STALE_SCAN.to_owned(),
                wegent_knowledge_jobs::ORPHAN_CLEANUP.to_owned(),
            ]);
        }
        configuration.job_allowlist.extend([
            super::maintenance::COMMENT_RETENTION.to_owned(),
            super::cleanup::COMPLETION_CLEANUP.to_owned(),
            super::robot::REFRESH_READY.to_owned(),
            super::robot::managed_jobs::SCAN.to_owned(),
            super::robot::managed_jobs::EXECUTE.to_owned(),
            crate::external_agents::DELIVERY_JOB.to_owned(),
        ]);
    }
    configuration
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeSet, time::Duration};
    fn configuration() -> BackgroundJobsConfig {
        BackgroundJobsConfig {
            scheduler_enabled: true,
            worker_enabled: true,
            job_allowlist: BTreeSet::new(),
            shutdown_grace: Duration::from_secs(30),
        }
    }
    #[test]
    fn enables_web_refresh_and_its_maintenance_jobs() {
        let jobs = application_defaults(configuration(), false, true).job_allowlist;
        assert!(jobs.contains(wegent_knowledge_jobs::WEB_SCAN));
        assert!(jobs.contains(wegent_knowledge_jobs::STALE_SCAN));
        assert!(jobs.contains(wegent_knowledge_jobs::ORPHAN_CLEANUP));
    }

    #[test]
    fn enables_native_jobs_by_default_and_preserves_explicit_deployment_controls() {
        assert_eq!(
            application_defaults(configuration(), false, false).job_allowlist,
            [
                super::super::cleanup::COMPLETION_CLEANUP.to_owned(),
                super::super::device::RETENTION_JOB.to_owned(),
                super::super::maintenance::COMMENT_RETENTION.to_owned(),
                super::super::robot::REFRESH_READY.to_owned(),
                super::super::robot::managed_jobs::SCAN.to_owned(),
                super::super::robot::managed_jobs::EXECUTE.to_owned(),
                crate::external_agents::DELIVERY_JOB.to_owned(),
            ]
            .into()
        );
        assert!(
            application_defaults(configuration(), true, true)
                .job_allowlist
                .is_empty()
        );
        let mut explicit = configuration();
        explicit
            .job_allowlist
            .insert("device_heartbeat_monitor".to_owned());
        assert_eq!(
            application_defaults(explicit.clone(), true, true).job_allowlist,
            explicit.job_allowlist
        );
        explicit.scheduler_enabled = false;
        explicit.worker_enabled = false;
        assert!(!application_defaults(explicit, false, false).enabled());
    }
}
