//! One supervised scheduler/worker lifecycle for public and private handlers.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use brz_schedule::{JobProvider, Schedule, Scheduler, SchedulerOptions, Worker, WorkerOptions};
use brz_schedule_redis::{RedisConfig, RedisProvider};
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
};

use super::{BackgroundJobRegistry, BackgroundJobsClient};

const NAMESPACE: &str = "wegent:rs:schedule:v1";

pub struct BackgroundJobsRuntime {
    stop: watch::Sender<bool>,
    tasks: Vec<JoinHandle<Result<()>>>,
    failure: mpsc::UnboundedReceiver<String>,
}

impl BackgroundJobsRuntime {
    pub async fn start(
        registry: BackgroundJobRegistry,
        client: &BackgroundJobsClient,
    ) -> Result<Self> {
        let config = &client.config;
        let (handlers, schedules, policies, startup, dedicated) = registry.build()?;
        let (stop, _) = watch::channel(false);
        let (failure_tx, failure) = mpsc::unbounded_channel();
        let mut runtime = Self {
            stop,
            tasks: Vec::new(),
            failure,
        };
        if policies.is_empty() || !config.enabled() {
            return Ok(runtime);
        }
        let redis = wegent_backend_config::RedisConfig::from_env()?;
        let provider_config = RedisConfig {
            endpoint: redis.endpoint(),
            password: redis.password,
            namespace: NAMESPACE.to_owned(),
            ..Default::default()
        };
        let shared = Arc::new(
            RedisProvider::connect(provider_config.clone())
                .await
                .context("failed to connect durable background-job provider")?,
        );
        let locks = Arc::new(shared.locks(brz_schedule_redis::LockKeyPolicy::Raw));
        let jobs: Arc<dyn JobProvider> = shared;
        let mut dedicated_providers: BTreeMap<String, Arc<dyn JobProvider>> = BTreeMap::new();
        for group in &dedicated {
            let provider = RedisProvider::connect(RedisConfig {
                namespace: format!("{NAMESPACE}:{}", group.name),
                ..provider_config.clone()
            })
            .await
            .with_context(|| format!("failed to connect dedicated queue for {}", group.name))?;
            dedicated_providers.insert(group.name.clone(), Arc::new(provider));
        }
        let kinds: BTreeSet<_> = policies.keys().cloned().collect();
        let shared_kinds: BTreeSet<_> = kinds
            .iter()
            .filter(|name| !dedicated_providers.contains_key(*name))
            .cloned()
            .collect();
        client.bind_dedicated_providers(
            jobs.clone(),
            locks,
            policies,
            dedicated_providers.clone(),
        )?;
        if config.scheduler_enabled {
            for (name, delay) in startup {
                let at = chrono::Utc::now() + chrono::Duration::from_std(delay)?;
                client
                    .submit(&name, serde_json::Value::Null, Some(at), None)
                    .await?;
            }
            for (queue, schedules) in scheduler_groups(schedules, &shared_kinds) {
                let (provider, allowed_kinds) = match &queue {
                    Some(name) => (
                        dedicated_providers
                            .get(name)
                            .context("dedicated background-job provider was not initialized")?
                            .clone(),
                        BTreeSet::from([name.clone()]),
                    ),
                    None => (jobs.clone(), shared_kinds.clone()),
                };
                let options = SchedulerOptions {
                    allowed_kinds: Some(allowed_kinds),
                    ..Default::default()
                };
                let poll_interval_ms = options.poll_interval.as_millis();
                let scheduler = Scheduler::new(provider, options)?;
                for schedule in schedules {
                    scheduler.register(schedule).await?;
                }
                let receiver = runtime.stop.subscribe();
                runtime.tasks.push(spawn(failure_tx.clone(), async move {
                    run_provider_task(
                        || scheduler.run_until(stopped(receiver.clone())),
                        receiver.clone(),
                    )
                    .await
                }));
                tracing::info!(
                    queue = queue.as_deref().unwrap_or("shared"),
                    role = "scheduler",
                    poll_interval_ms,
                    "background job runner started"
                );
            }
        }
        if config.worker_enabled {
            let mut workers = Vec::new();
            if !shared_kinds.is_empty() {
                workers.push((None, handlers, WorkerOptions::default().concurrency, jobs));
            }
            for group in dedicated {
                let provider = dedicated_providers
                    .remove(&group.name)
                    .context("dedicated background-job provider was not initialized")?;
                workers.push((
                    Some(group.name),
                    group.handlers,
                    group.concurrency,
                    provider,
                ));
            }
            for (queue, handlers, concurrency, provider) in workers {
                let suffix = queue
                    .as_ref()
                    .map_or_else(String::new, |name| format!("-{name}"));
                let options = WorkerOptions {
                    name: format!("wegent-rs-{}{suffix}", std::process::id()),
                    concurrency,
                    shutdown_grace: config.shutdown_grace,
                    ..Default::default()
                };
                let poll_interval_ms = options.poll_interval.as_millis();
                let worker = Worker::new(provider, handlers, options)?;
                let receiver = runtime.stop.subscribe();
                runtime.tasks.push(spawn(failure_tx.clone(), async move {
                    run_provider_task(
                        || worker.run_until(stopped(receiver.clone())),
                        receiver.clone(),
                    )
                    .await
                }));
                tracing::info!(
                    queue = queue.as_deref().unwrap_or("shared"),
                    role = "worker",
                    poll_interval_ms,
                    concurrency,
                    "background job runner started"
                );
            }
        }
        tracing::info!(scheduler=config.scheduler_enabled, worker=config.worker_enabled,
            jobs=?kinds, "Rust background job runtime started");
        Ok(runtime)
    }

