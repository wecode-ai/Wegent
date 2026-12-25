---
sidebar_position: 31
---

# Delivering built-in plugins to cloud devices

The bundled marketplace declaration is the single source of default plugin names. Desktop uses bundled resources; cloud devices use platform-owned `wework-official` releases built from the same sources. Publication, account installation intent, and device installation receipts remain separate.

The open-source edition generates startup commands for self-managed Docker remote devices through Add Device. These run a long-lived Runtime with `DEVICE_TYPE=remote` and `EXECUTOR_MODE=local`, using the registration and periodic synchronization described here. Deployment providers supply managed cloud provisioning. Traditional per-task executors using `EXECUTOR_MODE=docker` do not use this device registration flow.

Public default plugins can be published and synchronized in the open-source edition. Internal-only plugins require the internal distribution to integrate its own marketplace declaration, build resources, and access controls. Setting `BUILTIN_CLOUD_PLUGINS_DIR` alone does not extend the compiled default plugin list. Keep internal resources and credentials out of public default packages. The official public catalog belongs to the current Backend instance; publication does not automatically upload to an external public marketplace.

## Publication and deployment

Backend and standalone images run `scripts/stage-cloud-builtin-plugins.mjs`. It reuses resource materialization to include documentation references, nested plugins, and shared settings in `init_data/bundled-plugins`. Packages contain public defaults, without user configuration, credentials, or desktop native binaries.

For local development, run `node scripts/stage-cloud-builtin-plugins.mjs`, which writes to `backend-rs/init_data/bundled-plugins` by default. `BUILTIN_CLOUD_PLUGINS_DIR` selects the backend's input directory for already staged resources; it does not change the staging script's default output. The build index records the source revision and each plugin's content fingerprint. After startup, a background pass checks the official catalog. Unchanged packages skip file loading and scanning. Changed packages are prepared and scanned on blocking workers, then published through the existing immutable release transaction. Individual failures retain published versions and do not block backend availability.

Change the plugin manifest version whenever package content changes. The publisher rejects different content under an existing version. Publication logs expose `prepared_count` and `skipped_count` for cold and warm verification. Image builds must supply the complete `WEWORK_SOURCE_SHA`; staging and official publication reject empty or malformed source revisions.

## Automatic installation and updates

After successful registration and on the existing roughly 10–12 minute reconciliation cycle, cloud or remote Runtimes call the ordinary `POST /api/plugins/installed/sync-device?reconcile=true` endpoint. After authentication and exact Device binding resolution, Backend reconciles builtin account intent and sends a plugin snapshot when full reconciliation is required. Already deployed Runtimes with this periodic sync automatically install and update builtins without recreating devices or making a separate builtin request. Backend reuses the resolved Device primary key and route identity, checking account ownership, kind, namespace and cloud device type through the existing Runtime authentication. Caller-supplied device types are not trusted. `POST /api/plugins/builtin/reconcile` remains available for explicit diagnostics and idempotence checks.

Only exact official built-ins qualify: platform ownership, official namespace, and a name from the default marketplace declaration. Missing historical account installations are created. Inactive or uninstalled records preserve the user's opt-out. Only active installations with `updatePolicy=auto` advance versions, preserving `enabled`, component state, and other settings. Manual update choices remain unchanged. Existing write leases and revision fences coordinate concurrent devices.

The server records `spec.sourcePayload.builtinCloud=true`. These installations are projected only to cloud/remote devices, including complete snapshots, deltas, registration preparation, local pull, and removal queues. Desktop bundled resources and cloud releases are associated by official identity to avoid duplicate loading and cards. User-created plugins with the same name remain independent.

When no device receipts exist and the requested device alias is unresolved, account installation queries retain the desired account inventory with an empty `status.devices`. This neither reports an actual device installation nor authorizes delivery. Resolved app/local targets still exclude cloud built-ins.

### Unchanged periodic requests

Explicit periodic requests (`trigger=periodic`) and verified legacy timer requests can reuse a successful full snapshot receipt. After authentication, device alias resolution and builtin policy checks, Backend compares the desired account revision, device binding, dispatch generation and plugin access state. A hit returns `unchanged: true` without allocating a generation or publishing a plugin RPC. Registration, manual sync and independent skill or MCP sync keep their existing behavior.

Only receipts for complete v2 snapshots qualify. The policy query reads up to 33 installation records. Accounts with more than 32 installations, dynamic grants or unverifiable installation state use full reconciliation.

Older Runtimes may omit health hints. New Runtimes read the applied snapshot from the Manifest for the current backend, account and device. They send `healthy` on periodic requests and include `applied_revision` when healthy. An invalid local receipt or a missing runtime directory triggers full reconciliation. The rotating probe reads no package content. Full audits and pre-execution checks detect deeper corruption. The first periodic request after the receipt reaches 24 hours triggers a full audit.

