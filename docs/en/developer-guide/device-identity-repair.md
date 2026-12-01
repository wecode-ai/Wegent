---
sidebar_position: 90
---

# Wework identity and legacy records

## Rollout and data boundaries

No new database columns, unique index, manual cleanup SQL, or bulk migration are required.
Deploy the backend and frontend, then reconnect Wework to establish record-scoped online routes.
Complete the backend rollout before verifying: connections maintained by old servers do not exercise the new routing.
Normal registration and user-requested removal still update records through application APIs.

## Identity contract

- New Wework installations persist a UUIDv4 `device_id`. Restarts preserve it. Existing IDs, including `local-device`, and explicit configurations remain unchanged.
- `runtime_instance_id` identifies the persistent Runtime installation; `app_device_id` identifies its desktop IPC exposure.
- App records expose `execution_target_id` as `app-record-<primary key>` for exact routing. The UI still displays the registered device ID.

App WebSocket registration sessions, execution queue pulls, and wake-up rooms
must use the same confirmed `app-record-<primary key>`. Pulling with
`app_device_id` cannot identify a unique record when installations share an IPC
alias, and causes `Runner is no longer authorized` before an Issue starts.
Reconnect the Executor after deploying this fix to refresh existing sessions;
device removal and historical record changes are unnecessary. The desktop
`collaboration-app-queue-identity` checkpoint starts two real Executors sharing
an alias and verifies automatic cloud Issue execution, completion, record routing,
and exactly one execution.
- Configuration creation is file-locked and atomically persisted. Corrupt or unwritable configuration fails explicitly; it never invents a shared fallback identity.

Registration looks up the submitted Kind name and, when another installation owns it,
probes up to 32 stable derived Kind names while preserving the submitted `spec.deviceId`.
A matching Runtime record with a changed desktop IPC identity is updated in place.
A legacy record without a Runtime ID is adopted on its first reconnect. Registration
does not search records under unrelated Kind names by Runtime ID alone. If no derived
name is available, or the insert hits a unique-key conflict, registration returns an
error; a logical-name change or an insertion conflict is not automatically recovered.

An existing owner-row transaction lock serializes registration. A Redis lock covers the registration-to-online transition and deletion, without a schema change.

## Device removal and history

The card menu asks for confirmation and submits the record primary key. Wework, remote and local devices must be offline with no unfinished tasks to be removed. Only cloud devices may be removed while online or busy. Both deletion endpoints recheck ownership and these rules. Protected online or busy records return a conflict; foreign records return not found.
Removal only deactivates the selected registration. Task history and local files remain intact. Reconnecting the same installation can restore its record.

Historical task, project and default-device references are not bulk rewritten. A unique legacy ID resolves to its record. An ambiguous ID shared by different installations requires an explicit device choice; it must not silently launch on another installation. Removal is not an installation migration.

## Plugin installation state

Plugin installation, updates, acknowledgements and marketplace reads share one
device identity: `app-record-<primary key>` for app devices and logical IDs for
other devices. Confirmed aliases of one installation are coalesced using the
latest sync result on reads and reconciled on subsequent writes, preserving
failures and retry counts without clearing user plugin directories.
Successful updates require the device's actual release to match the target;
HTTP success or an old installed state alone is insufficient. Desktop uninstall
immediately refreshes detail installation state. Both backend and desktop must
be released; publishing only a plugin package cannot fix host state management.

The desktop `plugin-auto-update` checkpoint covers upgrades using generated minimal plugin packages,
cancellation, catalog refresh, uninstall, reinstall and six-plugin background
updates. macOS idle tasks include reclaimable file cache in available memory to
avoid indefinitely deferring updates despite sufficient memory.

Each generated test package contains a manifest and two skill text files. Real
publication and installation verify changed, added and removed skills, plus old
version directory cleanup, without historical business packages or binary archives.

## QA and CI

Use isolated databases, Redis, users and Electron profiles, never production databases or personal Wework windows.

| Scenario | Expected result |
| --- | --- |
| Concurrent registration and reconnect | Three real Socket.IO registrations create one row; reconnect reuses its key |
| Legacy duplicates | Seed identical and distinct Runtime records sharing an ID; match exactly and isolate heartbeat and online states; keep app remote control disabled |
| Remove and restore | Reject online Wework and foreign removal; UI confirmation removes only the clicked offline row; reconnect restores its key |
| Device-type removal rules | Reject online Wework, remote and local deletion in menus and both APIs; allow confirmed online cloud removal; disable confirmation when a device reconnects |
| UUID persistence | UUIDv4 on first start; stable across restarts and concurrent startup; separate homes differ; legacy IDs remain; corrupt configuration fails |
| Historical references | Resolve unique old IDs without guessing ambiguous ones or rewriting task JSON |
| Conversation and desktop | Device-page chat response and follow-up; real desktop registration exposes a UUID and record route |

The platform chromium shards run `frontend/e2e/tests/devices/app-device-identity.spec.ts`.
The first shard also runs `backend/tests/integration/device_registration_mysql.py`
against real MySQL. It synchronizes two owners' first identity reads before their
inserts and verifies that eight first registrations for one owner still create
one row. Registration relies on the existing owner row lock without a redundant
Kind range lock, avoiding cross-owner insert deadlocks under `REPEATABLE READ`.
The registration service finishes the authentication read transaction before
locking the owner and commits registration independently. Identity reads then
use a fresh snapshot, including when all eight callers had already established
authentication snapshots. The database-wide isolation level stays unchanged.
The executor-chromium job runs the app conversation in `tasks/agent-conversation-regression.spec.ts`.
Desktop CI covers the existing shared-runner `remote-device-onboarding` checkpoint.
Unit tests cover ownership, unfinished-task protection, historical references and concurrent persistence.
Report actual execution results separately; adding coverage is not evidence that it passed.