    pub fn stop_sender(&self) -> watch::Sender<bool> {
        self.stop.clone()
    }

    pub async fn failed(&mut self) -> anyhow::Error {
        match self.failure.recv().await {
            Some(error) => anyhow::anyhow!("background job runtime stopped: {error}"),
            None => std::future::pending().await,
        }
    }

    pub async fn shutdown(mut self, grace: Duration) -> Result<()> {
        let _ = self.stop.send(true);
        let deadline = tokio::time::Instant::now() + grace + Duration::from_secs(1);
        let mut error = None;
        for mut task in self.tasks.drain(..) {
            match tokio::time::timeout_at(deadline, &mut task).await {
                Ok(Ok(Ok(()))) => {}
                Ok(Ok(Err(failure))) => {
                    error.get_or_insert(failure);
                }
                Ok(Err(failure)) => {
                    error.get_or_insert(failure.into());
                }
                Err(_) => {
                    task.abort();
                    let _ = task.await;
                    error.get_or_insert_with(|| {
                        anyhow::anyhow!("background job shutdown timed out")
                    });
                }
            }
        }
        match error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

// Only registered schedules need a scheduler. Workers claim delayed submissions directly.
fn scheduler_groups(
    schedules: Vec<Schedule>,
    shared_kinds: &BTreeSet<String>,
) -> BTreeMap<Option<String>, Vec<Schedule>> {
    let mut groups = BTreeMap::new();
    for schedule in schedules {
        let queue = (!shared_kinds.contains(&schedule.job.kind)).then(|| schedule.job.kind.clone());
        groups.entry(queue).or_insert_with(Vec::new).push(schedule);
    }
    groups
}

impl Drop for BackgroundJobsRuntime {
    fn drop(&mut self) {
        let _ = self.stop.send(true);
    }
}

pub(crate) async fn stopped(mut receiver: watch::Receiver<bool>) {
    let _ = receiver.wait_for(|stopped| *stopped).await;
}

fn spawn<F>(failure: mpsc::UnboundedSender<String>, future: F) -> JoinHandle<Result<()>>
where
    F: std::future::Future<Output = Result<()>> + Send + 'static,
{
    tokio::spawn(async move {
        let result = future.await;
        if let Err(error) = &result {
            let _ = failure.send(format!("{error:#}"));
        }
        result
    })
}

async fn run_provider_task<F, Fut>(mut run: F, stop: watch::Receiver<bool>) -> Result<()>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = brz_schedule::Result<()>>,
{
    loop {
        if *stop.borrow() {
            return Ok(());
        }
        match run().await {
            Err(brz_schedule::Error::Provider(error)) => {
                tracing::warn!(%error, "background job provider unavailable; runner will resume");
                tokio::select! {
                    () = stopped(stop.clone()) => return Ok(()),
                    () = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
            result => return result.map_err(Into::into),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::BackgroundJobsConfig;

    fn disabled() -> BackgroundJobsConfig {
        BackgroundJobsConfig {
            scheduler_enabled: false,
            worker_enabled: false,
            shutdown_grace: Duration::from_secs(1),
        }
    }

    #[test]
    fn only_queues_with_registered_schedules_need_a_scheduler() {
        let mut registry = BackgroundJobRegistry::default();
        for name in ["shared", "timer", "on_demand"] {
            registry
                .register(name, |_, _| async { Ok(serde_json::Value::Null) })
                .unwrap();
        }
        registry.dedicated_worker("timer", 1).unwrap();
        registry.dedicated_worker("on_demand", 1).unwrap();
        registry
            .startup("on_demand", Duration::from_secs(1))
            .unwrap();
        registry
            .interval("timer", Duration::from_secs(5), false)
            .unwrap();
        registry
            .fixed_rate("shared", Duration::from_secs(5), true)
            .unwrap();
        let (_, schedules, _, _, _) = registry.build().unwrap();
        let shared = BTreeSet::from(["shared".to_owned()]);
        let groups = scheduler_groups(schedules, &shared);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[&None][0].job.kind, "shared");
        assert_eq!(groups[&Some("timer".to_owned())][0].job.kind, "timer");
        assert!(scheduler_groups(Vec::new(), &shared).is_empty());
    }

    #[tokio::test]
    async fn empty_registry_never_initializes_a_provider_or_spawns_tasks() {
        for enabled in [false, true] {
            let mut config = disabled();
            config.scheduler_enabled = enabled;
            config.worker_enabled = enabled;
            let client = BackgroundJobsClient::new(config);
            let runtime = BackgroundJobsRuntime::start(BackgroundJobRegistry::default(), &client)
                .await
                .unwrap();
            assert!(runtime.tasks.is_empty());
            assert!(client.providers.get().is_none());
            runtime.shutdown(Duration::from_secs(1)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn provider_outage_recovers_without_reporting_runtime_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (stop, receiver) = watch::channel(false);
        let attempts = Arc::new(AtomicUsize::new(0));
        let ready = Arc::new(tokio::sync::Notify::new());
        let observed = ready.clone();
        let count = attempts.clone();
        let (failure, mut failures) = mpsc::unbounded_channel();
        let task = spawn(failure, async move {
            run_provider_task(
                || {
                    let receiver = receiver.clone();
                    let count = count.clone();
                    let ready = ready.clone();
                    async move {
                        if count.fetch_add(1, Ordering::SeqCst) == 0 {
                            return Err(brz_schedule::Error::Provider(
                                "session request timed out".into(),
                            ));
                        }
                        ready.notify_one();
                        stopped(receiver).await;
                        Ok(())
                    }
                },
                receiver.clone(),
            )
            .await
        });
        let result = tokio::select! {
            _ = observed.notified() => Ok(()),
            error = failures.recv() => Err(error),
        };
        let _ = stop.send(true);
        let outcome = task.await.unwrap();
        assert!(
            result.is_ok(),
            "a provider outage terminated the runtime: {result:?}"
        );
        outcome.unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn configuration_failures_remain_fatal() {
        let (_stop, receiver) = watch::channel(false);
        let result = run_provider_task(
            || async { Err(brz_schedule::Error::Invalid("invalid registry".into())) },
            receiver,
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("invalid registry"));
    }
}
