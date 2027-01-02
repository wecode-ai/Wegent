---
sidebar_position: 39
---

# Computer use

Wework computer use lets local Codex conversations control desktop applications
after the user grants permission. It uses `@trycua/cua-driver` 0.88.0 for accessibility
and screen access, while Wework continues to own conversation integration,
permission state, action approval, cancellation, and MCP exposure.

Computer use is only for desktop applications outside the Wework built-in
browser. Web tasks continue to use `wework_browser`; do not emulate browser
actions through desktop control.

## Model workflow

Use `list_windows` to bind the PID and window ID. Read the current accessibility
tokens, batch known actions in `run_steps`, and request a final diff with
`observe: {}`. Read the window again for newly revealed controls.
The helper provides `verify_state` to check the existence of a single window
and `run_script` for branching and control lookup with
`await cua.getApp({pid, windowId})`. Each script uses an isolated QuickJS WASM
context and can invoke only allowed desktop methods sequentially. Process
both the structured result and any requested image from `get_window_state`.

Background only is on by default. Direct actions and scripts share input
checks. Check all steps before dispatch, set `delivery_mode: "background"`,
and reject foreground fallback, global desktop input and Windows foreground
menus. Users can change modes between actions. App dialogs can still take focus.

A separate sandboxed panel displays only `display_only` frames bound to a
single PID and window ID, without reading the tree or updating action captures.
At most one frame is in flight, capped at 512 pixels on the long edge, with
at least 500 ms between completed reads and the next request. Discard composite,
mismatched and invalid frames. Collapse, takeover or disable clears the image.
Polling stops between actions. The current target's queued first frame or
in-flight capture can finish. The panel closes after five idle seconds.
Takeover pauses tool calls on the local bridge until the active action settles
and the user explicitly resumes. Never replay interrupted work.

For multi-call scripts, set `state_mode: "reuse"` in `run_script` and store app
references or intermediate values in the script's `state` object. Use
`state_mode: "reset"` to start with an empty object. State is limited to 4 KiB
of JSON in the conversation's MCP connection, is updated by successful scripts,
and is cleared when the connection closes or the driver is replaced. Rebind apps
from their saved references and observe fresh accessibility targets before acting.

## Architecture

The call path is:

```text
Codex
  -> wework_computer MCP
  -> packaged wegent-executor
  -> Bearer-authenticated loopback HTTP bridge
  -> Electron ComputerUseService
  -> Electron Node child process (Node IPC)
  -> @trycua/cua-driver
  -> platform accessibility and screen-capture APIs
```

The worker explicitly creates its runtime with
`CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })`.
This prevents the newer SDK from discovering or launching a separately installed
CuaDriver.app and keeps native calls, permission attribution, and lifecycle under
Wework's ownership.

The Electron main process owns the CUA Driver lifecycle. Once computer use is
enabled and system permissions are ready, `ComputerUseService` creates the
Driver in a separate Electron Node process. The main process listens on a
random `127.0.0.1` port and atomically writes its own PID,
address, random token, and start time to
`runtime/computer-use-bridge.json` under the active Executor Home. Disabling
the feature or quitting the application must cancel the current action, close
the bridge, stop the Driver, and remove this file.

Native tools must execute outside the Electron main process. On macOS,
same-process accessibility calls can enter AppKit directly, but CUA's background
threads cannot manipulate AppKit windows. A child process routes window calls
through the host's main thread and isolates native crashes. The child runs with
`ELECTRON_RUN_AS_NODE=1`. On macOS it uses the host executable so Cua checks
the bundle the user authorized. Other platforms use the bundled Helper. Node IPC forwards
cancellation to the corresponding native call; losing the host IPC channel
terminates the child immediately.

