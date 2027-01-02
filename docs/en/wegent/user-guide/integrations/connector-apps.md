---
sidebar_position: 4
---

# App Connections

Connector Apps let administrators publish MCP services or HTTP APIs for Wegent agents. For OAuth apps, users authorize through Wegent Web **Settings → Integrations**, Wework connection settings, or an in-conversation authorization card. Wework synchronizes these capabilities into local Codex after connecting to the Wegent server.

## Administrator Setup

1. Open **System Administration → App Connections** in Wegent Web.
2. Create an app with a unique `slug`, name, description, and icon. Runtime tools are exposed as `<slug>__<tool>`.
3. Choose a connection protocol:
   - **MCP**: enter a Streamable HTTP or SSE endpoint.
   - **HTTP API**: enter the API base URL and define each tool with method, path, JSON Schema, and argument locations.
4. Choose the authentication method: **None** for systems without per-user authorization, optionally with administrator-managed fixed headers; **OAuth 2.0** for standard MCP OAuth user authorization, with an optional scope.
5. Set visibility and the tool allowlist. The allowlist limits both tool discovery and tool calls.
6. Choose lazy (`lazy`) or static (`static`) loading and configure conversation keywords. Save the app, then use tool discovery or the test action to verify it; OAuth apps must be authorized first.

Fixed headers are never returned in plaintext by the administrator API or UI. Leaving the editor blank preserves the encrypted fixed headers; administrators can also explicitly clear and replace them.

## Self-hosted Activepieces connectors

Before upgrading an existing deployment, back up local files under `piece-runtime/`. Before starting with the new configuration, move any local `.env`, `oauth-clients/`, `library/` and `directory/private/` from the old default locations to the corresponding paths under `packages/activepieces/runtime/`, preserving permissions. Files configured through external absolute paths can stay in place.

Personal assistants and organization apps share the installer and `piece-runtime`. Members can install reviewed tools in Wework. Administrators use Wegent for organization-wide publication, role selection and shared OAuth client configuration.

The **All** tab searches the entire versioned catalog file bundled with your deployment. Search and installation work without the Activepieces cloud API. When you install a new version, the installer downloads only that version from the public npm registry. You can reopen and configure saved versions offline under **Installed**. Remote tools still need access to their target services.

### Personal connectors for assistants

Members open **My assistants → Assistant details → Manage assistant → Connections → Connector marketplace** and choose tools. Each installation binds an account, an assistant, a pinned version and a set of tools. Credentials are encrypted separately per installation. Other assistants and ordinary tasks cannot use these tools. Members can call them in private chat and optionally watch supported queries for changes.

Enable the installer and runtime once per deployment. The distribution ships two files.

- `directory/activepieces.jsonl` powers local search. A catalog refresh cannot authorize new code.
- `directory/personal.json` records capabilities reviewed by the platform maintainers. Bundled entries reference an exact image package version. Other entries pin the npm version, archive integrity, extracted code SHA-256 and read-only tools. Remote tools also constrain authentication, host, method and returned fields. The form uses the reviewed credential fields. Members supply their own access token when required. Personal installations do not inherit organization OAuth clients.

To add a compatible list query, review the bundle and its network access in isolation and record these constraints in the policy. A tool may declare a change selector under `changes`. Use `{"path":"/updated_at"}` for one revision, or `{"path":"/data","id":"/id"}` for new list members. Add `"version":"/updated_at"` to detect edits per item. Each snapshot supports up to 128 unique IDs. Watches compare only the rows the query returns and do not traverse all upstream pages. Checks use periodic read-only queries. They do not run native provider triggers.

Mount the entire `/app/directory` directory read-only on the installer so trusted maintainers can replace each file atomically from outside the service. Existing installations keep their pinned version. New installations require matching pins and download the package on demand. Members can reuse the same verified release. Enforce process separation and deployment-level egress controls. Only include reviewed packages in the policy.
For an internal website, deploy a reviewed page reader with a private Activepieces action. Use the optional publication arguments to place its descriptor in the installer’s `directory/private/`. Each member signs in through a dedicated browser and connects with a personal read key. See `packages/activepieces/browser/README.md` in the repository.

