//! Application-owned durable task submission and distributed-lock access.

use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};

use anyhow::{Context, Result, bail};
use brz_schedule::{Job, JobProvider, LockProvider, SubmitResult};
use chrono::{DateTime, Utc};
use serde::Serialize;

use super::config::BackgroundJobsConfig;

pub(super) struct Providers {
    pub jobs: Arc<dyn JobProvider>,
    pub dedicated: BTreeMap<String, Arc<dyn JobProvider>>,
    pub locks: Arc<dyn LockProvider>,
    pub policies: BTreeMap<String, u32>,
}

impl Providers {
    fn jobs_for(&self, name: &str) -> &dyn JobProvider {
        self.dedicated.get(name).unwrap_or(&self.jobs).as_ref()
    }
}

#[derive(Clone)]
pub struct BackgroundJobsClient {
    pub(super) config: Arc<BackgroundJobsConfig>,
    pub(super) providers: Arc<OnceLock<Providers>>,
}

impl BackgroundJobsClient {
    pub fn from_env() -> Result<Self> {
        Ok(Self::new(BackgroundJobsConfig::from_env()?))
    }

    pub fn new(config: BackgroundJobsConfig) -> Self {
        Self {
            config: Arc::new(config),
            providers: Arc::new(OnceLock::new()),
        }
    }

    /// Attach the caller-owned durable providers exactly once.
    pub fn bind_providers(
        &self,
        jobs: Arc<dyn JobProvider>,
        locks: Arc<dyn LockProvider>,
        policies: BTreeMap<String, u32>,
    ) -> Result<()> {
        self.bind_dedicated_providers(jobs, locks, policies, BTreeMap::new())
    }

    pub(super) fn bind_dedicated_providers(
        &self,
        jobs: Arc<dyn JobProvider>,
        locks: Arc<dyn LockProvider>,
        policies: BTreeMap<String, u32>,
        dedicated: BTreeMap<String, Arc<dyn JobProvider>>,
    ) -> Result<()> {
        self.providers
            .set(Providers {
                jobs,
                dedicated,
                locks,
                policies,
            })
            .map_err(|_| anyhow::anyhow!("background-job providers were initialized twice"))
    }

    /// Only submit jobs registered by this server.
    pub fn is_enabled(&self, name: &str) -> bool {
        self.providers
            .get()
            .is_some_and(|p| p.policies.contains_key(name))
    }

    pub fn configuration(&self) -> &BackgroundJobsConfig {
        &self.config
    }

    pub fn locks(&self) -> Result<Arc<dyn LockProvider>> {
        Ok(self
            .providers
            .get()
            .context("background job providers have not started")?
            .locks
            .clone())
    }

    pub async fn submit<T: Serialize>(
        &self,
        name: &str,
        payload: T,
        run_at: Option<DateTime<Utc>>,
        deduplication_key: Option<String>,
    ) -> Result<SubmitResult> {
        self.submit_with_deadline(name, payload, run_at, deduplication_key, None)
            .await
    }

    pub async fn snapshot(
        &self,
        name: &str,
        deduplication_key: &str,
    ) -> Result<Option<brz_schedule::JobRecord>> {
        if !self.is_enabled(name) {
            bail!("background job is not registered in this runtime: {name}");
        }
        let providers = self
            .providers
            .get()
            .context("background job providers have not started")?;
        Ok(providers
            .jobs_for(name)
            .get(&format!("{name}:{deduplication_key}"))
            .await?)
    }

    pub async fn submit_with_deadline<T: Serialize>(
        &self,
        name: &str,
        payload: T,
        run_at: Option<DateTime<Utc>>,
        deduplication_key: Option<String>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<SubmitResult> {
        if !self.is_enabled(name) {
            bail!("background job is not registered in this runtime: {name}");
        }
        let providers = self
            .providers
            .get()
            .context("background job providers have not started")?;
        let key = match deduplication_key {
            Some(key) => key,
            None => random_id()?,
        };
        let mut job = Job::new(format!("{name}:{key}"), name, payload)?;
        job.expires_at_ms = expires_at.map(|at| at.timestamp_millis());
        job.max_failures = *providers
            .policies
            .get(name)
            .context("registered background job has no failure policy")?;
        if let Some(at) = run_at {
            job.run_at_ms = at.timestamp_millis();
        }
        Ok(providers.jobs_for(name).submit(job).await?)
    }
}

pub fn random_id() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| anyhow::anyhow!("job identity generation failed: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
