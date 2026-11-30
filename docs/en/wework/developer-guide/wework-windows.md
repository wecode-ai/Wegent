---
sidebar_position: 27
---

# Wework Windows development and builds

The Wework Windows desktop application uses Electron and shares the same
renderer, Electron main process, and Executor sidecar protocol as macOS and
Linux.

## Prerequisites

Install Node.js, pnpm, Git, the Visual Studio C++ Build Tools, and the Rust
MSVC toolchain required to build the Executor. Then install dependencies:

```powershell
pnpm install --frozen-lockfile
pnpm --dir wework/electron install --frozen-lockfile
```

## Development

```powershell
pnpm --filter wework dev:windows
```

This command is driven by `wework/scripts/dev-windows-app.ps1` (the Windows
counterpart of `dev-mac-app.sh`): it prepares Electron resources (icons and
bundled plugins), Codex/DWS binaries, the Node runtime, and the Harness runtime
(including the core DSH), builds the Executor, and then starts the
`wework/electron` main process to load the Wework renderer. Electron exchanges
JSONL with the Executor sidecar through child process stdin/stdout, without a
Unix domain socket or fixed TCP port.

In development the script builds the renderer output
(`wework/dsh/app-wework/web`), starts a Vite watch build, and serves the
running desktop app from the latest build through
`WEWORK_APP_WEB_ROOT`/`WEWORK_APP_HOT_RELOAD` with automatic reload when the
build changes, matching `dev-mac-app.sh`. Branch switches and renderer edits
therefore take effect without manually syncing packaged plugin artifacts.

The script also mirrors the macOS development instance model: it derives a
stable worktree identity and title, gives Electron an isolated application
identifier and user-data directory, and creates component resources for the
source Core DSH plugins. A renamed executable bundle is macOS-specific; on
Windows, the development title is carried by the Electron process identity.