### Install a connector and use it in Wework

1. As an administrator, open **System Administration → App Connections → Browse Activepieces**. Search by app or package name, for example `WordPress`.
2. Check the version and select **Install**. Wegent verifies the package name, version and integrity. Members have no access until you enable the tools.
3. Enter the API host that receives the request, such as `blog.example.com`. Select **Get Post by ID** and keep only `id` and `title`. Leave the host blank only for local tools.
4. Confirm that you trust the release and destination. Under **More settings**, check who can use the tool and the HTTP method. Select **Confirm and enable**.
5. As a member, open **Settings → Integrations → External systems → App connections** in Wework. Find WordPress and enter your own site URL, username and application password.
6. Start a task and ask “Look up the title of WordPress post 4.” You can only read posts your account has permission to access.

An app in the catalog must meet the package format, authentication and read-only action requirements below before you can enable it. The dialog explains incompatibilities.

### Refresh the local catalog

Routine search and installation do not require the script. To discover new connectors and versions, use Node.js 22.15 or later in an isolated environment with access to npm. Start at the repository root. Run `npm ci --ignore-scripts` once to prepare the environment.

```bash
cd packages/activepieces/runtime
npm ci --ignore-scripts
npm run update-directory -- --check
npm run update-directory
```

The first update command previews the changes. The second writes `directory/activepieces.jsonl`. The script lists the Activepieces organization on npm, reuses unchanged pins, verifies new archives and loads their bundles in restricted child processes to extract tool and authentication metadata. Preview also inspects new packages. Use an isolated environment with restricted network access and no production credentials. Review the diff before distribution. Keep the installer's access to this directory read-only.

Compose mounts the entire directory read-only. Atomically replace the deployed file with the reviewed copy. The next search sees the new catalog without a restart. Use the same catalog on every host. An unsuccessful refresh preserves the previous file. Installed versions and user grants remain unchanged. Restore the previous file to roll back the catalog.

If `activepieces.jsonl.pending` already exists, confirm that all refresh jobs on every host have stopped before removing an abandoned staging file.

### Start and verify

