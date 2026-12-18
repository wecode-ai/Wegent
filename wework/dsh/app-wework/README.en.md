# Wework DSH App

`@wegent/dsh-app-wework` is Wework's DSH UI host. Wework no longer runs a
separate frontend plugin runtime; Core DSH owns plugin discovery, dependencies,
lifecycle, and UI registration.

The host declares these standard extension points:

- `wework.action`
- `wework.app`
- `wework.plugins.action`
- `wework.task.status`
- `wework.composer.prediction` — The first reply prediction contribution runs once per window for background tasks and once per composer to publish its current suggestion. Disabling predictions releases both subscriptions.
- `wework.conversation.summary`
- `wework.browser.page` — Renders the contribution’s `component` on an active, loaded HTTPS page with an exact origin and path match in `pages`. Only `reload()` is passed.
- `wework.home`
- `wework.board.card.status`
- `wework.workspace.menu.section`
- `wework.project.work.section`
- `wework.project.create.section`
- `wework.runtime-profile.workspace-policy`
- `wework.route`
- `wework.sidebar.navigation`
- `wework.settings.page`
- `wework.shell.before` / `wework.shell.after` / `wework.shell.overlay`
- `wework.workspace.tab`
- `wework.workspace.sidebar.tab`

The extension tree is split into catalog, workspace, and shell branches rather
than flattening every slot under `root`. Workspace and Composer occurrences use
`session-maybe`; global catalogs and shell surfaces use `root`.

Wework itself runs as a composition of DSH plugins including `ui-core-apps`,
`ui-core-settings`, `ui-plugin-center`, `ui-applications`, `ui-automations`,
and `ui-cloud-work`. Third-party plugins inject the same extension points with
`ctx.slots.inject(...)` and the host-provided `wework` service:

```js
const inject = ['slots', 'wework']

ctx.slots.inject('wework.workspace.tab', function* () {
  const descriptor = {
    id: 'quality-dashboard',
    label: 'Quality dashboard',
    order: 20,
  }
  yield ctx.wework.contributions.register(ctx, 'wework.workspace.tab', descriptor)
  yield ctx.slots.register(
    {
      name: 'wework.workspace.tab',
      id: descriptor.id,
      label: descriptor.label,
      order: descriptor.order,
    },
    QualityDashboard
  )
})
```

`ctx.wework.contributions` stores host-readable labels, icons, paths, and module
metadata. Components register directly with native `ctx.slots.register`, so
DSH kind, scope, child-slot, store, and inject semantics remain intact. The
host also exposes dedicated chat, testing, and environment provider registries.

Electron hosts one primary DSH `WebContentsView`. Host features such as the
Wework built-in browser, file pickers, native windows, and system menus remain
implemented by Electron and will be reached through restricted desktop
capabilities.

The package must explicitly export `./package.json`. The DSH client module
registry resolves that subpath to read the `dsh.client` declaration; without
the export, the plugin is omitted from the browser boot graph.

Standalone plugins cannot import private Wework React hooks. Localize visible
copy with `ctx.wework.localization.translate({ en: '...', 'zh-CN': '...' })`;
`getLocale()` is available when formatting logic needs the active locale code.

`wework.conversation.summary` is a contribution list for the lower section of the
environment panel. The host always renders the workspace paths and executor above
it. Contributions without `presentation` remain candidate views: only the first
matching candidate is rendered. Contributions with `presentation: 'section'` do
not compete for that selection; all matching sections are appended in contribution
order, even when no candidate view matches. Both forms follow generic `when`
conditions, so Git actions, outputs, and sources can coexist without importing
components across plugins.
An appended section's load or render failure shows a local retry action without
affecting other summary contributions.

The slot exposes only generic context, command execution, resource opening, and
host-service lookup by ID. Domain data such as Git state and conversation outputs
remains owned by independent host services and is not part of the extension-point
contract. Both candidate views and appended sections should declare the services
they consume through `requiredHostServices`, allowing the host to start data
loading and refresh only while the contribution matches the current `when`
context. Output sections do not require a Git workspace.

The installable example shipped by the **Wework Plugin Developer** Skill at
[`../plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo`](../plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo)
covers every extension point above.

## Deliver trusted plugins per account

Under **System Administration → Users → Desktop plugin access**, select versions per account. Select a previous version to roll back or **No access** to revoke. Reconnect after the first grant to refresh the profile. Existing sessions pick up changes at renewal.

1. Place self-contained `host.mjs`, `client.mjs` and `manifest.json` in one source directory. Example manifest: `{"id":"sample","version":"1.0.0"}`.
2. Set `WEWORK_MANAGED_SIGNING_KEY` to the Ed25519 private key path in an isolated signing job. From the repository root run `node wework/scripts/publish-managed-plugin.mjs <source> <output>`. Each version is immutable. Publication updates the catalog and public key list.
3. Mount the output read-only on each server and set `WEGENT_MANAGED_PLUGIN_DIR` to that path. Keep it outside publicly served directories. Build the desktop with `WEWORK_MANAGED_PUBLIC_KEYS` pointing to the reviewed `trust.json`. New keys require a desktop rebuild.
4. All plugins on one account share the desktop response limit. Retain versions needed for rollback and check grants before pruning older versions. Revoke through the admin UI. Deleting files does not revoke active leases.

Only administrators can write account grants in `kinds`. Without a configured directory the server uses `UserViewExtension`. The `has_managed_plugins` hint only triggers downloads. Each request rechecks the account grant.

Cordis manages two self-contained ES modules per plugin, `host` and `client`.
At build time, set `WEWORK_MANAGED_PUBLIC_KEYS` to the path of a JSON array containing
an `id` and a PEM-encoded Ed25519 `publicKey` for each plugin. The feature is off by default.
The release service signs the UTF-8 bytes of `JSON.stringify([id, version, host, client])`.
Return these four fields and a standard Base64 `signature`. Use three numeric version components.
The host verifies the signature before loading either module. SHA-256 detects changes.
Updates under the same public key require no client rebuild. Keep private keys, deployed
module sources and deployment configuration outside the public repository.

Modules load into memory. The client rechecks access every four minutes using the current
revision. Unchanged grants renew the lease without downloading the sources. An empty list,
disconnection or failed verification unloads the modules. The host lease expires after
five minutes without renewal.
