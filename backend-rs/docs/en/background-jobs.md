---
sidebar_position: 20
---

# Rust background jobs and cutover verification

`brz-schedule` supplies durable execution, periodic triggers, retries, continuations, leases and cooperative shutdown. Its core depends on provider contracts; the Redis implementation is a separate `brz-schedule-redis` package. Wegent owns job registration, business lock keys, SQL, authorization and external protocols. Existing MySQL business rows and Redis cursors remain in place; Celery's internal state machine is not migrated.

## Deployment and execution scope

| Setting | Default | Meaning |
| --- | --- | --- |
| `SCHEDULED_TASKS_ENABLED` | `true` | Schedule all registered periodic and startup jobs |
| `EMBEDDED_CELERY_ENABLED` | `true` | Run the native worker for all registered kinds |
| `WEGENT_RS_RUNTIME_OBSERVATIONS_ENABLED` | `false` | Register both connection event collection and delivery jobs on selected schedulers and workers in standalone or embedded gateways |
| `WEGENT_RS_JOBS_SHUTDOWN_GRACE_SECONDS` | `30` | Cooperative drain period after claims stop |

Rust enables every registered kind subject to business settings. Disable both switches to stop the runtime. Rust does not consume Celery queues.

Each process with scheduling enabled starts a scheduler only for shared or dedicated queues with registered schedules. Startup jobs are submitted directly. Workers claim delayed jobs when due. To count replicas, group startup logs from live processes by queue and role. The logged poll interval is a configured value. Check Redis metrics for the same period to measure actual rates.

Python keeps knowledge jobs, including scheduled Code Wiki updates and recovery. Rust handles ordinary subscriptions and both robot jobs.

The native `stand_in_comment_retention` job runs by default and removes bounded batches of comment events older than 30 days every minute. It preserves the original comments, stream sequence numbers, and expiry positions.

Durable timestamps use UTC. Cron has an explicit timezone: Python Beat uses UTC, project automation uses its resource timezone and DOM/DOW Or, and APScheduler-style Cron uses DOM/DOW And. The application registers startup behavior, initial delays, start deadlines and business locks.

## Business coverage

This table groups execution families. Exact kinds are defined by the public and internal registration functions. HTTP API ownership follows the registered method and path.

| Family | Entry points and verification |
| --- | --- |
| Subscriptions | Due scan, execution; verify Task/Workspace creation, history reuse, execution records, inbox and completion notifications |
| Project automation | Due scan, incoming event, pending event, event subscription and managed execution; verify event/run deduplication, revoked permissions, collaboration groups and runtime continuation |
| Robot queue | Five-second scans and start deadlines; verify reservations, revoked access cancellation, abandoned claims, stalled output, terminal and revision projections. After a sweep claims a cancellation, schedule retries by request age every 15 seconds for the first minute, every minute until five minutes, every five minutes until one hour, then hourly. Keep cancellation intent and capacity reserved until terminal confirmation. |
| Video and async cards | Provider creation, durable polling, cancellation, upload, Socket.IO and two startup recovery passes; waiting does not consume the failure budget |
| Plugin mirrors | Six-hour sync of explicitly enabled upstreams; verify HTTPS/ZIP safety, immutable versions, review, latest version and administrator delisting |
| Public maintenance | `repository_update`, `executor_cleanup`, `device_heartbeat_monitor`, `device_registration_retention`; verify cache refresh, archive before deletion, existing Redis cursors and disconnected devices |
| Internal maintenance | Hourly unread, daily summary email, grading, orphan pods, cloud devices/IP sync and OpenClaw tokens; verify original flags, alert deduplication, archive, timeout and internal protocols |

The Python source has no reachable server consumer for managed Team queue entries. This migration preserves that boundary. Managed execution of an existing Task continues through its original task entry point.

## Troubleshooting unclaimed executions

Check the startup event `Runtime queue refresh configuration`. Devices pull work from Redis ready queues. Cross-process enqueue and redispatch require a scheduler and worker running `robot_queue.refresh_ready` or the refresh performed by `app.tasks.robot_queue_tasks.scan_robot_queue`. For explicit job lists, check the instances responsible for refresh.

Correlate `Runtime dispatch ready` and `Queued Runtime execution claimed` by `execution_id`. The first event records a change of target after insertion into the ready queue. Enable DEBUG for the `robot::wake` and `socketio::device_pull` modules to see reasons for repeated dispatch blocks and skipped pulls. Empty pulls can only be correlated by device.

## Data and failure contracts

Business tables, Task/Subtask JSON, document generations, existing cursors, cancellation markers and complete business lock keys remain compatible. Native Rust job storage uses the separate `wegent:rs:schedule:v1` namespace. Python tasks continue to use their existing Celery queues. Rust workers neither consume those queues nor parse Celery messages, and Celery workers do not consume the native Rust job store.

Delivery is at least once. Provider owner tokens protect acknowledgement and renewal; the independent `LockProvider` compares tokens before renewal and release. Locks cannot retract external effects already accepted by another system. SQL claims, generation guards, event identity and business status checks therefore remain necessary. Redis errors propagate to runtime supervision without switching to memory storage.

Normal polling persists a `ContinueAt` timestamp and payload. Failed attempts have a separate retry budget. Start deadlines restrict queued execution; application settings govern execution timeouts. Resident maintenance can omit an overall timeout while retaining HTTP limits, business lease renewal and shutdown cancellation. Shutdown stops production and claims, drains cooperative handlers, then leaves unfinished claims unacknowledged for lease recovery.

## Manual verification and scheduler selection

1. Stop overlapping Python schedules and start the Rust worker.
2. Start Rust scheduling and verify submission, execution and retries.
3. For shutdown, stop scheduling and drain the queue before stopping workers.

## Verification

The library runs shared provider contracts, memory and real Redis checks, runtime concurrency/shutdown tests and Cron tests. Wegent business tests run with `cargo test --lib background_jobs`. CI explicitly executes isolated MySQL transaction tests for concurrent claims, generations, rollback, snapshots and project run projections.

These checks validate scheduling and persistence contracts. SMTP, IM, video providers, Kubernetes and internal device services still require manual verification with test accounts.

## DingTalk Stream

The Rust gateway starts DingTalk Stream in hybrid deployments. Set `WEGENT_DINGTALK_STREAM_ENABLED=false` and restart the gateway to disable it. An unset value or `true` enables it. Python retains the provider implementation but never starts it, even on an admin restart or when Rust is disabled. This setting is independent of scheduled jobs, notifications and channel AI cards.

Check Redis and MySQL connectivity before startup. The gateway starts enabled DingTalk channels and checks configuration every 30 seconds. A disabled channel should stop reconnecting. Send a private command and check for a single reply. Disable the switch and restart to verify that neither process consumes messages. Python still manages the other IM channels.