1. Use Wegent backend and frontend images that include private connectors. Use Docker Compose 2.24 or newer and keep your existing Wegent configuration, including the encryption keys described below. Set `PIECE_RUNTIME_KEY` in the repository root `.env` file. Generate an independent random value with `openssl rand -hex 32`. Keep it out of source control and logs.
2. The default profile file is `packages/activepieces/runtime/profiles.example.json`. For production, copy it to your configuration directory and set `PIECE_PROFILES_PATH` to the absolute host path. Keep only the apps and `tools` you need. Use a unique slug starting with `ap-`. Optionally restrict `allowed_roles`, for example to `["admin"]`. If omitted or empty, all signed-in users can see the enabled app.
3. Run the following command from the repository root. The overlay connects the backend, installer and runtime to a dedicated network without publishing installer or runtime ports on the host.

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.pieces.yml up -d --build
   ```

4. Enable **Math** under **System Administration → App Connections → Private connectors**. Ask the agent to call `ap-math__addition_math` with `first_number=12` and `second_number=30`. Check that the tool result is `42`. This action needs no external account.
5. Enable other apps as needed. Users can connect directly in [Wework](#wework-connections) or select **Add credentials** or **OAuth Authorization** under **Settings → Integrations → App Connections** in Wegent Web. Users selecting **Replace credentials** must enter all fields again.

The example includes reviewed read-only actions. GitHub and GitLab can read specific issues and requests on GitHub.com and GitLab.com. Slack returns channel details, Notion reads page properties, Jira Cloud looks up issues and Google Sheets reads spreadsheet metadata. Self-managed GitLab endpoints, arbitrary API calls and write actions are currently unsupported.

Compose creates a persistent `piece-marketplace` volume. The installer can write to it and the runtime mounts it read-only. Outside Compose, point the backend's `PIECE_INSTALLER_URL` to the private installer and mount the same storage as `PIECE_LIBRARY_DIR` on the installer and `PIECE_MARKETPLACE_DIR` on each runtime replica. All three services share `PIECE_RUNTIME_KEY`. The installer needs access only to `registry.npmjs.org` for new downloads and receives no user credentials. Tool calls run third-party code in a dedicated subprocess after activation. Apply container egress controls as well.

### Optional offline import, upgrades and rollback

Marketplace users can skip manual publication. For air-gapped deployments or an independent review process, use the separate local library. Each library supports up to 128 published releases.

**1. Prepare the library.** Compose mounts `packages/activepieces/runtime/library` read-only in the runtime by default. Set `PIECE_LIBRARY_PATH` to use a different absolute host path. Outside Compose, set `PIECE_LIBRARY_DIR` on the runtime. Restrict writes to trusted publishers and ensure all runtime replicas can read the same files. The filesystem must support hard links. Keep the manifests and bundles together, up to 128 releases.

**2. Review the package and actions.** Use Node.js 22.15+ and jq in an isolated publishing environment. Check provenance, integrity, licensing and source code first. Review authentication, outbound requests, request count and returned fields. Inspection executes package initialization code. Child processes cannot safely run arbitrary untrusted JavaScript. This example uses the pinned JSON 0.2.3 development dependency, excluded from the production image.

```bash
cd packages/activepieces/runtime
npm ci --include=dev --ignore-scripts --no-audit --no-fund
work=$(mktemp -d)
pkg="$PWD/node_modules/@activepieces/piece-json"
node import.mjs inspect "$pkg" > "$work/inspection.json"
jq '{name, version, auth, actions, review}' "$work/inspection.json"
```

**3. Publish reviewed actions.** Keep the package identity, version and bundle digest from `review` and explicitly select tools. Replace the last argument with the host library path if you set `PIECE_LIBRARY_PATH`.

```bash
jq '.review + {tools: ["convert_text_to_json"]}' "$work/inspection.json" > "$work/review.json"
node import.mjs publish "$pkg" "$work/review.json" "$PWD/library"
```

The command returns a release `digest` covering both package and policy. Publishing leaves enabled apps unchanged. For another package, point `pkg` at its reviewed, unpacked directory and select from its inspection results. For remote actions, specify the host, method and returned fields. For example, add these fields to the GitHub review template, preserving `piece`, `version` and `bundleSha256`.

```json
{
  "tools": ["get_repository"],
  "auth": { "type": "SECRET_TEXT" },
  "host": "api.github.com",
  "method": "GET",
  "outputs": { "get_repository": ["id", "full_name"] }
}
```

**4. Enable the app.** Go to **System Administration → App Connections → Import local release**. Choose a release, verify its digest, set a name and unique `ap-` slug, choose the audience and tools, then select **Import and enable**. Users can find the app or connect their account in **Settings → Integrations → App Connections**. With the slug `ap-json`, call `ap-json__convert_text_to_json` with `{"text":"42"}` and check for `42`.

**5. Switch releases.** Select **Manage**, choose a newer or older release of the same package, review the tools and authentication, then confirm. Changing the published configuration, upgrading, rolling back or disabling the app invalidates old grants. Users must reconnect. Keep older releases available for rollback. Disable all apps referencing a release before removing its manifest and bundle. Disabling works while the runtime is offline.

**Recover an interrupted publication.** The next publication in the same environment reclaims local staging files when it can confirm that the original publisher has exited. Files with unknown owners stay reserved.

A publisher makes the `.cjs` bundle visible before the matching `.json` manifest. **Before manually checking or cleaning up files, pause all publishing to this library and confirm that no publishers are running on any host, even if the library still has space.** Keep publishing paused throughout cleanup.

1. Remove leftover `*.pending` and `*.pending.data` staging files.
2. Check each suspected orphaned `.cjs` bundle. Move it out of the library only after confirming that no `.json` manifest with the same digest exists and no app references that release.
3. Resume publishing once cleanup is complete.

The importer accepts standalone Activepieces v2 CommonJS packages up to 8 MiB with a manifest up to 128 KiB. Each release can expose up to 128 read-only, idempotent actions intended for AI. Supported inputs are text, numbers and checkboxes. Only required fields are included by default. Remote actions must make a single HTTPS request to the approved host. Each remote text field holds one identifier. Select fields for object outputs. Supported credentials include tokens, basic authentication, simple multi-field credentials and OAuth. Actions requiring writes, multi-step installation token exchanges, private key signing or dynamic properties cannot be imported directly.

### Personal tokens and OAuth

The example uses user-supplied tokens or multiple fields such as a Jira Cloud site URL, email and API token. Wegent encrypts credentials per user. The runtime does not persist them. Grant the minimum permissions needed. Users must replace manually supplied short-lived tokens when they expire.

For automatic renewal, register an OAuth application for the deployment with each relevant provider. Each user grants access separately. The callback must exactly match the backend's `CONNECTOR_OAUTH_REDIRECT_URI`, for example `https://wegent.example.com/api/connector-apps/oauth/callback`. Route it to the Wegent backend. Inject the callback and client secrets as environment variables only into the backend. With Compose, set `PIECE_OAUTH_ENV_FILE` to a protected environment file. The default is the optional `packages/activepieces/runtime/.env`.