Group by `source` across equivalent windows to compare hit rates, HTTP P50/P95, ACK waits and RPC counts. `plugin_reconcile_http.periodic` marks explicit periodic requests only. A personal-key request matching the legacy empty POST signature (only `device_id` then `reconcile=true`, no JSON content type or User-Agent) is a `legacy_candidate`. Candidates still need a matching online key ID, route and runtime instance with v2 support. Check `hit` and `reason` for outcomes. Other unmarked key requests, including active JSON reconciliation, use `unmarked_key`. Non-reconcile sync uses `manual` in `plugin_sync_http`.

Aggregate hits, miss reasons and forced repairs from `plugin_periodic_reconcile` over a common time window. Count publish attempts including retries with `plugin_sync_rpc_publish`. Compare `plugin_reconcile_http.http_elapsed_ms` with `plugin_sync_rpc_ack.ack_elapsed_ms` separately. Correlate these with per-pod occurrences of `runtime:rpc queue is full; the call is dropped`. This shared queue also handles other RPCs.

## History cache and mixed-version writers

Synchronization requests read cache metadata and candidate primary keys only. A missing, old-format, or invalidated cache is admitted to the Socket.IO lifecycle-owned background queue while ordinary account synchronization continues. Admission coalesces accounts and verified Device record IDs, retains at most 256 devices including in-flight work, and runs at most four accounts concurrently. Backpressure retains pending devices for automatic rescheduling. This path does not depend on the general scheduled-job allowlist or worker switches.

A rebuild scans one REPEATABLE READ snapshot through the existing account index, seeking active partitions and primary keys in pages of at most 128 minimal projections. Only candidate primary keys load complete documents. NULL and historical non-boolean active values are included, so concurrent uninstall cannot hide a row by moving it between partitions. The account scan lease is checked and renewed per page; the complete scan is independent of the short installation-write deadline. Shutdown or lost ownership cannot publish a partial cache. Completion resumes binding-aware registration synchronization immediately, without waiting for another periodic tick.

Cache validity projects only the fixed built-in candidate names' creation and membership versions. Existing `creationRevisions[name]` from older Backend writers participate in the fence. New Rust creations advance those same slots and append their actual generated IDs to the complete cache in the parent transaction. Unrelated plugin creation or rename by new writers does not invalidate it. Candidates include inactive, duplicate and old-name history, with identity checked against the current official catalog, authoritative legacy references, or repairable modern historical catalog identities. Uninstall, disabled state and manual release selection remain intact; surviving other-catalog identities remain independent. The first scan still reads history and retains a consistent snapshot. No table or index is added.

During mixed deployments, new writers advance the existing global membership counter and a new tracked counter together in the same transaction. Their difference increases only for structural writes from older versions. The cache records that difference; rebuilds never reset either counter. Older writers' new installations therefore invalidate the cache, and delayed snapshots cannot overwrite newer results. Older structural writes can still conservatively trigger a background scan. The new `builtinCloudHistoryV2` field remains independent of the old cache, supporting parallel versions and rollback followed by upgrade.

## Capabilities, configuration, and verification

Download, verification, preparation, activation, and ACK reuse the general plugin installer. Actual versions advance only after device confirmation; running work uses existing safe activation boundaries. Built-in coordination failures do not block registration, heartbeats, or ordinary account synchronization.

Package delivery does not copy desktop credentials or supply desktop host capabilities. Image and search configuration is authorized and materialized on the target device; existing task identity injection remains in use. Documentation and project-space skills use the current task's resources and permissions. Runtime, app-builder, and plugin-developer operations that depend on the desktop browser, Host, or Core DSH still require those capabilities.

Protocol and transaction coverage includes idempotency, concurrency, uninstall, disable, manual updates, and device projections.

## CI acceptance coverage

The existing `plugin-periodic-reconcile` checkpoint reuses its CI shard. After retaining the missed-notification recovery and reconciliation-interval assertions, it checks these built-in plugin behaviors:

- First installation: wait for all seven official releases to become ready and confirm that the account has no matching installations, then verify that the Runtime's first registration automatically installs all seven plugins.
- Official upgrades: clone plugin sources only into the test output directory, increase manifest versions, and publish them through the official CLI. The cloud Runtime's `registration` flow after reconnect triggers the upgrade automatically, before the first test reconciliation deadline.
- Idempotency and deduplication: publishing identical bytes reuses the same release. Repeated coordination before and after the upgrade preserves account installation IDs and active disk keys, with one active installation per official plugin. Retained historical version caches are not duplicate active installations.
- User choices: a disabled plugin remains disabled after an automatic version upgrade; a `manual` installation retains its original release; an uninstalled plugin retains its inactive/uninstalled record across new releases, reconnect, and subsequent repeated coordination.
- Real receipts: correlate the Device primary key and route from the registration ACK, then match successful Socket ACKs, on-disk versions and checksums, and persisted desired and actual releases. Explicit repeated coordination requests check idempotency; they do not replace the automatic upgrade entry point.

In local E2E, the cloud/remote roles are real Runtime processes on the test machine, using the real backend, object storage, and database. This scope does not constitute validation on production cloud VMs. The scenario is `wework/e2e/desktop/scenarios/plugin-periodic-reconcile.scenario.mjs`; lifecycle checks share that checkpoint without a separate CI suite. Ordinary local E2E and `ai:verify` execution follows the repository's explicit-request policy.
