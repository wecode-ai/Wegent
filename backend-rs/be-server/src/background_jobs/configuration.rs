//! Native jobs enabled independently of migrated Python job families.
use super::{BackgroundJobsClient, config::BackgroundJobsConfig};

pub(crate) fn client_from_env() -> anyhow::Result<BackgroundJobsClient> {
    Ok(BackgroundJobsClient::new(BackgroundJobsConfig::from_env()?))
}