For imported `OAUTH2` releases, install a client before import. Put `<digest>.json` in the backend-only `PIECE_OAUTH_PATH` directory, defaulting to `packages/activepieces/runtime/oauth-clients`. Outside Compose set `WEGENT_PIECE_OAUTH_DIR`. Use top-level fields `client` and `client_secret`. For `client`, use the contents of the `oauth` object below without `client_secret_env`. Public clients use `token_auth_method` set to `none`, require PKCE and omit the secret. Restrict file permissions and replace files atomically. Keep secrets out of the release library. Secrets can rotate without restarting. Republish the app configuration when the client ID, endpoints or scopes change. Without this file at first import the app accepts a personal access token.

For example, enable the Google Sheets API, remove `fields` from the `ap-sheets` entry and add the following `oauth` property to that same object. Set `client_id` to the registered web application's ID and supply the secret through the backend environment variable `PIECE_OAUTH_GOOGLE_SECRET`. Renewal depends on the provider issuing a refresh token.

```json
{
  "oauth": {
    "client_id": "YOUR_CLIENT_ID.apps.googleusercontent.com",
    "client_secret_env": "PIECE_OAUTH_GOOGLE_SECRET",
    "authorization_endpoint": "https://accounts.google.com/o/oauth2/v2/auth",
    "token_endpoint": "https://oauth2.googleapis.com/token",
    "scope": "https://www.googleapis.com/auth/spreadsheets.readonly",
    "pkce": true,
    "token_auth_method": "client_secret_post",
    "authorization_params": { "access_type": "offline", "prompt": "consent" }
  }
}
```

### Load balancing and upgrades

- Outside Compose, set `PIECE_RUNTIME_URL` and `PIECE_RUNTIME_KEY` on the backend. Point the URL at an internal Kubernetes Service or reverse proxy. Use the same image and service key across runtime replicas and the same settings and encryption keys across backend replicas. Use TLS between hosts. Restrict ingress to the backend and allow only the required outbound destinations. Set `WEGENT_PIECE_PROFILES_FILE` for static presets.
- The runtime is stateless and needs no session affinity. Each invocation starts a short-lived child process that exits when the call finishes. `PIECE_RUNTIME_CONCURRENCY` defaults to 4 per replica, so three replicas can run at most 12 actions concurrently. Check liveness with `GET /healthz` and scale based on concurrency and memory usage. A load balancer can favor replicas with fewer active requests. Library reads have a separate pool of up to four additional child processes per replica.
- Backend concurrency limits also apply. Each backend process permits 8 concurrent calls per user and 32 per target origin. With Redis coordination the cross-backend limit is 128 per origin. A Kubernetes Service distributes connections. With HTTP keep-alive, use an HTTP proxy that favors replicas with fewer active requests if you need per-request balancing.
- A full replica returns `429 busy` before execution. The caller can retry later. Each child has a 20-second execution limit. A timeout or dropped connection may leave the outcome unknown. Disable automatic proxy retries for tool calls.
- Wegent suspends calls when the deployment no longer matches the published profile. An administrator can enable the new configuration or explicitly disable the suspended profile. Both actions invalidate old grants even if the deployment is later rolled back. Disabling works while the runtime is offline.
- Disable an app in the admin panel before removing or replacing its static profile to invalidate prior grants. Removing an entry alone hides it. Restoring the original configuration may restore access. Restart the backend to load changes. Invalid or duplicate profiles are disabled individually, with their zero-based index logged. An unreadable file, invalid runtime URL or invalid shared key disables all private connectors.
- Before upgrading packages bundled in the image, disable the affected apps and switch all replicas to the new image. On activation Wegent checks actions and credential fields and pins the action version. After reactivation affected users must reconnect.