The bridge uses Node's `child_process.fork` and `send` with error callbacks.
Electron 43.0.0 has a native main-process crash in `utilityProcess.postMessage`
after child termination, so that API cannot carry this crash-isolation boundary.
See [Electron #53293](https://releases.electronjs.org/pr/53293).

An unexpected Driver exit removes the bridge and reports an error while retaining
the enabled preference. Status checks neither restart the Driver nor replay an
action with an unknown outcome. Turning computer use off and on creates a new
process.

Executor reads this runtime record when it launches a Codex conversation. It
does not inject `wework_computer` when the file is absent or invalid, or when
the feature is not ready. For a valid record, Executor runs an in-process HTTP MCP
endpoint with per-task sessions and calls Electron
only through token-authenticated local HTTP requests. Mutating tools use
`default_tools_approval_mode = "writes"`. Screen reads and tool discovery skip
write approval. Reading app content still requires app access.

Only one desktop action may run at a time. When the user clicks Stop or presses
Escape, Electron requests cancellation through an `AbortSignal`.
Hiding the activity indicator while leaving the underlying action running is
not sufficient.

MCP continues reading input while tools run, including `notifications/cancelled`
and ping. Cancellation or stdio EOF drops the corresponding HTTP request;
Electron requests SDK cancellation when the response connection closes prematurely.
Tool execution and discovery have a 90-second host deadline, below the HTTP
client's 120-second deadline. Cancelling a dispatched tool call reports its
original reason and `action outcome is unknown`; it does not prove the action
was never executed. Pre-dispatch cancellation and discovery retain their original
reason. Late results cannot replace cancellation errors.

The worker derives read-only classification from the SDK catalog's `readOnlyHint`,
without a handwritten tool registry. Read-only calls and discovery cancel their
SDK Future directly. Mutating calls retain that Future to avoid leaving native
input running or skipping release cleanup when cancellation drops the Future.
Action admission remains
occupied until the native call actually finishes or its process exits. Driver
shutdown also waits for process exit before a replacement can be created.
Discovery and tool calls share cancellation handling. If the worker has not
replied within five seconds of cancellation, the host forcibly terminates it
and reports an unknown action outcome. Recovery follows the existing worker
failure flow: the user disables and re-enables computer use, without automatic
action replay. Re-enabling only rebuilds the runtime; forced process termination
does not prove that OS mouse-button or modifier-key state has been released.

The main-process `[computer-use]` log records an operation ID, host and native
worker PIDs, tool name, start, completion, cancellation, failure, and elapsed
time without arguments, screenshots, session content, or tokens. Check these
stages before sampling that operation's `nativePid`. An aggregate call's display
name does not identify the blocked operation. Cancelling a Rust Future cannot
forcibly stop already running `spawn_blocking` native work.
Successful SDK cancellation alone therefore does not prove native-thread exit.

Set `WEWORK_PROCESS_TRACE=1` in an isolated test launch to diagnose process stalls.
Electron records the schema probe request, child spawn, first stdout and stderr data,
process exit, and pipe closure under a single probe ID. The Executor log also receives
Codex process startup and output-collection trace events for correlation with the
transcript by call and process ID. The schema probe records timing and process metadata only.

When a desktop tool returns the same JSON as text and structured content, the Executor
keeps the structured copy.

## Permissions and settings

### App access on Mac and Windows

Before first access, the main process displays an approval card at the top center of the main WeWork window. The user can choose **Cancel**, **Allow once**, **Allow requesting conversation** or **Always allow**. **Allow once** covers access to that app during the current tool call only. Listing apps or windows requires no individual grants. Check each script step and every target in a batch before preview or dispatch. If access is denied midway through a script, earlier steps may have taken effect.

The driver worker resolves PIDs and window IDs. The main process queries the OS for the executable and process start identity and checks them again after a user decision. Reject ambiguous window targets. Recording tools are unavailable because they can capture other apps beyond the approved call.

`launch_app` can reuse a grant only after verifying that the target executable matches the approved installation. macOS accepts a name, bundle ID or full bundle path, optionally with ordinary HTTP(S) URLs. Windows requires a direct launch by full `.exe` path. The host rechecks the target before dispatch and stops the launch if verification fails. Launches outside a single app, extra launch arguments, other URL schemes, files, full desktop access and clipboard access require one-time approval.

**Allow requesting conversation** lasts for the computer use connection that requested access. The executor assigns a separate identifier to each MCP session. Scripts and direct calls share that identifier. Reconnecting, disabling computer use or revoking app access ends temporary access. These grants stay out of the persistent list.

On Mac, repeated clicks on identified ordinary buttons in one window recheck button identity and refresh controls between steps. Coordinates must uniquely identify a button in the latest full window screenshot. A changed target stops execution. Earlier clicks remain in effect.

Ordinary clicks and typing follow the Codex task’s AI or manual review setting. Even with a saved app grant, the user must confirm each detected send, deletion or payment and actions with unclear effects. UI signals cannot establish every consequence of an action.

**Always allow** stores the app name, executable path and an identifier derived from the path and file metadata under the current Executor Home. The prompt and list show the path and first eight characters of the identifier to distinguish copies of the same app. Future local tasks can reuse the grant. Moving or updating the app requires new approval if its identity changes. Disabling computer use stops the bridge and preserves these grants. **Settings → Integrations → Computer use → Allowed apps → Revoke** stops the current action and requires approval on next access. Completed changes remain in place.

### macOS

Computer use requires macOS 13 or later. Read the product version from Electron’s `process.getSystemVersion()`. Earlier or unrecognized versions disable only computer use. The guide shows **Accessibility** on 13 through 26, **Device Control and Data Access** on 27.0 through 27.2, and **System & App Protection Override** on 27.3 and later. The latter lets users choose which apps WeWork can control. The running copy of WeWork also needs Screen Recording permission.

macOS may also ask for direct capture consent. Background actions suppress this
prompt. Selecting Test preview starts a temporary worker that checks the
focused WeWork main window once and exits. It serves no MCP calls. The regular
driver then checks the same window without prompting. Only two successful
checks indicate that background capture works. The UI reports foreground-only
success separately. Test images are discarded without saving or sending them
to the model.

When access is missing, select **Set up permissions** at the top of **Computer use**. The dialog names the running app and shows both live permission states. Each **Allow** button opens its own pane and guide. If the app is listed, enable it or adjust which apps it can control. Otherwise, click **+** and authenticate in macOS if prompted. When the file picker opens, drag the app from step 3 into the file list and click **Add**. Select a step to highlight it or click the back arrow to return to WeWork. Neither highlighting a step nor dragging the app grants permission.

**Request permissions** calls Cua's `requestMacOSPermissions()` in the host
from the focused main window. Status refreshes query existing grants and cannot determine whether System Settings lists an app with the same name.
If access is still missing, the host opens the first required pane and shows a nonactivating guide. It tracks the foreground System Settings window using its bounds without reading screen contents. Once access is detected it advances to the next missing permission, then closes. Opening one pane directly guides only that permission. If access is already granted, click **Done** to close the guide.

**Show in Finder**, dragging the app row and **Copy Path** use only the bundle path the host resolves from its own executable. The guide replaces the clipboard contents with that path only when the user clicks **Copy Path**. Starting a drag does not establish that the list accepted the drop. To add an app, direct users to **+**. In **System & App Protection Override** on macOS 27.3 and later, check **Recently Requested** first, then use **Choose App…** if needed. The user confirms access in macOS.

For a release build, the permission owner is the signed `WeWork.app`. In source
development it may appear as `Electron`. **Open System Settings** opens the
corresponding permission pane directly. The settings page rechecks permissions
automatically. Restart the app if macOS prompts you to do so.

### Windows

Windows and Linux omit the macOS system permission flow. With preview enabled and computer use idle, select **Windows capabilities → Run check**. The check reads the current driver catalog for `background` in the `delivery_mode` enum of `click`, `type_text` and `press_key`. It captures only the focused WeWork main window and sends no input. Test images are discarded without saving or sending them to the model. Reported modes cannot establish that a specific app accepts background input. Elevated or protected windows may reject actions.

Turning off **Background only** requires confirming **Allow foreground control**. **Cancel** keeps background-only mode on. Foreground actions can switch windows, move the pointer or use the keyboard. Restarting WeWork or re-enabling computer use restores background-only mode.

### Enablement and recovery

The master switch is stored in Wework desktop preferences. While configuring
the Desktop Runtime, Electron creates a `ComputerUseService` instance. Once
the current surface and its required data are usable, the Renderer starts
the window handoff through `renderer.startupReady`. After the splash presents
100%, fades out, and closes, and the main window receives focus, Electron
schedules one background preference restore to read the enablement preference
and initialize the Driver. CUA native module loading and macOS permission
checks run in this background flow.

The background restore reads the latest preference before it starts. It skips
Driver startup when the feature has been disabled or the application is
quitting. If permissions are missing, it preserves the enabled intent without
creating the bridge and the settings page continues to show the missing
permissions. A later status check retries startup after permissions become
available.

## Release integration

CUA is not a separate sidecar and is never installed dynamically from the user
environment or network. The Electron package pins `@trycua/cua-driver`, and
pnpm selects the platform-native package, such as
`@trycua/cua-driver-darwin-arm64`. Declare all six platform-native packages as
direct `optionalDependencies` of the Electron package at the same version as
the Driver. Relying only on transitive optional dependencies can cause
electron-builder to omit native libraries. The staging `package.json` generated
by local packaging must retain these declarations as well.

JavaScript files enter `app.asar`, while native `.node`, `.dylib`, `.so`, and
`.dll` files are unpacked into `app.asar.unpacked` by the Electron packaging
configuration. Native dynamic loading cannot read an ASAR virtual path, so the
pnpm dependency patch under `wework/electron/patches/` rewrites the CUA
library path from `app.asar` to its matching `app.asar.unpacked` path. A CUA
version upgrade must update the patch declaration, lockfile, and packaging
verification together.

CUA is a native dependency of the Electron host and cannot be hot-updated
through an independent component manifest. Changes to the CUA version, native
libraries, or bridge contract require a full Electron application release and
the normal platform signing flow. The package also installs the CUA MIT
license under `Resources/licenses`.

A macOS ARM64 artifact must contain at least:

```text
WeWork.app/Contents/Resources/
├── app.asar
├── app.asar.unpacked/node_modules/@trycua/cua-driver-darwin-arm64/
│   ├── cua_driver_node_runtime.node
│   └── libcua_driver_sdk.dylib
└── licenses/cua-driver-LICENSE.md
```

## Security boundaries

- The bridge listens only on loopback and requires a random Bearer Token.
- The runtime record and its parent directory are restricted to the current
  user; logs and telemetry must never contain the token.
- Wework owns enablement, write approval, and cancellation semantics. Driver
  defaults are not the product authorization model.
- Screenshots, accessibility trees, and entered text are not persisted by
  default. Test evidence must not contain credentials or user-private data.
- npm, shell commands, or external daemons must not bypass the Wework
  permission and approval path.

## Verification

Focused verification includes:

```bash
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test \
  src/host/computer-use-app-access.test.ts \
  src/host/computer-use-targets.test.ts \
  src/host/computer-use-guide.test.ts \
  src/host/computer-use-windows.test.ts \
  src/host/computer-use-startup.test.ts \
  src/host/computer-use-service.test.ts
pnpm --filter wework test \
  dsh/ui-core-settings/src/ComputerUseSettingsPage.test.tsx \
  dsh/ui-core-settings/src/ComputerUseWindows.test.tsx \
  src/features/computer-use/ComputerUseActivityIndicator.test.tsx \
  scripts/desktop-resource-migration.test.mjs
cargo test --manifest-path executor/Cargo.toml computer_use --lib
bash .github/scripts/test-classify-ci-changes.sh
```

Changes to packaged resources or native loading must also build a real
installer and pass the desktop E2E `computer-use` checkpoint. Verification
must confirm that native libraries are under `app.asar.unpacked`, the license
is present, settings persist, and the Driver publishes its tool catalog when
permissions are ready. Missing system permission is a visible product state
and must not be silently skipped by E2E.