Immutable Runtime archives and Executor build caches default to
`%LOCALAPPDATA%\wegent\` (override with `WEWORK_DEV_CACHE_ROOT` or
`WEGENT_CARGO_TARGET_ROOT`). When the system drive is low on space and no cache
exists yet, Cargo target selection falls back to `D:` through `H:`. Mutable,
worktree-specific materialized runtimes stay in the checkout's
`wework/node_modules/.cache` so different worktrees cannot share live files.
The first preparation is slow and later runs are incremental. Pass
`-- --executor-isolation` to use a temporary Executor Home, or set
`WEWORK_DRY_RUN=1` to print only the resolved launch configuration. If a
download stalls, set the `HTTP_PROXY`/`HTTPS_PROXY` environment variables first.

## Build

```powershell
pnpm --dir wework/electron build:release
```

The NSIS installer is written to
`wework/electron/release-installer/WeWork_<version>_windows_x64-setup.exe`.
Icons, plugins, runtime descriptors, and sidecars come from
`wework/resources/` and are copied into the application by
`wework/electron/scripts/prepare-package-assets.mjs`.

The installer uses Electron Builder's standard NSIS installation flow without
custom passive-install arguments or installation registry migration.

### Self-contained native binaries

The Windows launcher and Executor use the static C runtime
(`-C target-feature=+crt-static`). A clean Windows installation therefore does
not need the Visual C++ Redistributable, Node.js, or an app-local copy of
`vcruntime140.dll` or `msvcp140.dll`. The build does not copy runtime DLLs from
the build machine, so there is no binary redistribution or servicing obligation
for those files.

Packaging reads the normal and delay import tables of every `.exe` under the
packaged resources and fails when any executable imports `vcruntime*`,
`msvcp*`, or `concrt*`. This also covers an externally supplied
`WEWORK_EXECUTOR_PATH`, so a future native component cannot silently restore the
machine-wide runtime dependency.

Security fixes for the statically linked runtime arrive by rebuilding these
components with an updated MSVC toolchain; there is no separate redistributable
to install, service, or remove.

The build passes the static flag through `CARGO_ENCODED_RUSTFLAGS`, preserving
existing flags while preventing `RUSTFLAGS` from overriding the target setting.

Clean Windows sandbox acceptance must still cover first installation and
startup without a machine-wide VC++ runtime, one cloud-model text conversation,
and component upgrade and rollback. A hosted runner with the runtime installed
is not equivalent, although packaging proves that the shipped executables do
not request it.

## Verification

```powershell
pnpm --filter wework typecheck
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test
node --test wework/scripts/windows-native-runtime.test.mjs
node --test wework/scripts/windows-installer-lifecycle.test.mjs
pnpm --dir wework/electron build:release
```

Build the native desktop E2E application through the shared entrypoint:

```powershell
$env:CI = "true"
pnpm --filter wework ai:verify:electron:build
```

This command prepares Electron, Codex, DWS, and the Executor sidecar, then
produces a native application for the current operating system. On Windows the
result is `wework/electron/release/WeWork-win32-<arch>/WeWork.exe`; another
architecture, Linux, or macOS package is not an equivalent substitute.

`.github/workflows/wework-e2e.yml` builds the x64 application on `windows-latest`
and the arm64 application on `windows-11-arm`, then runs Windows Desktop Core E2E
with the same Core shard matrix used by Linux. A complete regression runs all 10
Core shards. When path classification selects only specific checkpoints, Linux,
Windows x64, and Windows arm64 still run the same selected shards. Windows path,
drive-letter, UNC, named-pipe, and `.exe` sidecar behavior must be verified by the
corresponding Windows architecture job and cannot be inferred from another
platform or architecture passing.

Windows CI caches the pnpm store and rebuilds dependency links on every install
instead of restoring archived `node_modules` links. E2E uses the Socket.IO client
bundled with the build artifact. Remote HOME queries convert Git Bash paths to
native Windows paths; preview assertions use normalized UI paths. Windows skill
directories use junctions with absolute targets; Unix uses relative symbolic links.
Generated image workspace references remove the Windows extended path prefix
returned by Rust canonicalize so the renderer does not parse it as a POSIX path.
Windows workspace clones enable and persist `core.longpaths=true` for Git
template files and subsequent operations. Core DSH and Smart app plugin installs
use a `pnpm-store` inside their own DSH Home, avoiding cross-drive default stores
whose SQLite cache was created by an administrator.

Standard-user CI processes forward stdout/stderr live and keep separate logs in
`.ci-artifacts/windows-standard-user/`, preserving process output when other
runtime files remain locked. New desktop window readiness handshakes normally use
the 180-second startup budget; the Windows arm64 packaged cold-start E2E uses a
bounded 600-second deadline. Missing readiness events fail explicitly and save
diagnostics instead of waiting for the entire CI job to be terminated. These E2E
limits are not product startup performance targets.
Drawer E2E uses Electron media preferences to verify both normal animation and
reduced motion, then restores the system preference. Docked environment panel
scenarios explicitly establish a wide window rather than exercising the narrow
window's floating popover.

`.github/workflows/wework-app.yml` creates the Windows x64 signed installer and
Electron YAML update manifest on `windows-latest`. It creates the separate
Windows arm64 installer and component update catalogs on `windows-11-arm`; the
first arm64 release has no legacy clients and therefore no Electron updater YAML
channel.

The Windows arm64 release gate also installs the delivered NSIS package with
`/S` into an isolated directory below `RUNNER_TEMP`. It reads the install record
from native and 32-bit registry views, checks the product name, version,
installation directory, and uninstaller ownership, then verifies the main app,
Executor, DWS, Codex, and Codex code-mode host as ARM64 PE files. The same test
starts the installed application through the real `release-package-startup`
desktop scenario, including the Controller handshake and packaged native DSH
and sidecar resources. The script always invokes the registered uninstaller and
requires both its install record and installation directory to disappear.
Structured lifecycle evidence and logs are uploaded even when startup fails.

This gate verifies first installation, startup, and uninstallation of the
current Windows arm64 package. Existing x64-to-arm64 migration, in-place NSIS
upgrades, and rollback retain their separate upgrade evidence requirements.

## Troubleshooting

- **Electron cannot find the Executor**: make sure sidecar preparation
  completed before packaging and inspect `resources/bin/` in the package.
- **The renderer cannot connect to the main process**: verify that preload was
  built and that `wework/electron/dist/` and the renderer came from the same
  build.
- **A path or command fails on Windows**: use Node path APIs and argument
  arrays; do not compose POSIX shell commands or hard-code `/`.
