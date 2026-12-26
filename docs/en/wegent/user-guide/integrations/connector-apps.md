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

All users and tasks in a Wegent deployment can share one `piece-runtime` service. It runs pinned Activepieces packages from its own image. You can use it without deploying the Activepieces platform or connecting to its cloud. Wegent imports the action catalog at activation, manages grants and passes the credentials needed for each call to the runtime. Remote actions still contact the corresponding providers.

### Start and verify

1. Use Wegent backend and frontend images that include private connectors. Use Docker Compose 2.24 or newer and keep your existing Wegent configuration, including the encryption keys described below. Set `PIECE_RUNTIME_KEY` in the repository root `.env` file. Generate an independent random value with `openssl rand -hex 32`. Keep it out of source control and logs.
2. The default profile file is `piece-runtime/profiles.example.json`. For production, copy it to your configuration directory and set `PIECE_PROFILES_PATH` to the absolute host path. Keep only the apps and `tools` you need. Use a unique slug starting with `ap-`. Optionally restrict `allowed_roles`, for example to `["admin"]`. If omitted or empty, all signed-in users can see the enabled app.
3. Run the following command from the repository root. The overlay connects only the backend and the runtime to a dedicated network and publishes no runtime port on the host.

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.pieces.yml up -d --build
   ```

4. Enable **Math** under **System Administration → App Connections → Private connectors**. Ask the agent to call `ap-math__addition_math` with `first_number=12` and `second_number=30`. Check that the tool result is `42`. This action needs no external account.
5. Enable other apps as needed. Users select **Add credentials** or **OAuth Authorization** under **Settings → Integrations → App Connections**. Providers validate personal credentials when the tool runs. Users selecting **Replace credentials** must enter all fields again.

The example includes reviewed read-only actions. GitHub and GitLab can read specific issues and requests on GitHub.com and GitLab.com. Slack returns channel details, Notion reads page properties, Jira Cloud looks up issues and Google Sheets reads spreadsheet metadata. Self-managed GitLab endpoints, arbitrary API calls and write actions are currently unsupported. To add an action, review the package version, destination host and allowed input and output fields. Define it in `piece-runtime/policies.mjs` and rebuild the image.

### Personal tokens and OAuth

The example uses user-supplied tokens or multiple fields such as a Jira Cloud site URL, email and API token. Wegent encrypts credentials per user. The runtime does not persist them. Grant the minimum permissions needed. Users must replace manually supplied short-lived tokens when they expire.

For automatic renewal, register an OAuth application for the deployment with each relevant provider. Each user grants access separately. The callback must exactly match the backend's `CONNECTOR_OAUTH_REDIRECT_URI`, for example `https://wegent.example.com/api/connector-apps/oauth/callback`. Route it to the Wegent backend. Inject the callback and client secrets as environment variables only into the backend. With Compose, set `PIECE_OAUTH_ENV_FILE` to a protected environment file. The default is the optional `piece-runtime/.env`.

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

- Outside Compose, set `WEGENT_PIECE_PROFILES_FILE`, `PIECE_RUNTIME_URL` and `PIECE_RUNTIME_KEY` on the backend. Point the URL at an internal Kubernetes Service or reverse proxy. Use the same image and service key across runtime replicas and the same settings and encryption keys across backend replicas. Use TLS between hosts. Restrict ingress to the backend and allow only the required outbound destinations.
- The runtime is stateless and needs no session affinity. Each invocation starts a short-lived child process that exits when the call finishes. `PIECE_RUNTIME_CONCURRENCY` defaults to 4 per replica, so three replicas can run at most 12 actions concurrently. Check liveness with `GET /healthz` and scale based on concurrency and memory usage. A load balancer can favor replicas with fewer active requests.
- Backend concurrency limits also apply. Each backend process permits 8 concurrent calls per user and 32 per target origin. With Redis coordination the cross-backend limit is 128 per origin. A Kubernetes Service distributes connections. With HTTP keep-alive, use an HTTP proxy that favors replicas with fewer active requests if you need per-request balancing.
- A full replica returns `429 busy` before execution. The caller can retry later. Each child has a 20-second execution limit. A timeout or dropped connection may leave the outcome unknown. Disable automatic proxy retries for tool calls.
- Wegent suspends calls when the deployment no longer matches the published profile. An administrator can enable the new configuration or explicitly disable the suspended profile. Both actions invalidate old grants even if the deployment is later rolled back. Disabling works while the runtime is offline.
- Disable an app in the admin panel before removing or replacing its profile to invalidate prior grants. Removing an entry alone hides it. Restoring the original configuration may restore access. Restart the backend to load changes. Invalid or duplicate profiles are disabled individually, with their zero-based index logged. An unreadable file, invalid runtime URL or invalid shared key disables all private connectors.
- Before upgrading packages, disable the affected apps and switch all replicas to the new image. On activation Wegent checks actions and credential fields and pins the action version. After reactivation affected users must reconnect.

## User Visibility

Backend returns apps according to administrator visibility policy. OAuth grants belong to the current user and are never shared with other users:

- `visibility: all` apps are visible to all signed-in users.
- `visibility: roles` apps are visible only to roles listed in `allowed_roles`.
- Disabled apps disappear from user catalogs and runtime tool lists.
- Changing an app's MCP URL or authentication type removes its old connections and requires fresh authorization.

## Managing Authorization in Wegent Web

Open **Settings → Integrations → App Connections** to see the grants for your account. Apps marked **Refresh needed** can still be renewed. Wegent tries to refresh the grant when a task uses the app, or you can select **Refresh** to renew it now. If the grant was revoked or can no longer be renewed, select **OAuth Authorization** to reconnect.

After authorization completes, select **Close window** on the result page to return to Wegent.

## Using Apps In Wework

After Wework connects to the Wegent server, it synchronizes Connector Apps that are visible and callable for the current user:

- Executor registers the local MCP server `wegent_apps`.
- Each app gets a Wegent-managed local Skill.
- Codex only receives tool names and schemas. It never sees administrator-managed fixed headers.
- Connect unauthorized apps through the authorization card or connection settings; the interrupted step continues after local capability synchronization completes.
- Expired connections can refresh automatically; explicitly revoked grants require reconnection. Temporary upstream failures or credential-decryption configuration faults are not treated as missing authorization.

When the server connection is removed, Wework removes the connector short credential, the `wegent_apps` MCP configuration, and generated Connector Skills.

## Data And Deployment Notes

Connector App definitions are stored in the `kinds` table with `kind = "ConnectorApp"` and `namespace = "system"`. Administrator fixed headers are encrypted into `Kind.json.spec.providerHeadersEncrypted`.

Production deployments must protect `GIT_TOKEN_AES_KEY` and `GIT_TOKEN_AES_IV` and configure `CONNECTOR_OAUTH_REDIRECT_URI` for OAuth. Fixed headers and user tokens use the existing sensitive-data encryption mechanism.

Built-in DingTalk docs, sheets, AI tables, and wiki are enabled with lazy loading by default. Deleting an app physically removes its definition and every user connection; built-in apps are restored at the next backend startup, while administrator-disabled apps remain disabled.

If an older connection shows as expired after an upgrade and cannot refresh, authorize the app again under **Settings → Integrations**.

For architecture, database tables, and security boundaries, see [Connector Apps Architecture and Deployment](../../developer-guide/connector-apps.md).