## User Visibility

Backend returns apps according to administrator visibility policy. OAuth grants belong to the current user and are never shared with other users:

- `visibility: all` apps are visible to all signed-in users.
- `visibility: roles` apps are visible only to roles listed in `allowed_roles`.
- Disabled apps disappear from user catalogs and runtime tool lists.
- Changing an app's MCP URL or authentication type removes its old connections and requires fresh authorization.

## Managing Authorization in Wegent Web

Open **Settings → Integrations → App Connections** to see the grants for your account. Apps marked **Refresh needed** can still be renewed. Wegent tries to refresh the grant when a task uses the app, or you can select **Refresh** to renew it now. If the grant was revoked or can no longer be renewed, select **OAuth Authorization** to reconnect.

After authorization completes, select **Close window** on the result page to return to Wegent.

<a id="wework-connections"></a>

## Using Apps In Wework

Once an administrator publishes the app in Wegent Web, users can connect without opening Wegent Web.

1. Connect to the same server and find the app under **Settings → Integrations → External systems → App connections**.
2. If you see **OAuth Authorization**, select it and approve in the browser. If you see **Add credentials**, select it, fill in the fields, and select **Save**. **Credentials saved** means the server has encrypted and stored your credentials. To update or remove them, return to the app and choose **Replace credentials** or **Disconnect**.
3. After synchronization, select **New chat** and name the app and task. The provider validates your credentials when the tool runs. Keep passwords and tokens out of chat.

After Wework connects to the Wegent server, it synchronizes Connector Apps that are visible and callable for the current user:

- Executor registers the local MCP server `wegent_apps`.
- Each app gets a Wegent-managed local Skill.
- Codex only receives tool names and schemas. It never sees administrator-managed fixed headers.
- If an authorization card appears in a conversation, select **Connect app** and follow the prompt to save credentials or authorize in the browser. The task resumes after synchronization.
- Renewable OAuth connections can refresh automatically after expiration. Revoked grants require reconnection. Temporary upstream failures or credential-decryption configuration faults are not treated as missing authorization.

When the server connection is removed, Wework removes the connector short credential, the `wegent_apps` MCP configuration, and generated Connector Skills.

## Data And Deployment Notes

Connector App definitions are stored in the `kinds` table with `kind = "ConnectorApp"` and `namespace = "system"`. Administrator fixed headers are encrypted into `Kind.json.spec.providerHeadersEncrypted`.

Production deployments must protect `GIT_TOKEN_AES_KEY` and `GIT_TOKEN_AES_IV` and configure `CONNECTOR_OAUTH_REDIRECT_URI` for OAuth. Fixed headers and user tokens use the existing sensitive-data encryption mechanism.

Built-in DingTalk docs, sheets, AI tables, and wiki are enabled with lazy loading by default. Deleting an app physically removes its definition and every user connection; built-in apps are restored at the next backend startup, while administrator-disabled apps remain disabled.

If an older connection shows as expired after an upgrade and cannot refresh, authorize the app again under **Settings → Integrations**.

For architecture, database tables, and security boundaries, see [Connector Apps Architecture and Deployment](../../developer-guide/connector-apps.md).
